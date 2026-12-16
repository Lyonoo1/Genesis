"""ReAct 单轮执行器 (TurnExecutor)。

负责从 `ChatService.handle_stream` 拆出的 ReAct 主循环：
- 步级 Token 预算压缩与 LLM 抢占式流式调用
- `@swarm` 多智能体并行协同标准编排协议注入
- 无工具调用时的 Auto-Continue 续写、Plan 识别与尾随 Steering 注入
- 全量工具（含 MultiAgentMesh 四原语）的 Plan Mode 门控、HITL 审批、状态机执行、输出压缩与工作台联动
- 步尾抢占恢复、DoomLoopDetector 软纠偏与硬停止优雅总结
"""

import asyncio
import json
import logging
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncGenerator, Callable, Optional
from urllib.parse import urlparse

from core.exceptions import AppException, ErrorCode
from models.schemas.chat import ChatRequest, SSEEventName
from models.schemas.message import (
    MessageCreate,
    MessageRole,
    MessageStatus,
    ToolCallItem,
)
from models.schemas.stream_envelope import EnvelopeEmitter, StreamChannel
from services.agent_guard import DoomLoopDetector
from services.agent_state_machine import (
    AgentLifecycleState,
    AgentRunMode,
    AgentStateMachine,
    PreemptiveController,
    tool_registry,
)
from services.chat.approval_coordinator import (
    ApprovalCoordinator,
    ApprovalOutcome,
    approval_coordinator,
)
from services.context_manager import ContextManager
from services.permission_manager import (
    PermissionDecision,
    build_scope_signature,
    build_tool_approval_item,
    permission_manager,
)
from services.tool_adapter import ToolAdapter
from services.workspace_tool_executor import WorkspaceToolExecutor

logger = logging.getLogger("genesis.chat.turn_executor")


@dataclass
class TurnExecutionContext:
    """ReAct 执行器跨步骤可变上下文载体"""

    service: Any
    session_id: Any
    req: ChatRequest
    user_id: str
    workspace_root: str
    effective_model: str
    effective_api_key: Optional[str]
    effective_base_url: Optional[str]
    effective_provider: Optional[str]
    effective_context_window: int
    emitter: EnvelopeEmitter
    bg_sse_queue: asyncio.Queue[str]
    bg_emitter: EnvelopeEmitter
    drain_bg_sse: Callable[[], list[str]]
    controller: PreemptiveController
    state_machine: AgentStateMachine
    available_tools: list[dict[str, Any]]
    tools_lookup: dict[str, Any]
    messages: list[dict[str, Any]]
    permission_mode: Any
    allow_ask_user: bool
    max_steps: int
    last_message_id: Any
    swarm_mode: bool = False
    title_task: Optional[asyncio.Task] = None
    loop_detector: DoomLoopDetector = field(default_factory=DoomLoopDetector)
    total_input_tokens: int = 0
    total_output_tokens: int = 0
    step: int = 1


SWARM_ORCHESTRATION_PROTOCOL = (
    "<swarm_orchestration_protocol>\n"
    "已激活 @swarm 多智能体并行协同编排协议。你必须作为主架构编排者，严格按以下三阶段推进复杂任务：\n"
    "1. 并行探索阶段（Parallel Explore）：在同一轮连续调用多个 `workspace__spawn_agent(mode=\"explore\")`，"
    "按模块/关注点并发调研代码结构、接口契约与依赖关系，并通过 `workspace__wait_agent(return_when=\"ALL_COMPLETED\")` 汇聚上下文。\n"
    "2. 无冲突写作用域并行实现阶段（Disjoint Write-Scope Parallel Implementation）：将需要修改的文件划分为互不重叠的 `write_scope` 切片，"
    "在同一轮并行派发多个 `workspace__spawn_agent(mode=\"code_worker\", write_scope=[...])`；"
    "严禁为并行 worker 分配重叠写作用域（若确实存在串行依赖，系统将自动进入写锁排队并在释放时唤醒），"
    "必要时可通过 `workspace__send_input` 实时纠偏或 `workspace__close_agent` 单点终止释放锁。\n"
    "3. 独立测试验证阶段（Independent Verify）：实现完成后派发 `workspace__spawn_agent(mode=\"verify\")` 独立运行测试与构建校验，"
    "最终汇总所有子代理完整报告与变更文件清单输出高信噪比交付结论。\n"
    "</swarm_orchestration_protocol>"
)


class TurnExecutor:
    """ReAct 单步循环与工具编排执行器"""

    def __init__(self, coordinator: Optional[ApprovalCoordinator] = None) -> None:
        self.coordinator = coordinator or approval_coordinator

    @staticmethod
    def inject_swarm_protocol_if_needed(ctx: TurnExecutionContext) -> bool:
        """若本轮开启了 swarm_mode，仅向当轮末尾 user 消息追加标准并行编排协议（不破坏历史 Prefix KV Cache）。"""
        enabled = bool(ctx.swarm_mode or getattr(ctx.req, "swarm_mode", False))
        if not enabled:
            return False
        for idx in range(len(ctx.messages) - 1, -1, -1):
            msg = ctx.messages[idx]
            if msg.get("role") == "user":
                raw_content = msg.get("content")
                if isinstance(raw_content, list):
                    already_injected = any(
                        isinstance(part, dict)
                        and "<swarm_orchestration_protocol>" in str(part.get("text") or "")
                        for part in raw_content
                    )
                    if already_injected:
                        return False
                    updated = dict(msg)
                    updated["content"] = [
                        *raw_content,
                        {"type": "text", "text": SWARM_ORCHESTRATION_PROTOCOL},
                    ]
                    ctx.messages[idx] = updated
                    return True
                existing = str(raw_content or "")
                if "<swarm_orchestration_protocol>" in existing:
                    return False
                updated = dict(msg)
                updated["content"] = (
                    f"{existing}\n\n{SWARM_ORCHESTRATION_PROTOCOL}"
                    if existing
                    else SWARM_ORCHESTRATION_PROTOCOL
                )
                ctx.messages[idx] = updated
                return True
        ctx.messages.append({"role": "user", "content": SWARM_ORCHESTRATION_PROTOCOL})
        return True

    async def _flush_title_task(
        self, ctx: TurnExecutionContext
    ) -> AsyncGenerator[str, None]:
        if not ctx.title_task:
            return
        try:
            if ctx.title_task.done():
                gen_title = ctx.title_task.result()
            else:
                gen_title = await asyncio.wait_for(
                    asyncio.shield(ctx.title_task), timeout=0.8
                )
            if gen_title:
                yield ctx.emitter.emit_sse(
                    SSEEventName.SESSION_TITLE_UPDATED.value,
                    {"session_id": str(ctx.session_id), "title": gen_title},
                )
        except Exception:
            pass
        ctx.title_task = None

    async def _resolve_tool_meta(
        self, ctx: TurnExecutionContext, tc_name: str
    ) -> dict[str, Any]:
        tool_meta = ctx.tools_lookup.get(tc_name)
        if tool_meta:
            return tool_meta

        kind, target, method = ToolAdapter.parse_namespaced_tool(tc_name)
        if kind == "agent" and method == "ask_user":
            return {"type": "agent", "method": "ask_user"}
        if kind == "workspace" or tool_registry.get(tc_name) is not None:
            return {"type": "workspace", "method": method}
        if kind == "skill":
            skill_obj = None
            try:
                skill_obj = await ctx.service.skill_repo.get_by_name(
                    ctx.user_id, target
                )
            except Exception:
                pass
            if not skill_obj:
                skill_obj = {"id": target, "name": target}
            return {"type": "skill", "data": skill_obj}
        if kind == "mcp":
            srv_obj = None
            try:
                srv_obj = await ctx.service.mcp_repo.get_by_name(ctx.user_id, target)
            except Exception:
                pass
            if not srv_obj:
                srv_obj = {"name": target}
            return {
                "type": "mcp",
                "server": srv_obj,
                "raw_name": method,
            }
        raise AppException(
            code=ErrorCode.NOT_FOUND,
            message=f"未找到工具 [{tc_name}] 的执行器配置",
        )

    async def _handle_llm_preempt(
        self,
        ctx: TurnExecutionContext,
        step_text: str,
        step_reasoning: str,
    ) -> AsyncGenerator[str, None]:
        step = ctx.step
        ctx.state_machine.transition_to(
            AgentLifecycleState.INTERRUPTED,
            reason="preempted_during_llm_stream",
            step=step,
        )
        anchor = ctx.controller.build_recovery_anchor(
            step=step,
            step_text=step_text,
            partial_stdout=ctx.controller.partial_stdout,
        )
        steered_texts = ctx.controller.drain_steering_messages()
        combined_steer = "\n\n".join(steered_texts)

        yield ctx.emitter.emit_sse(
            SSEEventName.PREEMPTED.value,
            {
                "session_id": str(ctx.session_id),
                "step": step,
                "partial_text": step_text,
                "partial_stdout": ctx.controller.partial_stdout,
                "steered_content": combined_steer,
                "recovery_anchor": anchor,
            },
        )

        if step_text or step_reasoning:
            partial_asst = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.ASSISTANT,
                    content=step_text or step_reasoning,
                    reasoning_content=step_reasoning if step_reasoning else None,
                    status=MessageStatus.SUCCESS,
                ),
            )
            ctx.last_message_id = partial_asst["id"]
            ctx.messages.append(
                {"role": "assistant", "content": step_text or step_reasoning}
            )

        if combined_steer:
            steer_msg = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.USER,
                    content=combined_steer,
                    status=MessageStatus.SUCCESS,
                ),
            )
            ctx.last_message_id = steer_msg["id"]
            ctx.messages.append(
                {"role": "user", "content": f"{anchor}\n{combined_steer}"}
            )
            yield ctx.emitter.emit_sse(
                SSEEventName.MID_TASK_STEERED.value,
                {
                    "session_id": str(ctx.session_id),
                    "content": combined_steer,
                    "recovery_anchor": anchor,
                    "step": step,
                },
            )
        else:
            ctx.messages.append({"role": "user", "content": anchor})

        ctx.controller.clear_preempt()
        ctx.state_machine.transition_to(
            AgentLifecycleState.COMPILING_CONTEXT,
            reason="resume_after_llm_preempt",
            step=step,
        )

    async def _handle_no_tool_turn(
        self,
        ctx: TurnExecutionContext,
        step_text: str,
        step_reasoning: str,
        finish_reason: str,
        continue_flag: list[bool],
    ) -> AsyncGenerator[str, None]:
        """处理无工具调用的文本收尾（含 Auto-Continue 续写、Plan 检测与尾随 Steering）。"""
        step = ctx.step
        auto_continue_round = 0
        max_auto_continue = 3

        while finish_reason == "length" and auto_continue_round < max_auto_continue:
            auto_continue_round += 1
            logger.info(
                "会话 [%s] 触发 Claude 式无感自动接力续写 (第 %d/%d 轮)",
                ctx.session_id,
                auto_continue_round,
                max_auto_continue,
            )

            continue_messages = list(ctx.messages)
            if step_text:
                continue_messages.append({"role": "assistant", "content": step_text})
                continue_messages.append(
                    {
                        "role": "user",
                        "content": "你的回复因达到单次输出上限被截断，请紧接着上一句截断处直接继续输出后面的内容或代码，严禁重复前面已有文字。",
                    }
                )
            elif step_reasoning:
                continue_messages.append(
                    {
                        "role": "user",
                        "content": "思考推导已充分，请立即直接输出最终完整的代码或答复正文，不要再进行冗长思考推演。",
                    }
                )
            else:
                break

            continue_stream = ctx.service.llm_adapter.stream_chat(
                messages=continue_messages,
                tools=None,
                model=ctx.effective_model,
                temperature=ctx.req.temperature or 0.7,
                max_tokens=ctx.req.max_tokens,
                api_key=ctx.effective_api_key,
                base_url=ctx.effective_base_url,
                provider=ctx.effective_provider,
            )

            finish_reason = "stop"
            async for c in ctx.service._iter_preemptible_stream(
                continue_stream, ctx.controller
            ):
                if c.type == "text":
                    step_text += c.text or ""
                    yield ctx.emitter.emit_sse(
                        SSEEventName.TEXT_DELTA.value,
                        {"delta": c.text, "step": step},
                    )
                elif c.type == "reasoning":
                    step_reasoning += c.text or ""
                    yield ctx.emitter.emit_sse(
                        SSEEventName.REASONING_DELTA.value,
                        {"delta": c.text, "step": step},
                    )
                elif c.type == "finish":
                    finish_reason = c.finish_reason or "stop"
                    ctx.total_input_tokens += c.input_tokens
                    ctx.total_output_tokens += c.output_tokens

        final_content = step_text
        if not final_content:
            if finish_reason == "length":
                final_content = "⚠️ **[生成截断]** 模型的深度思考已多次耗尽配额未能输出正文。已保留上方思考过程，建议调大上下文或提示模型精简推导。"
            elif step_reasoning:
                final_content = step_reasoning

            if final_content:
                yield ctx.emitter.emit_sse(
                    SSEEventName.TEXT_DELTA.value,
                    {"delta": final_content, "step": step},
                )

        assistant_msg = await ctx.service.message_repo.create(
            user_id=ctx.user_id,
            msg_in=MessageCreate(
                session_id=ctx.session_id,
                parent_id=ctx.last_message_id,
                role=MessageRole.ASSISTANT,
                content=final_content,
                reasoning_content=step_reasoning if step_reasoning else None,
                status=MessageStatus.SUCCESS,
            ),
        )
        ctx.last_message_id = assistant_msg["id"]

        plan_info = ctx.state_machine.detect_proposed_plan(final_content, step=step)
        if plan_info is not None:
            yield ctx.emitter.emit_sse(
                SSEEventName.STATE_TRANSITION.value,
                ctx.state_machine.transition_history[-1],
                channel=StreamChannel.PLAN_STATE,
            )
            yield ctx.emitter.emit_sse(
                SSEEventName.PLAN_PROPOSED.value,
                plan_info,
                channel=StreamChannel.PLAN_STATE,
            )

        yield ctx.emitter.emit_sse(
            SSEEventName.STEP_FINISH.value,
            {"step": step, "finish_reason": finish_reason},
        )

        async for title_sse in self._flush_title_task(ctx):
            yield title_sse

        steered_texts = ctx.controller.drain_steering_messages()
        if steered_texts:
            combined_steer = "\n\n".join(steered_texts)
            logger.info(
                "会话 [%s] 在 Step %d (文本回复结束) 检测到实时插话: %s",
                ctx.session_id,
                step,
                combined_steer,
            )
            steer_msg = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.USER,
                    content=combined_steer,
                    status=MessageStatus.SUCCESS,
                ),
            )
            ctx.last_message_id = steer_msg["id"]
            asst_text = final_content or step_reasoning or "已完成当前步骤。"
            ctx.messages.append({"role": "assistant", "content": asst_text})
            ctx.messages.append({"role": "user", "content": combined_steer})
            ctx.controller.clear_preempt()
            ctx.state_machine.transition_to(
                AgentLifecycleState.COMPILING_CONTEXT,
                reason="steered_after_text_step",
                step=step,
            )
            yield ctx.emitter.emit_sse(
                SSEEventName.MID_TASK_STEERED.value,
                {
                    "session_id": str(ctx.session_id),
                    "content": combined_steer,
                    "step": step,
                },
            )
            ctx.step += 1
            if ctx.step <= ctx.max_steps:
                continue_flag[0] = True

    async def _emit_workbench_side_effects(
        self,
        ctx: TurnExecutionContext,
        tc_name: str,
        tc_args: dict[str, Any],
        tool_meta: Optional[dict[str, Any]],
        res_payload: dict[str, Any],
    ) -> AsyncGenerator[str, None]:
        """工具成功执行后的工作台联动（WorkspaceDirtyTracker、FileChange、WebPreview）。"""
        is_workspace_tool = (
            (tool_meta and tool_meta.get("type") == "workspace")
            or tc_name.startswith("workspace__")
        )
        ws_method = None
        if is_workspace_tool:
            _, _, ws_method = ToolAdapter.parse_namespaced_tool(tc_name)

        if ws_method in ("read_file", "write_file", "edit_file"):
            from services.context_compiler import workspace_dirty_tracker

            f_path = res_payload.get("path") or tc_args.get("path", "")
            if f_path:
                if ws_method == "read_file":
                    f_content = res_payload.get("content") or ""
                    act = "read"
                elif ws_method == "write_file":
                    f_content = (
                        res_payload.get("modified_content")
                        or tc_args.get("content", "")
                    )
                    act = "write"
                else:
                    f_content = (
                        res_payload.get("modified_content")
                        or tc_args.get("new_string", "")
                    )
                    act = "edit"

                if (
                    not f_content
                    and ctx.workspace_root
                    and not str(ctx.workspace_root).startswith("bridge://")
                ):
                    try:
                        disk_fp = (Path(ctx.workspace_root) / f_path).resolve()
                        if disk_fp.exists() and disk_fp.is_file():
                            f_content = disk_fp.read_text(
                                encoding="utf-8", errors="replace"
                            )
                    except Exception:
                        pass

                workspace_dirty_tracker.record_agent_file_access(
                    session_id=str(ctx.session_id),
                    path=f_path,
                    content=f_content,
                    action=act,
                    workspace_root=ctx.workspace_root,
                )

        if ws_method in ("write_file", "edit_file") and res_payload.get("success"):
            yield ctx.emitter.emit_sse(
                SSEEventName.WORKBENCH_FILE_CHANGE.value,
                {
                    "path": res_payload.get("path") or tc_args.get("path", ""),
                    "name": res_payload.get("name")
                    or os.path.basename(res_payload.get("path", "")),
                    "unified_diff": res_payload.get("diff", ""),
                    "diff": res_payload.get("diff", ""),
                    "additions": res_payload.get("additions", 0),
                    "deletions": res_payload.get("deletions", 0),
                    "original_content": res_payload.get("original_content", ""),
                    "modified_content": res_payload.get("modified_content", ""),
                    "patch_id": res_payload.get("patch_id"),
                    "snapshot_id": res_payload.get("patch_id"),
                },
                channel=StreamChannel.WORKBENCH_DIFF,
            )

        if ws_method in ("execute_command", "exec_command", "write_stdin"):
            detected_url = res_payload.get("url") or res_payload.get("detected_url")
            detected_port = None

            if not detected_url:
                combined_out = res_payload.get("stdout") or ""
                if not combined_out and res_payload.get("recent_logs"):
                    combined_out = "\n".join(res_payload.get("recent_logs") or [])
                if combined_out:
                    m = WorkspaceToolExecutor.PORT_REGEX.search(combined_out)
                    if m:
                        if m.groupdict().get("p4"):
                            detected_url = m.group("p4")
                        else:
                            p_str = (
                                m.groupdict().get("p1")
                                or m.groupdict().get("p2")
                                or m.groupdict().get("p3")
                            )
                            if p_str:
                                detected_port = int(p_str)
                                detected_url = f"http://localhost:{detected_port}"

            if detected_url:
                detected_url = detected_url.replace("://0.0.0.0", "://localhost")
                if not detected_port:
                    try:
                        p = urlparse(detected_url)
                        detected_port = p.port
                    except Exception:
                        pass

                yield ctx.emitter.emit_sse(
                    SSEEventName.WORKBENCH_PREVIEW.value,
                    {
                        "url": detected_url,
                        "port": detected_port,
                    },
                )

    async def _execute_normal_tools(
        self,
        ctx: TurnExecutionContext,
        step_text: str,
        normal_tool_calls: list[dict[str, Any]],
        pre_batch_decisions: dict[str, tuple[str, Optional[str]]],
        step_tool_audit: list[dict[str, Any]],
    ) -> AsyncGenerator[str, None]:
        """串行执行普通工具（包含 PlanMode 守卫、agent__ask_user、三档权限与工作台联动）。"""
        step = ctx.step
        for tc in normal_tool_calls:
            tc_id = tc["id"]
            tc_name = tc["name"]
            tc_args = tc["arguments"]

            tool_meta: Optional[dict[str, Any]] = ctx.tools_lookup.get(tc_name)
            res_payload: Any = None
            is_error = False

            if ctx.controller.preempt_event.is_set() and not ctx.controller.abort_event.is_set():
                anchor = ctx.controller.build_recovery_anchor(
                    step=step,
                    step_text=step_text,
                    partial_stdout=ctx.controller.partial_stdout,
                )
                res_payload = {
                    "success": False,
                    "preempted": True,
                    "recovery_anchor": anchor,
                    "error": anchor,
                }
                is_error = True
            else:
                try:
                    tool_meta = await self._resolve_tool_meta(ctx, tc_name)

                    # Plan Mode 门控优先于权限弹窗
                    if (
                        ctx.state_machine.state == AgentLifecycleState.PLANNING
                        or ctx.state_machine.mode == AgentRunMode.PLAN
                    ) and ctx.state_machine.is_tool_mutating(tc_name, tc_args):
                        res_payload = await ctx.state_machine.execute_tool_call(
                            tool_name=tc_name,
                            tool_args=tc_args,
                            workspace_root=ctx.workspace_root,
                            user_id=str(ctx.user_id),
                            session_id=str(ctx.session_id),
                            tool_meta=tool_meta,
                            skill_engine=ctx.service.skill_engine,
                            mcp_client_manager=ctx.service.mcp_client_manager,
                            controller=ctx.controller,
                            step=step,
                        )
                        is_error = True

                    # 内置澄清/参数表单工具 agent__ask_user
                    if res_payload is None and not is_error and tc_name == "agent__ask_user":
                        if not ctx.allow_ask_user:
                            res_payload = {
                                "status": "disabled",
                                "hint": "用户已在设置中关闭主动澄清提问，请基于现有上下文与合理假设直接执行。",
                            }
                        else:
                            ask_items, ask_kind = permission_manager.normalize_ask_items(
                                tc_args.get("items")
                            )
                            if not ask_items:
                                res_payload = {
                                    "status": "invalid_items",
                                    "hint": "提问参数 items 为空或无效，请直接基于现有上下文继续执行。",
                                }
                            else:
                                quota_ok, short_circuit = (
                                    permission_manager.check_and_consume_ask_quota(
                                        str(ctx.session_id)
                                    )
                                )
                                if not quota_ok:
                                    res_payload = short_circuit
                                else:
                                    request_id = f"cf_{tc_id}"
                                    ask_envelope, timeout_s = self.coordinator.build_envelope(
                                        request_id=request_id,
                                        session_id=ctx.session_id,
                                        kind=ask_kind,
                                        items=ask_items,
                                        agent_id=None,
                                    )
                                    ask_outcome = ApprovalOutcome(request_id=request_id)
                                    async for sse in self.coordinator.await_confirmation(
                                        emitter=ctx.emitter,
                                        session_id=ctx.session_id,
                                        request_id=request_id,
                                        envelope=ask_envelope,
                                        outcome=ask_outcome,
                                        timeout_s=timeout_s,
                                        default_decision="dismissed",
                                        timeout_log_message=(
                                            f"会话 [{ctx.session_id}] 澄清提问 [{request_id}] 超时，按默认项推进"
                                        ),
                                    ):
                                        yield sse

                                    decision = ask_outcome.decision
                                    permission_manager.record_ask_outcome(
                                        str(ctx.session_id), decision
                                    )
                                    if decision == "submitted":
                                        res_payload = {
                                            "status": "submitted",
                                            "answers": (
                                                ask_outcome.raw_result.get("answers")
                                                if isinstance(ask_outcome.raw_result, dict)
                                                else {}
                                            )
                                            or {},
                                        }
                                    elif decision == "superseded_by_message":
                                        res_payload = {
                                            "status": "superseded_by_message",
                                            "hint": "用户已发送新的消息指令，请优先遵循用户的最新消息推进。",
                                        }
                                    else:
                                        res_payload = {
                                            "status": decision,
                                            "hint": "用户未回答，请直接采用 recommended 默认项推进，禁止就同一问题再次提问",
                                        }

                    # 三档权限管线 + 批量预决议 + 单工具审批
                    if res_payload is None and not is_error:
                        if tc_id in pre_batch_decisions:
                            b_decision, b_perm_reason = pre_batch_decisions[tc_id]
                            if b_decision != "approved":
                                is_error = True
                                res_payload = {
                                    "error": f"用户未批准（{b_decision}）: {b_perm_reason}"
                                }
                                self.coordinator.record_rejected_file_modification(
                                    session_id=ctx.session_id,
                                    tool_name=tc_name,
                                    tool_args=tc_args,
                                    patch_id=f"cfb_{tc_id}",
                                )
                        else:
                            perm_decision, perm_reason = permission_manager.evaluate(
                                tc_name,
                                tc_args,
                                workspace_root=ctx.workspace_root,
                                permission_mode=ctx.permission_mode,
                            )
                            sig = (
                                build_scope_signature(
                                    tc_name, tc_args, workspace_root=ctx.workspace_root
                                )
                                if perm_decision == PermissionDecision.ASK
                                else None
                            )
                            if (
                                perm_decision == PermissionDecision.ASK
                                and permission_manager.is_allowed(
                                    str(ctx.user_id),
                                    str(ctx.session_id),
                                    ctx.workspace_root,
                                    sig,
                                )
                            ):
                                perm_decision = PermissionDecision.ALLOW

                            if perm_decision == PermissionDecision.DENY:
                                is_error = True
                                res_payload = {"error": perm_reason}
                            elif perm_decision == PermissionDecision.ASK:
                                request_id = f"cf_{tc_id}"
                                approval_item = build_tool_approval_item(
                                    tool_call_id=tc_id,
                                    tool_name=tc_name,
                                    args=tc_args,
                                    perm_reason=perm_reason,
                                    scope_signature=sig,
                                    workspace_root=ctx.workspace_root,
                                )
                                approval_envelope, timeout_s = (
                                    self.coordinator.build_envelope(
                                        request_id=request_id,
                                        session_id=ctx.session_id,
                                        kind="tool_approval",
                                        items=[approval_item],
                                        agent_id=None,
                                    )
                                )
                                tool_outcome = ApprovalOutcome(request_id=request_id)
                                async for sse in self.coordinator.await_confirmation(
                                    emitter=ctx.emitter,
                                    session_id=ctx.session_id,
                                    request_id=request_id,
                                    envelope=approval_envelope,
                                    outcome=tool_outcome,
                                    timeout_s=timeout_s,
                                    default_decision="rejected",
                                    allow_bool_result=True,
                                    expected_scope_signature=sig,
                                    user_id=str(ctx.user_id),
                                    workspace_root=ctx.workspace_root,
                                    risk_level=approval_item.get("risk_level"),
                                    timeout_log_message=(
                                        f"会话 [{ctx.session_id}] 工具 [{tc_id}] 审批超时 ({timeout_s}s)，自动判定拒绝"
                                    ),
                                ):
                                    yield sse

                                if tool_outcome.decision != "approved":
                                    is_error = True
                                    res_payload = {
                                        "error": f"用户未批准（{tool_outcome.decision}）: {perm_reason}"
                                    }
                                    self.coordinator.record_rejected_file_modification(
                                        session_id=ctx.session_id,
                                        tool_name=tc_name,
                                        tool_args=tc_args,
                                        patch_id=tc_id,
                                        workspace_root=ctx.workspace_root,
                                    )

                    if res_payload is None and not is_error:
                        tool_task = asyncio.create_task(
                            ctx.state_machine.execute_tool_call(
                                tool_name=tc_name,
                                tool_args=tc_args,
                                workspace_root=ctx.workspace_root,
                                user_id=str(ctx.user_id),
                                session_id=str(ctx.session_id),
                                tool_meta=tool_meta,
                                skill_engine=ctx.service.skill_engine,
                                mcp_client_manager=ctx.service.mcp_client_manager,
                                controller=ctx.controller,
                                step=step,
                                emitter=ctx.bg_emitter,
                                tool_call_id=tc_id,
                                turn_id=ctx.emitter.turn_id,
                                model=ctx.effective_model,
                                api_key=ctx.effective_api_key,
                                base_url=ctx.effective_base_url,
                                provider=ctx.effective_provider,
                                parent_messages=ctx.messages,
                                permission_mode=ctx.permission_mode,
                            )
                        )
                        try:
                            while not tool_task.done():
                                q_task = asyncio.create_task(ctx.bg_sse_queue.get())
                                done_set, _ = await asyncio.wait(
                                    {tool_task, q_task},
                                    return_when=asyncio.FIRST_COMPLETED,
                                )
                                if q_task in done_set:
                                    yield q_task.result()
                                    for bg_frame in ctx.drain_bg_sse():
                                        yield bg_frame
                                else:
                                    q_task.cancel()
                                    try:
                                        await q_task
                                    except asyncio.CancelledError:
                                        pass
                            for bg_frame in ctx.drain_bg_sse():
                                yield bg_frame
                            res_payload = await tool_task
                        finally:
                            if not tool_task.done():
                                tool_task.cancel()
                                try:
                                    await tool_task
                                except (asyncio.CancelledError, Exception):
                                    pass
                except Exception as exc:
                    is_error = True
                    res_payload = {"error": str(exc)}
                    logger.error("执行工具 [%s] 失败: %s", tc_name, exc)

            if isinstance(res_payload, dict) and res_payload.get("success") is False:
                is_error = True

            if not is_error and isinstance(res_payload, dict):
                _, _, ws_method_check = ToolAdapter.parse_namespaced_tool(tc_name)
                if ws_method_check == "todo_write" and res_payload.get("success"):
                    yield ctx.emitter.emit_sse(
                        SSEEventName.WORKBENCH_TODOS.value,
                        {
                            "session_id": str(ctx.session_id),
                            "todos": res_payload.get("todos", []),
                            "step": step,
                        },
                    )

            if res_payload:
                res_payload = WorkspaceToolExecutor.compact_output(
                    ctx.workspace_root, res_payload
                )

            sse_tool_result = res_payload
            if isinstance(res_payload, dict) and (
                "original_content" in res_payload or "modified_content" in res_payload
            ):
                orig_len = len(res_payload.get("original_content") or "")
                mod_len = len(res_payload.get("modified_content") or "")
                if orig_len > 16384 or mod_len > 16384:
                    sse_tool_result = {
                        k: v
                        for k, v in res_payload.items()
                        if k not in ("original_content", "modified_content")
                    }
                    sse_tool_result["_content_omitted_in_tool_result"] = True

            yield ctx.emitter.emit_sse(
                SSEEventName.TOOL_CALL_RESULT.value,
                {
                    "tool_call_id": tc_id,
                    "name": tc_name,
                    "result": sse_tool_result,
                    "diff": res_payload.get("diff")
                    if isinstance(res_payload, dict)
                    and len(res_payload.get("diff") or "") <= 16384
                    else None,
                    "additions": res_payload.get("additions")
                    if isinstance(res_payload, dict)
                    else None,
                    "deletions": res_payload.get("deletions")
                    if isinstance(res_payload, dict)
                    else None,
                    "is_error": is_error,
                    "step": step,
                },
            )

            if not is_error and isinstance(res_payload, dict):
                async for wb_sse in self._emit_workbench_side_effects(
                    ctx, tc_name, tc_args, tool_meta, res_payload
                ):
                    yield wb_sse

            tool_content_str = json.dumps(res_payload, ensure_ascii=False)
            tool_content_str = ctx.service.context_manager.gate_tool_output(
                tool_content_str
            )
            tool_msg_record = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.TOOL,
                    content=tool_content_str,
                    tool_call_id=tc_id,
                    status=MessageStatus.SUCCESS if not is_error else MessageStatus.FAILED,
                ),
            )
            ctx.last_message_id = tool_msg_record["id"]

            tool_mem_item: dict[str, Any] = {
                "role": "tool",
                "tool_call_id": tc_id,
                "content": tool_content_str,
            }
            if is_error:
                tool_mem_item["is_error"] = True
            ctx.messages.append(tool_mem_item)
            step_tool_audit.append(
                {
                    "name": tc_name,
                    "args": tc_args,
                    "is_error": is_error,
                    "output": res_payload,
                }
            )

    async def _handle_post_tool_steering_and_doom_loop(
        self,
        ctx: TurnExecutionContext,
        step_text: str,
        step_tool_audit: list[dict[str, Any]],
        should_break_flag: list[bool],
    ) -> AsyncGenerator[str, None]:
        """步尾抢占恢复、实时插话注入、DoomLoop 软纠偏与硬停止优雅总结。"""
        step = ctx.step
        was_preempted = (
            ctx.controller.preempt_event.is_set()
            and not ctx.controller.abort_event.is_set()
        )
        recovery_anchor: Optional[str] = None
        if was_preempted:
            if ctx.state_machine.state != AgentLifecycleState.INTERRUPTED:
                ctx.state_machine.transition_to(
                    AgentLifecycleState.INTERRUPTED,
                    reason="preempted_during_tool_step",
                    step=step,
                )
            recovery_anchor = ctx.controller.build_recovery_anchor(
                step=step,
                step_text=step_text,
                partial_stdout=ctx.controller.partial_stdout,
            )

        steered_texts = ctx.controller.drain_steering_messages()
        if was_preempted:
            combined_steer_for_evt = "\n\n".join(steered_texts)
            yield ctx.emitter.emit_sse(
                SSEEventName.PREEMPTED.value,
                {
                    "session_id": str(ctx.session_id),
                    "step": step,
                    "partial_text": step_text,
                    "partial_stdout": ctx.controller.partial_stdout,
                    "steered_content": combined_steer_for_evt,
                    "recovery_anchor": recovery_anchor,
                },
            )

        if steered_texts:
            combined_steer = "\n\n".join(steered_texts)
            logger.info(
                "会话 [%s] 在 Step %d 检测到实时插话 (preempted=%s): %s",
                ctx.session_id,
                step,
                was_preempted,
                combined_steer,
            )
            steer_msg = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.USER,
                    content=combined_steer,
                    status=MessageStatus.SUCCESS,
                ),
            )
            ctx.last_message_id = steer_msg["id"]
            merged_user_content = (
                f"{recovery_anchor}\n{combined_steer}"
                if recovery_anchor
                else combined_steer
            )
            ctx.messages.append({"role": "user", "content": merged_user_content})
            yield ctx.emitter.emit_sse(
                SSEEventName.MID_TASK_STEERED.value,
                {
                    "session_id": str(ctx.session_id),
                    "content": combined_steer,
                    "recovery_anchor": recovery_anchor,
                    "step": step,
                },
            )
        elif recovery_anchor:
            ctx.messages.append({"role": "user", "content": recovery_anchor})

        if was_preempted:
            ctx.controller.clear_preempt()
            ctx.state_machine.transition_to(
                AgentLifecycleState.COMPILING_CONTEXT,
                reason="resume_after_tool_preempt",
                step=step,
            )

        # 语义级防死循环检测（DoomLoopDetector）与步数预算护栏
        loop_check = ctx.loop_detector.record_step(step_tool_audit)
        should_wrap_up = False
        wrap_reason = ""
        wrap_detail = ""

        if (
            loop_check.triggered
            and loop_check.severity == "soft_nudge"
            and step < ctx.max_steps
        ):
            logger.info(
                "会话 [%s] Step %d 触发防循环软纠偏 (%s): %s",
                ctx.session_id,
                step,
                loop_check.reason,
                loop_check.detail,
            )
            ctx.messages.append(
                {
                    "role": "user",
                    "content": ctx.loop_detector.build_soft_nudge_message(loop_check),
                }
            )
            yield ctx.emitter.emit_sse(
                SSEEventName.SYSTEM_NOTICE.value,
                {
                    "session_id": str(ctx.session_id),
                    "level": "info",
                    "reason": loop_check.reason,
                    "message": "检测到重复操作，已引导助手切换思路继续执行",
                    "detail": loop_check.detail,
                    "steps_taken": step,
                    "can_continue": False,
                },
            )
        elif loop_check.triggered and loop_check.severity == "hard_stop":
            should_wrap_up = True
            wrap_reason = "doom_loop_stopped"
            wrap_detail = loop_check.detail
        elif step >= ctx.max_steps:
            should_wrap_up = True
            wrap_reason = "step_budget_reached"
            wrap_detail = f"当前任务已连续执行 {step} 步，为保护额度已自动阶段性收尾"

        if should_wrap_up:
            logger.warning(
                "会话 [%s] Step %d 触发智能护栏收尾 (%s): %s",
                ctx.session_id,
                step,
                wrap_reason,
                wrap_detail,
            )
            wrap_messages = list(ctx.messages)
            wrap_messages.append(
                {
                    "role": "user",
                    "content": (
                        f"[系统收尾指令] 原因：{wrap_detail}。"
                        "请立即停止调用工具，直接基于目前已收集到的全部信息，给用户输出清晰、完整的阶段性结论与下一步建议。"
                    ),
                }
            )
            wrap_text = ""
            try:
                wrap_stream = ctx.service.llm_adapter.stream_chat(
                    messages=wrap_messages,
                    tools=None,
                    model=ctx.effective_model,
                    temperature=0.3,
                    max_tokens=ctx.req.max_tokens or 4096,
                    api_key=ctx.effective_api_key,
                    base_url=ctx.effective_base_url,
                    provider=ctx.effective_provider,
                )
                async for wc in ctx.service._iter_preemptible_stream(
                    wrap_stream, ctx.controller
                ):
                    if wc.type == "text" and wc.text:
                        wrap_text += wc.text
                        yield ctx.emitter.emit_sse(
                            SSEEventName.TEXT_DELTA.value,
                            {"delta": wc.text, "step": step},
                        )
                    elif wc.type == "finish":
                        ctx.total_input_tokens += wc.input_tokens
                        ctx.total_output_tokens += wc.output_tokens
            except Exception as wrap_err:
                logger.warning(
                    "会话 [%s] 智能护栏收尾总结失败: %s", ctx.session_id, wrap_err
                )

            if wrap_text.strip():
                wrap_msg = await ctx.service.message_repo.create(
                    user_id=ctx.user_id,
                    msg_in=MessageCreate(
                        session_id=ctx.session_id,
                        parent_id=ctx.last_message_id,
                        role=MessageRole.ASSISTANT,
                        content=wrap_text.strip(),
                        status=MessageStatus.SUCCESS,
                    ),
                )
                ctx.last_message_id = wrap_msg["id"]

            yield ctx.emitter.emit_sse(
                SSEEventName.SYSTEM_NOTICE.value,
                {
                    "session_id": str(ctx.session_id),
                    "level": "warning",
                    "reason": wrap_reason,
                    "message": (
                        "检测到重复尝试，已为您汇总当前发现并暂停执行"
                        if wrap_reason == "doom_loop_stopped"
                        else f"已完成阶段性 {step} 步探索并汇总当前进展"
                    ),
                    "detail": wrap_detail,
                    "steps_taken": step,
                    "max_steps": ctx.max_steps,
                    "can_continue": True,
                },
            )
            should_break_flag[0] = True

    async def run_react_loop(
        self, ctx: TurnExecutionContext
    ) -> AsyncGenerator[str, None]:
        """执行完整 ReAct 多步推理与工具循环。"""
        self.inject_swarm_protocol_if_needed(ctx)
        ctx.step = 1
        while ctx.step <= ctx.max_steps:
            step = ctx.step
            logger.info(
                "会话 [%s] 进入 ReAct Step %d (mode=%s, state=%s)",
                ctx.session_id,
                step,
                ctx.state_machine.mode.value,
                ctx.state_machine.state.value,
            )

            if ctx.state_machine.mode == AgentRunMode.PLAN:
                if ctx.state_machine.state != AgentLifecycleState.PLANNING:
                    ctx.state_machine.transition_to(
                        AgentLifecycleState.PLANNING,
                        reason=f"step_{step}_planning",
                        step=step,
                    )
            else:
                if ctx.state_machine.state != AgentLifecycleState.STREAMING_LLM:
                    ctx.state_machine.transition_to(
                        AgentLifecycleState.STREAMING_LLM,
                        reason=f"step_{step}_stream_llm",
                        step=step,
                    )

            step_text = ""
            step_reasoning = ""
            step_tool_calls: list[dict[str, Any]] = []
            effective_tools = ctx.available_tools if ctx.available_tools else None

            if isinstance(ctx.service.context_manager, ContextManager):
                ctx.messages, step_compacted = (
                    ctx.service.context_manager.enforce_step_token_budget(
                        messages=ctx.messages,
                        tools=effective_tools,
                        model=ctx.effective_model,
                        context_window=ctx.effective_context_window,
                    )
                )
                if step_compacted > 0:
                    logger.info(
                        "会话 [%s] Step %d 触发步级 Token 预算压缩，折叠/裁剪 %d 条历史工具记录",
                        ctx.session_id,
                        step,
                        step_compacted,
                    )

            stream = ctx.service.llm_adapter.stream_chat(
                messages=ctx.messages,
                tools=effective_tools,
                model=ctx.effective_model,
                temperature=ctx.req.temperature or 0.7,
                max_tokens=ctx.req.max_tokens,
                api_key=ctx.effective_api_key,
                base_url=ctx.effective_base_url,
                provider=ctx.effective_provider,
            )

            finish_reason = "stop"
            received_finish = False
            async for chunk in ctx.service._iter_preemptible_stream(
                stream, ctx.controller
            ):
                if chunk.type == "text":
                    step_text += chunk.text or ""
                    ctx.controller.append_partial_text(chunk.text or "")
                    yield ctx.emitter.emit_sse(
                        SSEEventName.TEXT_DELTA.value,
                        {"delta": chunk.text, "step": step},
                    )
                elif chunk.type == "reasoning":
                    step_reasoning += chunk.text or ""
                    yield ctx.emitter.emit_sse(
                        SSEEventName.REASONING_DELTA.value,
                        {"delta": chunk.text, "step": step},
                    )
                elif chunk.type == "tool_start":
                    yield ctx.emitter.emit_sse(
                        SSEEventName.TOOL_CALL_START.value,
                        {
                            "tool_call_id": chunk.tool_call_id,
                            "name": chunk.tool_name,
                            "step": step,
                        },
                    )
                elif chunk.type == "tool_delta":
                    yield ctx.emitter.emit_sse(
                        SSEEventName.TOOL_CALL_DELTA.value,
                        {
                            "tool_call_id": chunk.tool_call_id,
                            "delta": chunk.text,
                            "step": step,
                        },
                    )
                elif chunk.type == "tool_finish":
                    step_tool_calls.append(
                        {
                            "id": chunk.tool_call_id,
                            "name": chunk.tool_name,
                            "arguments": chunk.arguments or {},
                        }
                    )
                elif chunk.type == "finish":
                    received_finish = True
                    finish_reason = chunk.finish_reason or "stop"
                    ctx.total_input_tokens += chunk.input_tokens
                    ctx.total_output_tokens += chunk.output_tokens

                for bg_frame in ctx.drain_bg_sse():
                    yield bg_frame

            for bg_frame in ctx.drain_bg_sse():
                yield bg_frame

            # 1) LLM 流式阶段被微秒级抢占中断
            if (
                ctx.controller.preempt_event.is_set()
                and not ctx.controller.abort_event.is_set()
                and not step_tool_calls
                and not received_finish
            ):
                async for sse in self._handle_llm_preempt(
                    ctx, step_text, step_reasoning
                ):
                    yield sse
                ctx.step += 1
                continue

            # 2) 情况 A：模型无工具调用，直接输出最终回复
            if not step_tool_calls:
                continue_flag = [False]
                async for sse in self._handle_no_tool_turn(
                    ctx, step_text, step_reasoning, finish_reason, continue_flag
                ):
                    yield sse
                if continue_flag[0]:
                    continue
                break

            # 3) 情况 B：模型触发了工具调用
            tool_items = [
                ToolCallItem(id=t["id"], name=t["name"], args=t["arguments"])
                for t in step_tool_calls
            ]
            assistant_tool_msg = await ctx.service.message_repo.create(
                user_id=ctx.user_id,
                msg_in=MessageCreate(
                    session_id=ctx.session_id,
                    parent_id=ctx.last_message_id,
                    role=MessageRole.ASSISTANT,
                    content=step_text if step_text else None,
                    raw_tool_calls=tool_items,
                    status=MessageStatus.SUCCESS,
                ),
            )
            ctx.last_message_id = assistant_tool_msg["id"]

            ctx.messages.append(
                {
                    "role": "assistant",
                    "content": step_text if step_text else None,
                    "tool_calls": [
                        {
                            "id": t["id"],
                            "type": "function",
                            "function": {
                                "name": t["name"],
                                "arguments": json.dumps(t["arguments"]),
                            },
                        }
                        for t in step_tool_calls
                    ],
                }
            )

            normal_tool_calls: list[dict[str, Any]] = list(step_tool_calls)
            step_tool_audit: list[dict[str, Any]] = []

            pre_batch_decisions: dict[str, tuple[str, Optional[str]]] = {}
            async for sse in self.coordinator.try_batch_approve_tools(
                emitter=ctx.emitter,
                session_id=ctx.session_id,
                user_id=ctx.user_id,
                step=step,
                workspace_root=ctx.workspace_root,
                permission_mode=ctx.permission_mode,
                state_machine=ctx.state_machine,
                controller=ctx.controller,
                normal_tool_calls=normal_tool_calls,
                pre_batch_decisions=pre_batch_decisions,
            ):
                yield sse

            async for sse in self._execute_normal_tools(
                ctx, step_text, normal_tool_calls, pre_batch_decisions, step_tool_audit
            ):
                yield sse

            if ctx.state_machine.can_transition_to(AgentLifecycleState.EVALUATING):
                ctx.state_machine.transition_to(
                    AgentLifecycleState.EVALUATING,
                    reason=f"step_{step}_tools_finished",
                    step=step,
                )

            yield ctx.emitter.emit_sse(
                SSEEventName.STEP_FINISH.value,
                {"step": step, "finish_reason": "tool_calls"},
            )

            should_break_flag = [False]
            async for sse in self._handle_post_tool_steering_and_doom_loop(
                ctx, step_text, step_tool_audit, should_break_flag
            ):
                yield sse
            if should_break_flag[0]:
                break

            ctx.step += 1


turn_executor = TurnExecutor()
