import asyncio
import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Literal, Optional

from core.workspace_guard import is_forbidden_workspace_path
from services.permission_manager import (
    PermissionDecision,
    PermissionManager,
    build_scope_signature,
    permission_manager,
)
from services.tool_adapter import ToolAdapter
from services.workspace_tool_executor import WorkspaceToolExecutor

logger = logging.getLogger("genesis.tool_pipeline")

_PATH_ARGUMENT_TOOLS = {
    "workspace__read_file",
    "workspace__write_file",
    "workspace__edit_file",
    "workspace__delete_file",
    "workspace__list_dir",
    "workspace__grep_search",
    "workspace__find_by_name",
    "read_file",
    "write_file",
    "edit_file",
    "delete_file",
}

_MUTATING_WORKSPACE_METHODS = {
    "write_file",
    "edit_file",
    "delete_file",
    "execute_command",
    "exec_command",
    "write_stdin",
    "stop_process",
}


@dataclass
class ToolExecutionContext:
    """统一工具执行安全上下文（覆盖主 Agent 与全部子代理）"""

    user_id: Optional[str]
    session_id: str
    workspace_root: str
    permission_mode: Optional[str] = None
    is_plan_mode: bool = False
    is_subagent: bool = False
    subagent_id: Optional[str] = None
    subagent_mode: Optional[str] = None
    allowed_tool_names: Optional[set[str]] = None
    lock_manager: Optional[Any] = None
    permission_mgr: PermissionManager = field(default_factory=lambda: permission_manager)
    tool_call_id: Optional[str] = None
    approval_callback: Optional[
        Callable[
            [str, dict[str, Any], Optional[str], Optional[str], Optional[str]],
            Awaitable[tuple[bool, Optional[str]]],
        ]
    ] = None


class ToolExecutionPipeline:
    """不可绕过的 Agent 统一安全执行网关。

    执行顺序严格固定：
    1. Tenant/Session Ownership & Subagent Scope Check (user_id, session_id, write_scope)
    2. PlanMode Hard Gate (拦截所有 mutating 工具及可写/命令子代理 spawn)
    3. PermissionManager.evaluate() (硬拒绝黑名单 + 高危操作管控，子代理严禁绕过)
    4. Path & Symlink Containment Guard (resolve + is_relative_to + 敏感目录树禁止)
    5. Scoped Subprocess Environment (由底层执行器结合 env_sanitizer 执行)
    6. Output Compactor & Truncation Gate (统一防爆上下文与 SSE)
    """

    PLAN_MODE_REJECT_MESSAGE = (
        "安全拦截：当前处于 Plan Mode（只读规划阶段），"
        "严禁执行写文件、删除、终端命令、交互输入或派发可写/命令型子代理。"
    )

    @staticmethod
    def normalize_tool_name(tool_name: str) -> str:
        raw = str(tool_name or "").strip()
        if "__" in raw:
            return raw
        return f"workspace__{raw}"

    @classmethod
    def is_tool_mutating(
        cls, tool_name: str, tool_args: Optional[dict[str, Any]] = None
    ) -> bool:
        """权威判定工具是否具有副作用/修改属性（含可写/命令型子代理派发）"""
        args = tool_args or {}
        if tool_name == "agent__ask_user":
            return False

        kind, _, method = ToolAdapter.parse_namespaced_tool(tool_name)
        if kind == "agent" and method == "ask_user":
            return False

        if kind == "workspace" or "__" not in tool_name:
            if method == "spawn_agent":
                mode = str(args.get("mode") or "explore").strip().lower()
                return mode in ("code_worker", "verify") or mode != "explore"
            if method in (
                "read_file",
                "list_dir",
                "grep_search",
                "find_by_name",
                "wait_agent",
            ):
                return False
            if method in _MUTATING_WORKSPACE_METHODS:
                return True
            return True

        # MCP / Skill 默认视为可能具有外部副作用
        return True

    def preflight_check_detailed(
        self,
        tool_name: str,
        tool_args: Optional[dict[str, Any]],
        ctx: ToolExecutionContext,
    ) -> tuple[Literal["allow", "deny", "ask"], Optional[str], Optional[str]]:
        """执行 1-4 阶段安全前置门禁，返回 (decision, reason, scope_signature)。

        严格先判定所有不可绕过的硬拦截（白名单、跨会话、PlanMode、黑名单 DENY、write_scope、路径/Symlink 越界），
        仅在硬安全边界全部通过且 PermissionManager 返回 ASK 时才返回 "ask" 交由子代理冒泡审批挂起。
        """
        args = tool_args if isinstance(tool_args, dict) else {}
        normalized_name = self.normalize_tool_name(tool_name)
        _, _, method = ToolAdapter.parse_namespaced_tool(normalized_name)

        # 1a. 子代理允许工具集白名单
        if ctx.is_subagent and ctx.allowed_tool_names is not None:
            if normalized_name not in ctx.allowed_tool_names:
                return (
                    "deny",
                    f"权限拒绝：Subagent [{ctx.subagent_mode}] 无权调用工具 '{tool_name}'",
                    None,
                )

        # 1b. write_stdin 跨会话边界硬拦截
        if method == "write_stdin":
            req_sid = str(args.get("session_id") or "").strip()
            expected_sid = str(ctx.session_id or "").strip()
            if req_sid and expected_sid:
                allowed_sids = {
                    expected_sid,
                    expected_sid[4:] if expected_sid.startswith("pty_") else f"pty_{expected_sid}",
                }
                if req_sid not in allowed_sids:
                    return (
                        "deny",
                        f"安全拦截：禁止跨会话向其他终端 '{req_sid}' 写入输入流",
                        None,
                    )

        # 2. PlanMode Hard Gate
        if ctx.is_plan_mode and self.is_tool_mutating(normalized_name, args):
            return "deny", self.PLAN_MODE_REJECT_MESSAGE, None

        # 3. PermissionManager 硬拒绝判定（ASK 延迟至全部硬安全边界通过后处理）
        perm_dec, perm_reason = ctx.permission_mgr.evaluate(
            normalized_name,
            args,
            workspace_root=ctx.workspace_root,
            permission_mode=ctx.permission_mode,
        )
        if perm_dec == PermissionDecision.DENY:
            return "deny", perm_reason or "安全策略物理拦截：命中危险操作黑名单", None

        # 4a. 子代理写作用域硬拦截（先消解 .. 防穿越）
        if (
            ctx.is_subagent
            and ctx.lock_manager is not None
            and ctx.subagent_id
            and method in ("write_file", "edit_file", "delete_file")
        ):
            target_path = str(args.get("path") or "")
            allowed_scope, scope_reason = ctx.lock_manager.is_write_allowed(
                ctx.subagent_id, target_path
            )
            if not allowed_scope:
                return "deny", scope_reason, None

        # 4b. 工作区根与路径/Symlink 越界拦截
        if ctx.workspace_root and not ctx.workspace_root.startswith("bridge://"):
            if is_forbidden_workspace_path(ctx.workspace_root):
                return (
                    "deny",
                    f"安全策略拦截：禁止在受限系统或敏感目录内执行工具 ({ctx.workspace_root})",
                    None,
                )
            if normalized_name in _PATH_ARGUMENT_TOOLS or method in (
                "read_file",
                "write_file",
                "edit_file",
                "delete_file",
                "list_dir",
                "grep_search",
                "find_by_name",
            ):
                raw_path = str(args.get("path") or ("." if method in ("list_dir", "grep_search", "find_by_name") else "")).strip()
                if raw_path:
                    try:
                        resolved_target = WorkspaceToolExecutor.resolve_safe_path(
                            ctx.workspace_root, raw_path
                        )
                        if is_forbidden_workspace_path(str(resolved_target)):
                            return (
                                "deny",
                                f"安全策略拦截：目标路径命中敏感系统目录 '{raw_path}'",
                                None,
                            )
                    except PermissionError as exc:
                        return "deny", str(exc), None

        # 5. 子代理 ASK：支持异步冒泡审批（若已授予会话/工作区白名单则直接放行）
        if ctx.is_subagent and perm_dec == PermissionDecision.ASK:
            scope_sig = build_scope_signature(
                normalized_name, args, workspace_root=ctx.workspace_root
            )
            if scope_sig and ctx.permission_mgr.is_allowed(
                str(ctx.user_id or ""),
                str(ctx.session_id),
                ctx.workspace_root,
                scope_sig,
            ):
                return "allow", None, scope_sig
            return "ask", perm_reason or normalized_name, scope_sig

        return "allow", None, None

    def preflight_check(
        self,
        tool_name: str,
        tool_args: Optional[dict[str, Any]],
        ctx: ToolExecutionContext,
    ) -> tuple[bool, Optional[str]]:
        """执行 1-4 阶段安全前置门禁（同步接口，返回 (allowed, deny_reason)）"""
        decision, reason, _ = self.preflight_check_detailed(tool_name, tool_args, ctx)
        if decision == "allow":
            return True, None
        if decision == "ask":
            if ctx.approval_callback is not None:
                return True, None
            return (
                False,
                f"子代理安全策略拦截（无法跳过人工审批）：{reason or tool_name}",
            )
        return False, reason

    async def execute_workspace_tool(
        self,
        tool_name: str,
        tool_args: Optional[dict[str, Any]],
        ctx: ToolExecutionContext,
        *,
        on_modified_file: Optional[Callable[[str], None]] = None,
    ) -> tuple[dict[str, Any], bool]:
        """统一执行工作区工具（覆盖 Bridge RPC 与本地 WorkspaceToolExecutor），返回 (payload, is_error)"""
        args = tool_args if isinstance(tool_args, dict) else {}
        normalized_name = self.normalize_tool_name(tool_name)

        decision, reason, scope_sig = self.preflight_check_detailed(
            normalized_name, args, ctx
        )
        if decision == "deny":
            logger.warning(
                "[ToolPipeline] 拦截工具调用 tool=%s subagent=%s reason=%s",
                normalized_name,
                ctx.subagent_id,
                reason,
            )
            return {"success": False, "error": reason or "安全策略拒绝执行"}, True

        if decision == "ask":
            if ctx.approval_callback is None:
                deny_msg = f"子代理安全策略拦截（无法跳过人工审批）：{reason or normalized_name}"
                logger.warning(
                    "[ToolPipeline] 拦截子代理无审批回调的 ASK 调用 tool=%s subagent=%s",
                    normalized_name,
                    ctx.subagent_id,
                )
                return {"success": False, "error": deny_msg}, True

            approved, reject_reason = await ctx.approval_callback(
                normalized_name,
                args,
                reason,
                scope_sig,
                ctx.tool_call_id,
            )
            if not approved:
                logger.info(
                    "[ToolPipeline] 子代理冒泡审批被拒 tool=%s subagent=%s reason=%s",
                    normalized_name,
                    ctx.subagent_id,
                    reject_reason,
                )
                return {
                    "success": False,
                    "error": reject_reason or f"用户拒绝了子代理审批请求: {reason or normalized_name}",
                }, True

        _, _, method = ToolAdapter.parse_namespaced_tool(normalized_name)
        workspace_root = ctx.workspace_root

        try:
            if workspace_root.startswith("bridge://"):
                from services.bridge_manager import BridgeManager

                bridge = BridgeManager.get_instance()
                bridge_uid = workspace_root[len("bridge://") :].split("::", 1)[0]
                if ctx.user_id and str(bridge_uid) != str(ctx.user_id):
                    return {"success": False, "error": "安全拦截：禁止跨用户调用 Bridge 隧道"}, True

                if method == "read_file":
                    res_payload = await bridge.call_rpc(
                        bridge_uid, "fs.readFile", {"path": args.get("path", "")}, timeout=15
                    )
                elif method == "grep_search":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.grepSearch",
                        {
                            "query": args.get("query", ""),
                            "path": args.get("path", "."),
                            "case_sensitive": args.get("case_sensitive", False),
                            "is_regex": args.get("is_regex", False),
                        },
                        timeout=20,
                    )
                elif method == "find_by_name":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.findByName",
                        {
                            "pattern": args.get("pattern", "*"),
                            "path": args.get("path", "."),
                            "type": args.get("type", "any"),
                        },
                        timeout=15,
                    )
                elif method == "list_dir":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.listDir",
                        {
                            "path": args.get("path", "."),
                            "recursive": args.get("recursive", False),
                        },
                        timeout=15,
                    )
                elif method == "execute_command":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "shell.execute",
                        {
                            "command": args.get("command", ""),
                            "timeout": args.get("timeout", 30),
                        },
                        timeout=35,
                    )
                elif method == "write_file":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.writeFile",
                        {"path": args.get("path", ""), "content": args.get("content", "")},
                        timeout=15,
                    )
                elif method == "edit_file":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.editFile",
                        {
                            "path": args.get("path", ""),
                            "old_string": args.get("old_string", ""),
                            "new_string": args.get("new_string", ""),
                        },
                        timeout=15,
                    )
                elif method == "delete_file":
                    res_payload = await bridge.call_rpc(
                        bridge_uid,
                        "fs.deleteFile",
                        {"path": args.get("path", "")},
                        timeout=15,
                    )
                else:
                    return {"success": False, "error": f"不支持的 Bridge 工具方法: {method}"}, True
            elif method == "read_file":
                res_payload = await asyncio.wait_for(
                    asyncio.to_thread(
                        WorkspaceToolExecutor.read_file,
                        workspace_root=workspace_root,
                        path=args.get("path", ""),
                        offset=args.get("offset", 1),
                        limit=args.get("limit", 200),
                        with_line_numbers=args.get("with_line_numbers", False),
                    ),
                    timeout=15.0,
                )
            elif method == "grep_search":
                res_payload = await asyncio.wait_for(
                    asyncio.to_thread(
                        WorkspaceToolExecutor.grep_search,
                        workspace_root=workspace_root,
                        query=args.get("query", ""),
                        path=args.get("path", "."),
                        case_sensitive=args.get("case_sensitive", False),
                        is_regex=args.get("is_regex", False),
                    ),
                    timeout=20.0,
                )
            elif method == "find_by_name":
                res_payload = await asyncio.wait_for(
                    asyncio.to_thread(
                        WorkspaceToolExecutor.find_by_name,
                        workspace_root=workspace_root,
                        pattern=args.get("pattern", "*"),
                        path=args.get("path", "."),
                        type=args.get("type", "any"),
                    ),
                    timeout=15.0,
                )
            elif method == "list_dir":
                res_payload = await asyncio.wait_for(
                    asyncio.to_thread(
                        WorkspaceToolExecutor.list_dir,
                        workspace_root=workspace_root,
                        path=args.get("path", "."),
                        recursive=args.get("recursive", False),
                    ),
                    timeout=15.0,
                )
            elif method == "execute_command":
                res_payload = await WorkspaceToolExecutor.execute_command(
                    workspace_root=workspace_root,
                    command=args.get("command", ""),
                    timeout=args.get("timeout", 30),
                    is_background=False,
                    session_id=ctx.session_id,
                    owner_user_id=ctx.user_id,
                )
            elif method == "write_file":
                res_payload = await asyncio.to_thread(
                    WorkspaceToolExecutor.write_file,
                    workspace_root=workspace_root,
                    path=args.get("path", ""),
                    content=args.get("content", ""),
                    overwrite=args.get("overwrite", True),
                    session_id=ctx.session_id,
                )
            elif method == "edit_file":
                res_payload = await asyncio.to_thread(
                    WorkspaceToolExecutor.edit_file,
                    workspace_root=workspace_root,
                    path=args.get("path", ""),
                    old_string=args.get("old_string", ""),
                    new_string=args.get("new_string", ""),
                    session_id=ctx.session_id,
                )
            elif method == "delete_file":
                res_payload = await asyncio.to_thread(
                    WorkspaceToolExecutor.delete_file,
                    workspace_root=workspace_root,
                    path=args.get("path", ""),
                )
            else:
                return {"success": False, "error": f"不支持的工具方法: {method}"}, True

            if (
                method in ("write_file", "edit_file", "delete_file")
                and isinstance(res_payload, dict)
                and res_payload.get("success")
                and on_modified_file is not None
            ):
                on_modified_file(str(args.get("path") or ""))

            # 6. Output Compactor & Truncation Gate
            if isinstance(res_payload, dict) and not workspace_root.startswith("bridge://"):
                res_payload = WorkspaceToolExecutor.compact_output(
                    workspace_root, res_payload, max_chars=24000
                )

            is_error = isinstance(res_payload, dict) and res_payload.get("success") is False
            return res_payload if isinstance(res_payload, dict) else {"result": res_payload}, is_error

        except Exception as exc:
            return {"success": False, "error": str(exc)}, True

    @staticmethod
    def parse_tool_arguments(raw_args: Any) -> dict[str, Any]:
        """容错反序列化工具调用参数"""
        if isinstance(raw_args, dict):
            return raw_args
        if isinstance(raw_args, str):
            try:
                parsed = json.loads(raw_args)
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}
        return {}

    async def execute_subagent_tool_call(
        self,
        tool_call: dict[str, Any],
        ctx: ToolExecutionContext,
        *,
        forbidden_tools: Optional[set[str]] = None,
        gate_output: bool = True,
        on_modified_file: Optional[Callable[[str], None]] = None,
    ) -> tuple[str, dict[str, Any], dict[str, Any], bool, dict[str, Any]]:
        """MultiAgentMesh 子代理统一工具派发入口。

        返回 (normalized_name, parsed_args, res_payload, is_error, tool_message_dict)。
        """
        tc_id = str(tool_call.get("id") or "")
        tc_name = str(tool_call.get("name") or "")
        tc_args = self.parse_tool_arguments(tool_call.get("arguments"))
        normalized_name = self.normalize_tool_name(tc_name)

        effective_ctx = ToolExecutionContext(
            user_id=ctx.user_id,
            session_id=ctx.session_id,
            workspace_root=ctx.workspace_root,
            permission_mode=ctx.permission_mode,
            is_plan_mode=ctx.is_plan_mode,
            is_subagent=ctx.is_subagent,
            subagent_id=ctx.subagent_id,
            subagent_mode=ctx.subagent_mode,
            allowed_tool_names=ctx.allowed_tool_names,
            lock_manager=ctx.lock_manager,
            permission_mgr=ctx.permission_mgr,
            tool_call_id=tc_id or ctx.tool_call_id,
            approval_callback=ctx.approval_callback,
        )
        if forbidden_tools:
            if normalized_name in forbidden_tools or tc_name in forbidden_tools:
                res_payload: dict[str, Any] = {
                    "error": f"权限拒绝：Subagent [{ctx.subagent_mode}] 无权调用工具 '{tc_name}'（严禁写文件与递归嵌套派发）"
                }
                is_error = True
                tool_str = json.dumps(res_payload, ensure_ascii=False)
                if gate_output:
                    from services.context_manager import ContextManager

                    tool_str = ContextManager.gate_tool_output(tool_str)
                tool_msg: dict[str, Any] = {
                    "role": "tool",
                    "tool_call_id": tc_id,
                    "content": tool_str,
                    "is_error": True,
                }
                return normalized_name, tc_args, res_payload, is_error, tool_msg
            if effective_ctx.allowed_tool_names is not None:
                effective_ctx.allowed_tool_names = effective_ctx.allowed_tool_names - forbidden_tools

        res_payload, is_error = await self.execute_workspace_tool(
            normalized_name,
            tc_args,
            effective_ctx,
            on_modified_file=on_modified_file,
        )

        tool_content_str = json.dumps(res_payload, ensure_ascii=False)
        if gate_output:
            from services.context_manager import ContextManager

            tool_content_str = ContextManager.gate_tool_output(tool_content_str)

        tool_mem_item: dict[str, Any] = {
            "role": "tool",
            "tool_call_id": tc_id,
            "content": tool_content_str,
        }
        if is_error:
            tool_mem_item["is_error"] = True

        return normalized_name, tc_args, res_payload, is_error, tool_mem_item


tool_execution_pipeline = ToolExecutionPipeline()
