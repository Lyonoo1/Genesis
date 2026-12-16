"""HITL 审批与澄清挂起/恢复统一协调器 (ApprovalCoordinator)。

统一收口 4 类审批挂起与恢复逻辑：
1. 批量审批 (batch_approval, cfb_{step}_{uuid4})
2. 内置澄清/参数表单 (agent__ask_user, cf_{tc_id})
3. 普通单工具审批 (tool_approval, cf_{tc_id})
4. MultiAgentMesh 子代理冒泡审批 (tool_approval, cf_sub_{agent_id}_{tc_id}，单协程挂起不阻塞兄弟代理)
"""

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncGenerator, Callable, Optional
from uuid import uuid4

from core.config import settings
from models.schemas.chat import SSEEventName
from models.schemas.stream_envelope import EnvelopeEmitter
from services.agent_state_machine import (
    AgentLifecycleState,
    AgentRunMode,
    AgentStateMachine,
    PreemptiveController,
)
from services.permission_manager import (
    PermissionDecision,
    build_scope_signature,
    build_tool_approval_item,
    permission_manager,
)
from services.tool_adapter import ToolAdapter

logger = logging.getLogger("genesis.chat.approval_coordinator")


@dataclass
class ApprovalOutcome:
    """单次审批/澄清挂起后的结构化决议载体"""

    request_id: str
    decision: str = "dismissed"
    raw_result: Any = None


class ApprovalCoordinator:
    """统一收口 HITL 确认信封构造、注册、超时处理、取消传播与状态解析"""

    @staticmethod
    def build_envelope(
        *,
        request_id: str,
        session_id: Any,
        kind: str,
        items: list[dict[str, Any]],
        agent_id: Optional[str] = None,
        agent_role: Optional[str] = None,
        display_name: Optional[str] = None,
        timeout_s: Optional[float] = None,
    ) -> tuple[dict[str, Any], float]:
        eff_timeout = (
            float(timeout_s)
            if timeout_s is not None
            else float(settings.CONFIRMATION_TIMEOUT_S)
        )
        expires_at = (
            datetime.now(timezone.utc) + timedelta(seconds=eff_timeout)
        ).isoformat()
        envelope: dict[str, Any] = {
            "request_id": request_id,
            "session_id": str(session_id),
            "agent_id": agent_id,
            "kind": kind,
            "dismissible": True,
            "allow_chat_override": True,
            "timeout_ms": int(round(eff_timeout * 1000)),
            "expires_at": expires_at,
            "items": items,
        }
        if agent_role:
            envelope["agent_role"] = agent_role
        if display_name:
            envelope["display_name"] = display_name
        return envelope, eff_timeout

    @staticmethod
    def record_rejected_file_modification(
        *,
        session_id: Any,
        tool_name: str,
        tool_args: dict[str, Any],
        patch_id: str,
        workspace_root: Optional[str] = None,
    ) -> None:
        ws_method = None
        if tool_name.startswith("workspace__"):
            _, _, ws_method = ToolAdapter.parse_namespaced_tool(tool_name)
        elif tool_name in ("edit_file", "write_file"):
            ws_method = tool_name
        if ws_method in ("edit_file", "write_file"):
            f_path = tool_args.get("path") or ""
            if f_path:
                from services.context_compiler import workspace_dirty_tracker

                kwargs: dict[str, Any] = {
                    "session_id": str(session_id),
                    "path": f_path,
                    "source": "diff_rejected",
                    "patch_id": patch_id,
                }
                if workspace_root is not None:
                    kwargs["workspace_root"] = workspace_root
                workspace_dirty_tracker.record_user_external_modification(**kwargs)

    async def await_confirmation(
        self,
        *,
        emitter: EnvelopeEmitter,
        session_id: Any,
        request_id: str,
        envelope: dict[str, Any],
        outcome: ApprovalOutcome,
        timeout_s: float,
        default_decision: str = "dismissed",
        allow_bool_result: bool = False,
        expected_scope_signature: Optional[str] = None,
        expected_item_scopes: Optional[dict[str, tuple[Optional[str], Optional[str]]]] = None,
        user_id: Optional[str] = None,
        workspace_root: Optional[str] = None,
        risk_level: Optional[str] = None,
        timeout_log_message: Optional[str] = None,
    ) -> AsyncGenerator[str, None]:
        """注册审批 Future -> 发射 CONFIRMATION_REQUIRED -> 等待用户响应 -> 发射 CONFIRMATION_RESOLVED。"""
        reg_kwargs: dict[str, Any] = {"envelope": envelope}
        if expected_scope_signature is not None:
            reg_kwargs["expected_scope_signature"] = expected_scope_signature
        if expected_item_scopes is not None:
            reg_kwargs["expected_item_scopes"] = expected_item_scopes
        if user_id is not None:
            reg_kwargs["user_id"] = str(user_id)
        if workspace_root is not None:
            reg_kwargs["workspace_root"] = workspace_root
        if risk_level is not None:
            reg_kwargs["risk_level"] = risk_level

        fut = permission_manager.register(str(session_id), request_id, **reg_kwargs)
        yield emitter.emit_sse(
            SSEEventName.CONFIRMATION_REQUIRED.value,
            envelope,
        )

        try:
            raw_result = await asyncio.wait_for(fut, timeout=timeout_s)
        except asyncio.TimeoutError:
            permission_manager.resolve(
                str(session_id),
                request_id,
                {"decision": "timeout"},
            )
            raw_result = {"decision": "timeout"}
            if timeout_log_message:
                logger.info(timeout_log_message)
        except asyncio.CancelledError:
            permission_manager.resolve(
                str(session_id),
                request_id,
                {"decision": "dismissed"},
            )
            yield emitter.emit_sse(
                SSEEventName.CONFIRMATION_RESOLVED.value,
                {
                    "request_id": request_id,
                    "decision": "dismissed",
                },
            )
            raise

        if isinstance(raw_result, dict):
            decision = str(raw_result.get("decision") or default_decision)
        elif allow_bool_result:
            decision = "approved" if bool(raw_result) else "rejected"
        else:
            decision = default_decision

        outcome.decision = decision
        outcome.raw_result = raw_result

        yield emitter.emit_sse(
            SSEEventName.CONFIRMATION_RESOLVED.value,
            {
                "request_id": request_id,
                "decision": decision,
            },
        )

    async def try_batch_approve_tools(
        self,
        *,
        emitter: EnvelopeEmitter,
        session_id: Any,
        user_id: str,
        step: int,
        workspace_root: str,
        permission_mode: Any,
        state_machine: AgentStateMachine,
        controller: PreemptiveController,
        normal_tool_calls: list[dict[str, Any]],
        pre_batch_decisions: dict[str, tuple[str, Optional[str]]],
    ) -> AsyncGenerator[str, None]:
        """预扫描同一步中 >= 2 个需审批且无同文件冲突的普通工具，合批为一个 batch_approval 请求。"""
        is_plan_mode_active = (
            state_machine.state == AgentLifecycleState.PLANNING
            or state_machine.mode == AgentRunMode.PLAN
        )
        if len(normal_tool_calls) < 2 or controller.preempt_event.is_set():
            return

        pending_batch_items: list[dict[str, Any]] = []
        batch_item_meta: list[tuple[str, str, Optional[str]]] = []
        expected_item_scopes: dict[str, tuple[Optional[str], Optional[str]]] = {}

        for tc in normal_tool_calls:
            b_tc_id = tc["id"]
            b_tc_name = tc["name"]
            b_tc_args = tc["arguments"]
            if b_tc_name == "agent__ask_user":
                continue
            if is_plan_mode_active and state_machine.is_tool_mutating(
                b_tc_name, b_tc_args
            ):
                continue
            b_dec, b_reason = permission_manager.evaluate(
                b_tc_name,
                b_tc_args,
                workspace_root=workspace_root,
                permission_mode=permission_mode,
            )
            if b_dec != PermissionDecision.ASK:
                continue
            b_sig = build_scope_signature(
                b_tc_name, b_tc_args, workspace_root=workspace_root
            )
            if permission_manager.is_allowed(
                str(user_id), str(session_id), workspace_root, b_sig
            ):
                continue
            b_item = build_tool_approval_item(
                tool_call_id=b_tc_id,
                tool_name=b_tc_name,
                args=b_tc_args,
                perm_reason=b_reason,
                scope_signature=b_sig,
                workspace_root=workspace_root,
            )
            pending_batch_items.append(b_item)
            batch_item_meta.append((str(b_item["item_id"]), str(b_tc_id), b_reason))
            expected_item_scopes[str(b_item["item_id"])] = (
                b_sig,
                b_item.get("risk_level"),
            )

        batch_paths = [
            str(it["code_preview"].get("filename"))
            for it in pending_batch_items
            if isinstance(it.get("code_preview"), dict)
            and it["code_preview"].get("filename")
        ]
        can_batch = len(pending_batch_items) >= 2 and len(batch_paths) == len(
            set(batch_paths)
        )
        if not can_batch:
            return

        batch_req_id = f"cfb_{step}_{uuid4().hex[:8]}"
        batch_envelope, timeout_s = self.build_envelope(
            request_id=batch_req_id,
            session_id=session_id,
            kind="batch_approval",
            items=pending_batch_items,
            agent_id=None,
        )
        outcome = ApprovalOutcome(request_id=batch_req_id)
        async for sse in self.await_confirmation(
            emitter=emitter,
            session_id=session_id,
            request_id=batch_req_id,
            envelope=batch_envelope,
            outcome=outcome,
            timeout_s=timeout_s,
            default_decision="dismissed",
            user_id=str(user_id),
            workspace_root=workspace_root,
            expected_item_scopes=expected_item_scopes,
            timeout_log_message=(
                f"会话 [{session_id}] 批量审批 [{batch_req_id}] 超时 ({timeout_s}s)，整批自动拒绝"
            ),
        ):
            yield sse

        raw_item_decisions = (
            outcome.raw_result.get("item_decisions")
            if isinstance(outcome.raw_result, dict)
            and isinstance(outcome.raw_result.get("item_decisions"), dict)
            else {}
        )
        for b_item_id, b_tc_id, b_reason in batch_item_meta:
            if outcome.decision != "submitted":
                pre_batch_decisions[b_tc_id] = (outcome.decision, b_reason)
            else:
                entry_dec = raw_item_decisions.get(b_item_id)
                dec_val = (
                    str(entry_dec.get("decision") or "rejected")
                    if isinstance(entry_dec, dict)
                    else "rejected"
                )
                pre_batch_decisions[b_tc_id] = (
                    "approved" if dec_val == "approved" else "rejected",
                    b_reason,
                )

    async def request_subagent_approval(
        self,
        *,
        session_id: Any,
        user_id: Optional[str],
        workspace_root: str,
        agent_id: str,
        agent_role: str,
        display_name: Optional[str] = None,
        tool_call_id: Optional[str] = None,
        tool_name: str,
        tool_args: dict[str, Any],
        perm_reason: Optional[str] = None,
        scope_signature: Optional[str] = None,
        emit_callback: Optional[Callable[[str, dict[str, Any]], None]] = None,
        on_status_change: Optional[Callable[[str], None]] = None,
        timeout_s: Optional[float] = None,
    ) -> ApprovalOutcome:
        """子代理冒泡审批：仅挂起当前子代理协程 Future，不阻塞主代理或兄弟子代理。"""
        sid = str(session_id)
        uid = str(user_id) if user_id else ""
        if scope_signature and permission_manager.is_allowed(
            uid, sid, workspace_root, scope_signature
        ):
            return ApprovalOutcome(request_id="", decision="approved")

        tc_key = tool_call_id or uuid4().hex[:8]
        request_id = f"cf_sub_{agent_id}_{tc_key}"
        approval_item = build_tool_approval_item(
            tool_call_id=tc_key,
            tool_name=tool_name,
            args=tool_args,
            perm_reason=perm_reason,
            scope_signature=scope_signature,
            workspace_root=workspace_root,
        )
        envelope, eff_timeout = self.build_envelope(
            request_id=request_id,
            session_id=sid,
            kind="tool_approval",
            items=[approval_item],
            agent_id=agent_id,
            agent_role=agent_role,
            display_name=display_name,
            timeout_s=timeout_s,
        )

        # permission_manager.register 内部会自动向 session_event_bus 发布 confirmation_required
        fut = permission_manager.register(
            sid,
            request_id,
            envelope=envelope,
            expected_scope_signature=scope_signature,
            user_id=str(user_id) if user_id else None,
            workspace_root=workspace_root,
            risk_level=approval_item.get("risk_level"),
        )
        if emit_callback is not None:
            try:
                emit_callback(SSEEventName.CONFIRMATION_REQUIRED.value, envelope)
            except Exception:
                pass
        if on_status_change is not None:
            on_status_change("awaiting_approval")

        try:
            raw_result = await asyncio.wait_for(fut, timeout=eff_timeout)
        except asyncio.TimeoutError:
            permission_manager.resolve(sid, request_id, {"decision": "timeout"})
            raw_result = {"decision": "timeout"}
            logger.info(
                "会话 [%s] 子代理 [%s] 工具审批 [%s] 超时 (%ss)，自动判定拒绝",
                sid,
                agent_id,
                request_id,
                eff_timeout,
            )
        except asyncio.CancelledError:
            permission_manager.resolve(sid, request_id, {"decision": "dismissed"})
            if emit_callback is not None:
                try:
                    emit_callback(
                        SSEEventName.CONFIRMATION_RESOLVED.value,
                        {
                            "request_id": request_id,
                            "decision": "dismissed",
                            "agent_id": agent_id,
                        },
                    )
                except Exception:
                    pass
            raise

        if isinstance(raw_result, dict):
            decision = str(raw_result.get("decision") or "rejected")
        elif isinstance(raw_result, bool):
            decision = "approved" if raw_result else "rejected"
        else:
            decision = "rejected"

        if emit_callback is not None:
            try:
                emit_callback(
                    SSEEventName.CONFIRMATION_RESOLVED.value,
                    {
                        "request_id": request_id,
                        "decision": decision,
                        "agent_id": agent_id,
                    },
                )
            except Exception:
                pass

        if decision != "approved":
            self.record_rejected_file_modification(
                session_id=sid,
                tool_name=tool_name,
                tool_args=tool_args,
                patch_id=tc_key,
                workspace_root=workspace_root,
            )

        if on_status_change is not None:
            on_status_change("running")

        return ApprovalOutcome(
            request_id=request_id,
            decision=decision,
            raw_result=raw_result,
        )


approval_coordinator = ApprovalCoordinator()
