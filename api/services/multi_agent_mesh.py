import asyncio
import fnmatch
import json
import logging
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Optional, Union

from core.exceptions import AppException, ErrorCode
from models.schemas.chat import SSEEventName
from models.schemas.stream_envelope import (
    EnvelopeEmitter,
    StreamChannel,
    StreamEnvelope,
)
from services.agent_state_machine import PreemptiveController, tool_registry
from services.llm_adapter import LLMAdapter, StreamChunk, llm_adapter
from services.tool_adapter import ToolAdapter
from services.workspace_tool_executor import WorkspaceToolExecutor

logger = logging.getLogger("genesis.multi_agent_mesh")


# ============================================================================
# 1. 作用域路径与通配符匹配引擎
# ============================================================================


import posixpath


def normalize_rel_path(path: str) -> str:
    """标准化相对路径：先消解 '.' 与 '..' 并阻断工作区外越界路径"""
    raw = str(path or "").strip().replace("\\", "/")
    if not raw:
        return ""
    if "\x00" in raw:
        raise ValueError(f"非法的路径（包含空字节）: {path}")
    # 拒绝绝对路径或 Windows 盘符绝对路径
    if raw.startswith("/") or (len(raw) >= 2 and raw[1] == ":"):
        raise ValueError(f"越权错误: 禁止使用绝对路径 '{path}' 绕过相对作用域")
    normalized = posixpath.normpath(raw)
    if normalized == ".":
        return ""
    if normalized == ".." or normalized.startswith("../"):
        raise ValueError(f"越权错误: 目标路径 '{path}' 包含非法目录穿越 '..'")
    return normalized


def glob_to_regex(pattern: str) -> re.Pattern:
    """将 glob 通配符转换为精确正则表达式 (支持 ** 跨层级匹配)"""
    pat = normalize_rel_path(pattern)
    if pat in ("*", "**", "**/*"):
        return re.compile(r"^.*$")

    if pat.endswith("/**"):
        prefix = pat[:-3]
        prefix_re = glob_to_regex(prefix).pattern[1:-1]
        return re.compile(rf"^{prefix_re}(?:/.*)?$")

    i, n = 0, len(pat)
    res = []
    while i < n:
        c = pat[i]
        if c == "*":
            if i + 1 < n and pat[i + 1] == "*":
                i += 2
                if i < n and pat[i] == "/":
                    i += 1
                    res.append("(?:.*/)?")
                else:
                    res.append(".*")
            else:
                i += 1
                res.append("[^/]*")
        elif c == "?":
            i += 1
            res.append("[^/]")
        elif c in r"\.+^${}()|[]":
            res.append(re.escape(c))
            i += 1
        else:
            res.append(c)
            i += 1
    return re.compile(f"^{''.join(res)}$")


def patterns_overlap(pattern1: str, pattern2: str) -> bool:
    """静态判定两个路径或 glob 模式是否存在交集 (Overlap Detection)"""
    pat1 = normalize_rel_path(pattern1)
    pat2 = normalize_rel_path(pattern2)

    if pat1 == pat2:
        return True
    if pat1 in ("*", "**", "**/*") or pat2 in ("*", "**", "**/*"):
        return True

    has1 = any(c in pat1 for c in "*?[")
    has2 = any(c in pat2 for c in "*?[")

    if not has1 and not has2:
        return pat1 == pat2
    if not has1:
        return bool(glob_to_regex(pat2).match(pat1))
    if not has2:
        return bool(glob_to_regex(pat1).match(pat2))

    segs1, segs2 = pat1.split("/"), pat2.split("/")

    def _match(i: int, j: int) -> bool:
        if i >= len(segs1) and j >= len(segs2):
            return True
        if i < len(segs1) and segs1[i] == "**":
            if _match(i + 1, j):
                return True
            if j < len(segs2) and _match(i, j + 1):
                return True
            return False
        if j < len(segs2) and segs2[j] == "**":
            if _match(i, j + 1):
                return True
            if i < len(segs1) and _match(i + 1, j):
                return True
            return False
        if i < len(segs1) and j < len(segs2):
            s1, s2 = segs1[i], segs2[j]
            if s1 == s2 or s1 == "*" or s2 == "*":
                return _match(i + 1, j + 1)
            if fnmatch.fnmatch(s1, s2) or fnmatch.fnmatch(s2, s1):
                return _match(i + 1, j + 1)
            return False
        return False

    return _match(0, 0)


# ============================================================================
# 2. 异常定义
# ============================================================================


class LockConflictError(RuntimeError):
    """并发写作用域锁冲突异常"""

    def __init__(
        self,
        agent_id: str,
        conflicting_agent_id: str,
        conflict_scope: str,
        message: str = "",
    ):
        self.agent_id = agent_id
        self.conflicting_agent_id = conflicting_agent_id
        self.conflict_scope = conflict_scope
        msg = (
            message
            or f"锁冲突: 作用域 '{conflict_scope}' 已被代理 [{conflicting_agent_id}] 独占占用"
        )
        super().__init__(msg)


class ScopeViolationError(PermissionError):
    """写作用域越权异常"""

    def __init__(
        self,
        agent_id: str,
        path: str,
        write_scope: list[str],
        message: str = "",
    ):
        self.agent_id = agent_id
        self.path = path
        self.write_scope = list(write_scope)
        msg = (
            message
            or f"越权错误: 目标路径 '{path}' 超出子代理 [{agent_id}] 已声明的写作用域 {write_scope}"
        )
        super().__init__(msg)


# ============================================================================
# 3. 并发写作用域锁管理器 (WorkspaceLockManager)
# ============================================================================


class WorkspaceLockManager:
    """工作区并发写作用域读写锁管理器 (Async RWLock)

    1. 读写分离：
       - explore / verify 申请共享读锁 (Shared Read Lock)，允许多个只读代理同时读取任意文件
       - code_worker 启动时对其声明的 write_scope 申请排他写锁 (Exclusive Scope Lock)
    2. 作用域硬拦截：
       - code_worker 调用写/删/改工具时二次校验目标路径是否落在自身 write_scope 内
       - 超出自身 write_scope 立即拒绝写入并抛出越权错误
    3. 冲突检测与排队：
       - 两个 code_worker 的 write_scope 存在交集时支持带超时的异步排队等待
       - 超时或立即模式返回冲突详情（含占用锁的 agent_id）
    4. 锁释放与唤醒：
       - 代理结束、失败或 close_agent 时释放所有锁并唤醒等待协程
    """

    def __init__(self) -> None:
        # agent_id -> list of glob patterns for exclusive write
        self._write_locks: dict[str, list[str]] = {}
        # agent_id -> normalized workspace_root (empty string = global/legacy)
        self._write_workspaces: dict[str, str] = {}
        # agent_id -> list of glob patterns for shared read
        self._read_locks: dict[str, list[str]] = {}
        # agent_id -> waiting topology metadata
        self._write_waiters: dict[str, dict[str, Any]] = {}
        self._lock = asyncio.Lock()
        self._condition = asyncio.Condition(self._lock)

    def register_waiter(
        self,
        agent_id: str,
        write_scope: list[str],
        waiting_on_agent_id: str,
        conflict_scope: str,
        workspace_root: Optional[str] = None,
    ) -> None:
        """记录写锁等待者拓扑关系，供态势舱实时展示等待矩阵"""
        self._write_waiters[agent_id] = {
            "agent_id": agent_id,
            "write_scope": list(write_scope),
            "waiting_on_agent_id": waiting_on_agent_id,
            "conflict_scope": conflict_scope,
            "workspace_root": self._normalize_workspace_key(workspace_root),
            "since": time.time(),
        }

    def unregister_waiter(self, agent_id: str) -> None:
        self._write_waiters.pop(agent_id, None)

    @staticmethod
    def _normalize_workspace_key(workspace_root: Optional[str]) -> str:
        if not workspace_root:
            return ""
        raw = str(workspace_root).strip()
        if not raw:
            return ""
        if raw.startswith("bridge://"):
            return raw.rstrip("/")
        try:
            return os.path.realpath(os.path.abspath(raw))
        except Exception:
            return os.path.normpath(raw)

    def matches_scope(self, pattern: str, path: str) -> bool:
        """检查指定相对路径是否命中 glob 模式"""
        clean_path = normalize_rel_path(path)
        regex = glob_to_regex(pattern)
        return bool(regex.match(clean_path))

    def matches_any(self, patterns: list[str], path: str) -> bool:
        """检查路径是否命中任意模式"""
        clean_path = normalize_rel_path(path)
        for pat in patterns:
            if self.matches_scope(pat, clean_path):
                return True
        return False

    def scopes_overlap(self, p1: str, p2: str) -> bool:
        return patterns_overlap(p1, p2)

    def find_write_conflict(
        self,
        write_scope: list[str],
        requesting_agent_id: str,
        workspace_root: Optional[str] = None,
    ) -> Optional[tuple[str, str]]:
        """检查同工作区是否有其他 agent 持有重叠的写作用域。若有返回 (conflicting_agent_id, conflict_pattern)"""
        req_ws = self._normalize_workspace_key(workspace_root)
        for holder_id, holder_scopes in self._write_locks.items():
            if holder_id == requesting_agent_id:
                continue
            holder_ws = self._write_workspaces.get(holder_id, "")
            # 当双方均显式指定了不同 workspace_root 时互不干扰，避免跨项目误锁
            if req_ws and holder_ws and req_ws != holder_ws:
                continue
            for s1 in write_scope:
                for s2 in holder_scopes:
                    if self.scopes_overlap(s1, s2):
                        return (holder_id, s1)
        return None

    async def acquire_read(
        self,
        agent_id: str,
        paths: Optional[list[str]] = None,
        workspace_root: Optional[str] = None,
    ) -> bool:
        """申请共享读锁 (Shared Read Lock)"""
        clean_paths = [normalize_rel_path(p) for p in (paths or ["*"])]
        async with self._condition:
            self._read_locks[agent_id] = clean_paths
            return True

    async def acquire_write(
        self,
        agent_id: str,
        write_scope: list[str],
        timeout: Optional[float] = None,
        workspace_root: Optional[str] = None,
        on_wait_change: Optional[Callable[[str, str], None]] = None,
        initial_waiting_on: Optional[tuple[str, str]] = None,
    ) -> bool:
        """申请排他写作用域锁 (Exclusive Scope Lock)，支持带超时的异步排队与拓扑追踪"""
        if not write_scope:
            raise ValueError(f"代理 [{agent_id}] 必须指定非空的 write_scope")

        clean_scopes = [normalize_rel_path(p) for p in write_scope if str(p).strip()]
        if not clean_scopes:
            raise ValueError(f"代理 [{agent_id}] 的 write_scope 经标准化后为空")

        ws_key = self._normalize_workspace_key(workspace_root)

        async with self._condition:
            conflict = self.find_write_conflict(
                clean_scopes, agent_id, workspace_root=ws_key
            )
            if conflict is None:
                self._write_waiters.pop(agent_id, None)
                self._write_locks[agent_id] = clean_scopes
                self._write_workspaces[agent_id] = ws_key
                logger.info(
                    "代理 [%s] 成功获取排他写作用域 (ws=%s): %s",
                    agent_id,
                    ws_key or "*",
                    clean_scopes,
                )
                return True

            if timeout is None or timeout <= 0:
                self._write_waiters.pop(agent_id, None)
                conflicting_agent, conflict_pat = conflict
                logger.warning(
                    "代理 [%s] 申请写作用域锁与代理 [%s] 冲突 (scope: %s)",
                    agent_id,
                    conflicting_agent,
                    conflict_pat,
                )
                raise LockConflictError(
                    agent_id=agent_id,
                    conflicting_agent_id=conflicting_agent,
                    conflict_scope=conflict_pat,
                    message=f"锁冲突: 作用域 '{conflict_pat}' 已被代理 [{conflicting_agent}] 独占锁住",
                )

            # 排队等待锁释放，并实时维护等待拓扑
            t_end = time.time() + timeout
            last_conflict = conflict
            self.register_waiter(
                agent_id=agent_id,
                write_scope=clean_scopes,
                waiting_on_agent_id=conflict[0],
                conflict_scope=conflict[1],
                workspace_root=ws_key,
            )
            # 若在 spawn_agent -> worker 启动间隙写锁已发生链式转移，立即补发等待对象变更通知
            if (
                initial_waiting_on is not None
                and conflict != initial_waiting_on
                and on_wait_change is not None
            ):
                try:
                    on_wait_change(conflict[0], conflict[1])
                except Exception:
                    pass
            try:
                while conflict is not None:
                    remaining = t_end - time.time()
                    if remaining <= 0:
                        conflicting_agent, conflict_pat = conflict
                        raise LockConflictError(
                            agent_id=agent_id,
                            conflicting_agent_id=conflicting_agent,
                            conflict_scope=conflict_pat,
                            message=f"锁冲突: 等待写作用域 '{conflict_pat}' 超时 ({timeout}s)，仍被代理 [{conflicting_agent}] 独占占用",
                        )
                    try:
                        await asyncio.wait_for(self._condition.wait(), timeout=remaining)
                    except asyncio.TimeoutError:
                        pass
                    conflict = self.find_write_conflict(
                        clean_scopes, agent_id, workspace_root=ws_key
                    )
                    if conflict is not None and conflict != last_conflict:
                        last_conflict = conflict
                        self.register_waiter(
                            agent_id=agent_id,
                            write_scope=clean_scopes,
                            waiting_on_agent_id=conflict[0],
                            conflict_scope=conflict[1],
                            workspace_root=ws_key,
                        )
                        if on_wait_change is not None:
                            try:
                                on_wait_change(conflict[0], conflict[1])
                            except Exception:
                                pass

                self._write_locks[agent_id] = clean_scopes
                self._write_workspaces[agent_id] = ws_key
                logger.info(
                    "代理 [%s] 排队等待后成功获得写作用域 (ws=%s): %s",
                    agent_id,
                    ws_key or "*",
                    clean_scopes,
                )
                return True
            finally:
                self._write_waiters.pop(agent_id, None)

    def validate_write(self, agent_id: str, path: str) -> bool:
        """二次校验写权限与作用域，越权或目录穿越立即抛出 ScopeViolationError"""
        scopes = self._write_locks.get(agent_id)
        if scopes is None:
            raise ScopeViolationError(
                agent_id=agent_id,
                path=path,
                write_scope=[],
                message=f"越权错误: 代理 [{agent_id}] 未持有任何排他写锁，严禁修改文件 '{path}'",
            )

        try:
            clean_path = normalize_rel_path(path)
        except ValueError as exc:
            raise ScopeViolationError(
                agent_id=agent_id,
                path=path,
                write_scope=scopes,
                message=str(exc),
            )

        if not clean_path or not self.matches_any(scopes, clean_path):
            raise ScopeViolationError(
                agent_id=agent_id,
                path=path,
                write_scope=scopes,
                message=f"越权错误: 目标路径 '{path}' 超出代理 [{agent_id}] 已声明的写作用域 {scopes}",
            )
        return True

    def is_write_allowed(self, agent_id: str, path: str) -> tuple[bool, str]:
        """安全查询是否允许写入，返回 (allowed, reason_if_denied)"""
        try:
            self.validate_write(agent_id, path)
            return True, ""
        except ScopeViolationError as e:
            return False, str(e)

    def release(self, agent_id: str) -> None:
        """同步释放指定代理持有的全部锁与等待记录并尝试唤醒等待者"""
        removed_write = self._write_locks.pop(agent_id, None)
        self._write_workspaces.pop(agent_id, None)
        removed_read = self._read_locks.pop(agent_id, None)
        self._write_waiters.pop(agent_id, None)
        if removed_write or removed_read:
            logger.info("代理 [%s] 已释放持有的锁 (write: %s, read: %s)", agent_id, removed_write, bool(removed_read))

        async def _notify() -> None:
            try:
                async with self._condition:
                    self._condition.notify_all()
            except Exception:
                pass

        try:
            loop = asyncio.get_running_loop()
            loop.create_task(_notify())
        except RuntimeError:
            pass

    async def release_async(self, agent_id: str) -> None:
        """异步释放指定代理持有的全部锁与等待记录并广播通知"""
        async with self._condition:
            self._write_locks.pop(agent_id, None)
            self._write_workspaces.pop(agent_id, None)
            self._read_locks.pop(agent_id, None)
            self._write_waiters.pop(agent_id, None)
            self._condition.notify_all()

    def has_locks(self, agent_id: str) -> bool:
        return agent_id in self._write_locks or agent_id in self._read_locks

    def get_active_locks(self) -> dict[str, Any]:
        return {
            "write_locks": {k: list(v) for k, v in self._write_locks.items()},
            "write_workspaces": dict(self._write_workspaces),
            "read_locks": {k: list(v) for k, v in self._read_locks.items()},
            "waiting_queue": [
                {
                    "agent_id": w["agent_id"],
                    "write_scope": list(w["write_scope"]),
                    "waiting_on_agent_id": w["waiting_on_agent_id"],
                    "conflict_scope": w["conflict_scope"],
                    "since": w["since"],
                }
                for w in self._write_waiters.values()
            ],
        }

    def get_lock_snapshot(
        self,
        workspace_root: Optional[str] = None,
        allowed_agent_ids: Optional[set[str]] = None,
    ) -> dict[str, Any]:
        """返回面向前端态势舱的实时写锁占用与等待矩阵快照（支持按工作区与会话归属过滤防跨租户泄漏）"""
        ws_key = self._normalize_workspace_key(workspace_root)
        write_locks: dict[str, list[str]] = {}
        for aid, scopes in self._write_locks.items():
            if allowed_agent_ids is not None and aid not in allowed_agent_ids:
                continue
            holder_ws = self._write_workspaces.get(aid, "")
            if ws_key and holder_ws and ws_key != holder_ws:
                continue
            write_locks[aid] = list(scopes)

        read_locks: dict[str, list[str]] = {}
        for aid, scopes in self._read_locks.items():
            if allowed_agent_ids is not None and aid not in allowed_agent_ids:
                continue
            read_locks[aid] = list(scopes)

        waiting_queue: list[dict[str, Any]] = []
        for w in self._write_waiters.values():
            if allowed_agent_ids is not None and w["agent_id"] not in allowed_agent_ids:
                continue
            w_ws = w.get("workspace_root", "")
            if ws_key and w_ws and ws_key != w_ws:
                continue
            waiting_queue.append(
                {
                    "agent_id": w["agent_id"],
                    "write_scope": list(w["write_scope"]),
                    "waiting_on_agent_id": w["waiting_on_agent_id"],
                    "conflict_scope": w["conflict_scope"],
                    "since": w["since"],
                }
            )

        return {
            "write_locks": write_locks,
            "read_locks": read_locks,
            "waiting_queue": waiting_queue,
        }

    def clear_all(self) -> None:
        self._write_locks.clear()
        self._write_workspaces.clear()
        self._read_locks.clear()
        self._write_waiters.clear()


# 全局工作区锁管理器单例
workspace_lock_manager = WorkspaceLockManager()


# ============================================================================
# 4. 子代理元数据模型 (SubagentInfo)
# ============================================================================


ACTIVE_SUBAGENT_STATUSES = ("RUNNING", "WAITING_LOCK", "AWAITING_APPROVAL")

_ROLE_DISPLAY_NAMES = {
    "explore": "代码库探索者",
    "verify": "测试验证工程师",
    "code_worker": "代码实现工程师",
}


def _infer_display_name(mode: str, task: str) -> str:
    lower = (task or "").lower()
    if mode == "code_worker":
        if any(k in lower for k in ("前端", "component", "ui", "页面")):
            return "前端实现工程师"
        if any(k in lower for k in ("后端", "api", "server", "服务")):
            return "后端实现工程师"
        if any(k in lower for k in ("test", "测试")):
            return "测试编写工程师"
        return _ROLE_DISPLAY_NAMES["code_worker"]
    if mode == "verify":
        if any(k in lower for k in ("test", "测试")):
            return "测试验证工程师"
        if any(k in lower for k in ("bug", "error", "debug", "排查")):
            return "问题排查工程师"
        return "运行验证工程师"
    if any(k in lower for k in ("前端", "frontend", "component", "组件")):
        return "前端架构分析师"
    if any(k in lower for k in ("后端", "backend", "api", "server")):
        return "后端架构分析师"
    if any(k in lower for k in ("数据库", "database", "schema", "sql")):
        return "数据模型分析师"
    return _ROLE_DISPLAY_NAMES.get(mode, "代码库探索者")


@dataclass
class SubagentInfo:
    agent_id: str
    parent_call_id: Optional[str]
    session_id: str
    mode: str  # "explore" | "verify" | "code_worker"
    task: str
    user_id: Optional[str] = None
    display_name: str = ""
    write_scope: list[str] = field(default_factory=list)
    status: str = "RUNNING"  # "RUNNING" | "WAITING_LOCK" | "AWAITING_APPROVAL" | "COMPLETED" | "FAILED" | "TERMINATED"
    controller: Optional[PreemptiveController] = None
    task_handle: Optional[asyncio.Task[Any]] = None
    start_time: float = field(default_factory=time.time)
    end_time: Optional[float] = None
    modified_files: set[str] = field(default_factory=set)
    steps_taken: int = 0
    max_steps: int = 12
    tokens_used: int = 0
    waiting_on_agent_id: Optional[str] = None
    waiting_scope: Optional[str] = None
    permission_mode: Optional[str] = None
    workspace_root: str = "."
    summary: str = ""
    error: Optional[str] = None
    error_code: Optional[str] = None
    latest_thinking: str = ""
    latest_preview: str = ""
    turn_id: str = field(default_factory=lambda: f"subturn_{uuid.uuid4().hex[:10]}")
    _fallback_seq: int = 0
    _parent_emitter: Optional[Any] = None
    _terminal_emitted: bool = False

    def next_fallback_seq(self) -> int:
        self._fallback_seq += 1
        return self._fallback_seq

    def duration_ms(self) -> int:
        return int(max(0.0, (self.end_time or time.time()) - self.start_time) * 1000)

    def to_snapshot_dict(self, lock_manager: Optional[WorkspaceLockManager] = None) -> dict[str, Any]:
        held_scopes = (
            list(lock_manager._write_locks.get(self.agent_id, []))
            if lock_manager is not None
            else (list(self.write_scope) if self.status == "RUNNING" and self.mode == "code_worker" else [])
        )
        return {
            "agent_id": self.agent_id,
            "parent_call_id": self.parent_call_id,
            "agent_type": self.mode,
            "mode": self.mode,
            "display_name": self.display_name or _infer_display_name(self.mode, self.task),
            "task_prompt": self.task,
            "write_scope": list(self.write_scope),
            "held_scopes": held_scopes,
            "status": self.status.lower(),
            "step": self.steps_taken,
            "max_steps": self.max_steps,
            "tokens_used": self.tokens_used,
            "duration_ms": self.duration_ms(),
            "waiting_on_agent_id": self.waiting_on_agent_id,
            "waiting_scope": self.waiting_scope,
            "modified_files": sorted(list(self.modified_files)),
            "full_summary": self.summary,
            "summary_preview": self.summary[:200],
            "thinking": self.latest_thinking,
            "error_message": self.error,
            "error_code": self.error_code,
        }


# ============================================================================
# 5. 异步非阻塞多代理网格 (MultiAgentMesh)
# ============================================================================


class MultiAgentMesh:
    """Codex 对齐的异步非阻塞多代理网格引擎 (MultiAgentMesh)

    核心异步原语：
    - workspace__spawn_agent: 非阻塞派发后台子代理，立即返回 agent_id
    - workspace__wait_agent: 基于 asyncio 等待子代理，返回结构化汇报与进行中快照
    - workspace__send_input: 实时向运行中子代理注入纠偏指令 (支持 PreemptiveController 抢占)
    - workspace__close_agent: 单点终止子代理并即时释放全部作用域锁
    """

    EXPLORE_ALLOWED_TOOLS = {
        "workspace__read_file",
        "workspace__grep_search",
        "workspace__find_by_name",
        "workspace__list_dir",
    }

    VERIFY_ALLOWED_TOOLS = {
        "workspace__read_file",
        "workspace__grep_search",
        "workspace__find_by_name",
        "workspace__list_dir",
        "workspace__execute_command",
    }

    CODE_WORKER_ALLOWED_TOOLS = {
        "workspace__read_file",
        "workspace__grep_search",
        "workspace__find_by_name",
        "workspace__list_dir",
        "workspace__execute_command",
        "workspace__write_file",
        "workspace__edit_file",
        "workspace__delete_file",
    }

    def __init__(
        self,
        llm: Optional[LLMAdapter] = None,
        lock_manager: Optional[WorkspaceLockManager] = None,
        max_concurrent_agents: int = 4,
    ) -> None:
        self.llm_adapter = llm or llm_adapter
        self.lock_manager = lock_manager or workspace_lock_manager
        self.agents: dict[str, SubagentInfo] = {}
        self._counter: int = 0
        self.max_concurrent_agents: int = max(1, int(max_concurrent_agents))
        self._concurrency_semaphore: Optional[asyncio.Semaphore] = None
        self._semaphore_loop: Optional[asyncio.AbstractEventLoop] = None

    def _get_concurrency_semaphore(self) -> asyncio.Semaphore:
        """按当前运行事件循环懒加载并发限流信号量，防止跨事件循环测试冲突"""
        loop = asyncio.get_running_loop()
        if self._concurrency_semaphore is None or self._semaphore_loop is not loop:
            self._concurrency_semaphore = asyncio.Semaphore(self.max_concurrent_agents)
            self._semaphore_loop = loop
        return self._concurrency_semaphore

    def get_agent(self, agent_id: str) -> Optional[SubagentInfo]:
        return self.agents.get(agent_id)

    def has_active_session_agents(self, session_id: str) -> bool:
        sid = str(session_id)
        return any(
            info.session_id == sid and info.status in ACTIVE_SUBAGENT_STATUSES
            for info in self.agents.values()
        )

    def list_session_agents(self, session_id: str) -> list[dict[str, Any]]:
        sid = str(session_id)
        return [
            info.to_snapshot_dict(self.lock_manager)
            for info in self.agents.values()
            if info.session_id == sid
        ]

    def get_session_lock_snapshot(
        self,
        session_id: str,
        workspace_root: Optional[str] = None,
    ) -> dict[str, Any]:
        """仅返回归属当前会话的读写锁与等待矩阵快照（严防跨会话/跨租户泄漏其他用户路径与 agent_id）"""
        sid = str(session_id)
        session_agent_ids = {
            aid for aid, info in self.agents.items() if info.session_id == sid
        }
        return self.lock_manager.get_lock_snapshot(
            workspace_root=workspace_root,
            allowed_agent_ids=session_agent_ids,
        )

    def _emit_subagent_event(
        self,
        info: SubagentInfo,
        parent_emitter: Optional[EnvelopeEmitter],
        *,
        event: str,
        payload: dict[str, Any],
        channel: StreamChannel = StreamChannel.SUBAGENT,
    ) -> None:
        """向前端发射子代理事件：主轮 SSE 开启时走 parent_emitter，关闭或无 emitter 时自动切换至 session_event_bus。"""
        effective_emitter = parent_emitter or info._parent_emitter
        if effective_emitter is not None and not getattr(effective_emitter, "is_closed", False):
            effective_emitter.emit_sse(
                event=event,
                payload=payload,
                channel=channel,
                agent_id=info.agent_id,
                parent_call_id=info.parent_call_id,
            )
            return

        # 主轮 SSE 已结束或离线独立执行：通过会话级 SessionEventBus 持续推流至 /api/chat/{sid}/events
        from services.session_event_bus import session_event_bus

        if effective_emitter is not None:
            env = effective_emitter.create_envelope(
                event=event,
                payload=payload,
                channel=channel,
                agent_id=info.agent_id,
                parent_call_id=info.parent_call_id,
            )
        else:
            env = StreamEnvelope(
                seq=info.next_fallback_seq(),
                turn_id=info.turn_id,
                agent_id=info.agent_id,
                parent_call_id=info.parent_call_id,
                channel=channel,
                event=event,
                payload=dict(payload),
            )
        session_event_bus.publish(info.session_id, event, env.to_compat_dict())

    def _build_progress_payload(
        self,
        info: SubagentInfo,
        *,
        status: str,
        step: int,
        max_steps: int,
        extra: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        held_scopes = list(self.lock_manager._write_locks.get(info.agent_id, []))
        payload: dict[str, Any] = {
            "agent_id": info.agent_id,
            "agent_type": info.mode,
            "mode": info.mode,
            "display_name": info.display_name,
            "task_prompt": info.task,
            "write_scope": list(info.write_scope),
            "held_scopes": held_scopes,
            "waiting_on_agent_id": info.waiting_on_agent_id,
            "waiting_scope": info.waiting_scope,
            "step": step,
            "max_steps": max_steps,
            "status": status,
            "tokens_used": info.tokens_used,
            "duration_ms": info.duration_ms(),
            "modified_files": sorted(list(info.modified_files)),
            "lock_snapshot": self.get_session_lock_snapshot(
                info.session_id, info.workspace_root
            ),
        }
        if extra:
            payload.update(extra)
        return payload

    def _get_allowed_tool_names(self, mode: str) -> set[str]:
        if mode == "code_worker":
            return self.CODE_WORKER_ALLOWED_TOOLS
        elif mode == "verify":
            return self.VERIFY_ALLOWED_TOOLS
        return self.EXPLORE_ALLOWED_TOOLS

    def _get_openai_tools(self, mode: str) -> list[dict[str, Any]]:
        allowed = self._get_allowed_tool_names(mode)
        return [
            bt
            for bt in ToolAdapter.BUILTIN_WORKSPACE_TOOLS
            if bt.get("function", {}).get("name") in allowed
        ]

    def _get_system_prompt(
        self,
        mode: str,
        workspace_root: str,
        write_scope: Optional[list[str]] = None,
    ) -> str:
        display_root = workspace_root
        if workspace_root.startswith("bridge://"):
            parts = workspace_root[len("bridge://") :].split("::", 1)
            display_root = parts[1] if len(parts) > 1 else "."

        if mode == "explore":
            return (
                "你是 Genesis 代码库探索与架构分析子代理 (Explore Subagent)。\n"
                f"当前项目物理工作区绝对路径：'{display_root}'。\n"
                "你的任务：独立在代码库中检索、调研与分析，解答主 Agent 提出的具体代码或架构问题。\n\n"
                "【严格执行规范】\n"
                "1. 只读权限：你只拥有只读探索工具（read_file, grep_search, find_by_name, list_dir）。严禁尝试修改或执行文件。\n"
                "2. 聚焦核心：直接查阅最核心的文件定义、引用链路与实现。\n"
                "3. 详尽报告：调查完毕后，直接输出结构清晰、信息详尽的总结分析报告。"
            )
        elif mode == "verify":
            return (
                "你是 Genesis 测试验证与排查子代理 (Verify Subagent)。\n"
                f"当前项目物理工作区绝对路径：'{display_root}'。\n"
                "你的任务：独立运行测试命令、分析输出、排查报错并精确定位问题根因。\n\n"
                "【严格执行规范】\n"
                "1. 权限边界：你仅可使用只读文件工具和命令执行工具（execute_command, read_file, grep_search, find_by_name, list_dir）。严禁修改或删除文件。\n"
                "2. 报错定位：运行测试并分析控制台输出，定位到具体出错的文件行号、异常原因与修复建议。\n"
                "3. 详尽报告：调查完毕后，直接输出清晰排查报告。"
            )
        else:  # code_worker
            scope_str = ", ".join(write_scope) if write_scope else "未声明"
            return (
                "你是 Genesis 代码变更与工程实现子代理 (Code Worker Subagent)。\n"
                f"当前项目物理工作区绝对路径：'{display_root}'。\n"
                f"已授权排他写作用域 (Write Scope)：[{scope_str}]。\n\n"
                "【严格执行规范】\n"
                "1. 作用域硬限制：你对文件系统的修改（write_file, edit_file, delete_file）严格限制在已声明的 write_scope 范围内，严禁越权修改作用域之外的文件。\n"
                "2. 局部精准编辑：优先使用 edit_file 进行精确局部替换，避免全量覆写。\n"
                "3. 变更报告：完成修改后，清晰汇报已修改的文件列表、核心逻辑变更与自测验证结论。"
            )

    async def spawn_agent(
        self,
        task: str,
        mode: Literal["explore", "verify", "code_worker"] = "explore",
        fork_context: bool = False,
        write_scope: Optional[list[str]] = None,
        workspace_root: str = ".",
        session_id: str = "default",
        parent_emitter: Optional[EnvelopeEmitter] = None,
        parent_controller: Optional[PreemptiveController] = None,
        parent_call_id: Optional[str] = None,
        model: str = "gpt-4o",
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        provider: Optional[str] = None,
        parent_messages: Optional[list[dict[str, Any]]] = None,
        max_steps: int = 12,
        user_id: Optional[str] = None,
        lock_wait_timeout: Optional[float] = 45.0,
        permission_mode: Optional[str] = None,
    ) -> dict[str, Any]:
        """异步非阻塞派发后台子代理：code_worker 默认开启 45s 异步写锁排队并广播锁等待拓扑。"""
        if mode not in ("explore", "verify", "code_worker"):
            return {
                "success": False,
                "error": f"不支持的子代理模式: {mode} (仅支持 explore, verify, code_worker)",
            }

        # 统一凭据兜底解析：即使调用方未透传 api_key，也自动回查用户配置库补齐
        from services.agent_guard import resolve_effective_model_credentials

        resolved = resolve_effective_model_credentials(
            user_id=user_id,
            model=model,
            api_key=api_key,
            base_url=base_url,
            provider=provider,
        )
        effective_model = resolved["model"]
        effective_api_key = resolved["api_key"]
        effective_base_url = resolved["base_url"]
        effective_provider = resolved["provider"]

        self._counter += 1
        agent_id = f"subagent_{self._counter}_{uuid.uuid4().hex[:8]}"
        try:
            clean_scopes = [
                normalize_rel_path(p) for p in (write_scope or []) if str(p).strip()
            ]
        except ValueError as scope_err:
            return {"success": False, "error": str(scope_err)}

        # 1. 锁申请、冲突校验与 45s 异步排队判定
        initial_status = "RUNNING"
        needs_write_lock = False
        waiting_on_agent_id: Optional[str] = None
        waiting_scope: Optional[str] = None

        if mode == "code_worker":
            if not clean_scopes:
                return {
                    "success": False,
                    "error": "code_worker 模式必须声明非空的 write_scope 列表 (如 ['src/auth/**', 'tests/*.py'])",
                }
            try:
                await self.lock_manager.acquire_write(
                    agent_id=agent_id,
                    write_scope=clean_scopes,
                    timeout=0,
                    workspace_root=workspace_root,
                )
            except LockConflictError as exc:
                if lock_wait_timeout is not None and lock_wait_timeout <= 0:
                    logger.warning("派发子代理 [%s] 发生锁冲突: %s", agent_id, exc)
                    return {
                        "success": False,
                        "status": "CONFLICT",
                        "agent_id": agent_id,
                        "conflicting_agent_id": exc.conflicting_agent_id,
                        "conflict_scope": exc.conflict_scope,
                        "error": str(exc),
                    }
                # 默认进入带超时的异步写锁排队，不阻塞主代理工具返回
                initial_status = "WAITING_LOCK"
                needs_write_lock = True
                waiting_on_agent_id = exc.conflicting_agent_id
                waiting_scope = exc.conflict_scope
                self.lock_manager.register_waiter(
                    agent_id=agent_id,
                    write_scope=clean_scopes,
                    waiting_on_agent_id=exc.conflicting_agent_id,
                    conflict_scope=exc.conflict_scope,
                    workspace_root=workspace_root,
                )
        else:
            await self.lock_manager.acquire_read(
                agent_id=agent_id, workspace_root=workspace_root
            )

        # 2. 构造子代理运行态元数据与内部抢占控制器
        sub_controller = PreemptiveController(session_id=agent_id)
        display_name = _infer_display_name(mode, task)
        info = SubagentInfo(
            agent_id=agent_id,
            parent_call_id=parent_call_id,
            session_id=session_id,
            mode=mode,
            task=task,
            user_id=str(user_id) if user_id else None,
            display_name=display_name,
            write_scope=clean_scopes,
            status=initial_status,
            controller=sub_controller,
            start_time=time.time(),
            max_steps=max_steps,
            waiting_on_agent_id=waiting_on_agent_id,
            waiting_scope=waiting_scope,
            permission_mode=permission_mode,
            workspace_root=workspace_root,
            turn_id=getattr(parent_emitter, "turn_id", None)
            or f"subturn_{uuid.uuid4().hex[:10]}",
            _parent_emitter=parent_emitter,
        )
        self.agents[agent_id] = info
        self._evict_finished_agents()

        if initial_status == "WAITING_LOCK":
            holder_info = self.agents.get(waiting_on_agent_id or "")
            holder_label = (
                holder_info.display_name
                if holder_info and holder_info.display_name
                else "其他子代理"
            )
            self._emit_subagent_event(
                info,
                parent_emitter,
                event="subagent_progress",
                payload=self._build_progress_payload(
                    info,
                    status="waiting_lock",
                    step=0,
                    max_steps=max_steps,
                    extra={
                        "lock_event": "waiting",
                        "summary_preview": f"等待写锁 [{waiting_scope}]（由 {holder_label} 持有）",
                    },
                ),
                channel=StreamChannel.SUBAGENT,
            )

        # 3. 准备独立上下文（fork_context 克隆或纯净沙箱；严禁保留无对应 role=tool 的 tool_calls 避免 400）
        system_prompt = self._get_system_prompt(mode, workspace_root, clean_scopes)
        if fork_context and parent_messages:
            cloned_messages: list[dict[str, Any]] = []
            for m in parent_messages:
                role = m.get("role")
                if role not in ("system", "user", "assistant"):
                    continue
                item = dict(m)
                if role == "assistant":
                    item.pop("tool_calls", None)
                    item.pop("function_call", None)
                    if not (item.get("content") or item.get("reasoning_content")):
                        continue
                cloned_messages.append(item)
            cloned_messages.append(
                {"role": "user", "content": f"【子代理委派任务 ({mode})】\n{task}"}
            )
            initial_messages = cloned_messages
        else:
            initial_messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": task},
            ]

        # 4. 在后台独立 Task 中启动子代理循环
        effective_wait_timeout = (
            float(lock_wait_timeout) if lock_wait_timeout is not None else 45.0
        )
        worker_coro = self._subagent_worker_loop(
            info=info,
            workspace_root=workspace_root,
            initial_messages=initial_messages,
            model=effective_model,
            api_key=effective_api_key,
            base_url=effective_base_url,
            provider=effective_provider,
            parent_emitter=parent_emitter,
            parent_controller=parent_controller,
            max_steps=max_steps,
            needs_write_lock=needs_write_lock,
            lock_wait_timeout=effective_wait_timeout,
        )
        task_handle = asyncio.create_task(worker_coro)
        info.task_handle = task_handle

        # 5. 绑定到父会话 PreemptiveController 生命周期中（连带取消防护）
        if parent_controller is not None:
            parent_controller.active_subtasks.add(task_handle)

        logger.info(
            "成功派发后台子代理 [%s] (mode=%s, status=%s, parent_call_id=%s)",
            agent_id,
            mode,
            initial_status,
            parent_call_id,
        )

        # 6. 非阻塞立即返回
        resp: dict[str, Any] = {
            "success": True,
            "agent_id": agent_id,
            "status": initial_status,
            "mode": mode,
            "display_name": display_name,
            "write_scope": clean_scopes if mode == "code_worker" else None,
            "parent_call_id": parent_call_id,
        }
        if initial_status == "WAITING_LOCK":
            resp["waiting_on_agent_id"] = waiting_on_agent_id
            resp["waiting_scope"] = waiting_scope
        return resp

    async def _subagent_worker_loop(
        self,
        info: SubagentInfo,
        workspace_root: str,
        initial_messages: list[dict[str, Any]],
        model: str,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        provider: Optional[str] = None,
        parent_emitter: Optional[EnvelopeEmitter] = None,
        parent_controller: Optional[PreemptiveController] = None,
        max_steps: int = 8,
        needs_write_lock: bool = False,
        lock_wait_timeout: float = 45.0,
    ) -> None:
        """后台子代理执行工作协程（独立 StreamChannel.SUBAGENT 协议 + 写锁排队 + 单协程冒泡审批）"""
        agent_id = info.agent_id
        parent_call_id = info.parent_call_id
        controller = info.controller
        allowed_tools = self._get_openai_tools(info.mode)
        allowed_tool_names = self._get_allowed_tool_names(info.mode)
        sub_messages = list(initial_messages)

        step = 1
        final_summary: str = ""
        sem = self._get_concurrency_semaphore()
        sem_acquired = False

        try:
            # 0. 若需排队等待排他写锁，先完成锁等待与转移广播（严禁占着并发信号量死等写锁）
            if needs_write_lock:
                def _on_wait_change(holder_id: str, conflict_scope: str) -> None:
                    info.waiting_on_agent_id = holder_id
                    info.waiting_scope = conflict_scope
                    holder_info = self.agents.get(holder_id)
                    holder_label = (
                        holder_info.display_name
                        if holder_info and holder_info.display_name
                        else "其他子代理"
                    )
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="waiting_lock",
                            step=0,
                            max_steps=max_steps,
                            extra={
                                "lock_event": "waiting",
                                "summary_preview": f"等待写锁 [{conflict_scope}]（当前由 {holder_label} 持有）",
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )

                try:
                    initial_wait_pair = (
                        (info.waiting_on_agent_id, info.waiting_scope)
                        if info.waiting_on_agent_id and info.waiting_scope
                        else None
                    )
                    await self.lock_manager.acquire_write(
                        agent_id=agent_id,
                        write_scope=info.write_scope,
                        timeout=lock_wait_timeout,
                        workspace_root=workspace_root,
                        on_wait_change=_on_wait_change,
                        initial_waiting_on=initial_wait_pair,
                    )
                except LockConflictError as lock_err:
                    info.status = "FAILED"
                    info.error = str(lock_err)
                    info.error_code = "LOCK_TIMEOUT"
                    info.waiting_on_agent_id = None
                    info.waiting_scope = None
                    info._terminal_emitted = True
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="failed",
                            step=0,
                            max_steps=max_steps,
                            extra={
                                "lock_event": "timeout",
                                "error_code": "LOCK_TIMEOUT",
                                "error_message": str(lock_err),
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )
                    return

                info.status = "RUNNING"
                info.waiting_on_agent_id = None
                info.waiting_scope = None
                self._emit_subagent_event(
                    info,
                    parent_emitter,
                    event="subagent_progress",
                    payload=self._build_progress_payload(
                        info,
                        status="running",
                        step=0,
                        max_steps=max_steps,
                        extra={
                            "lock_event": "acquired",
                            "summary_preview": f"已获取排他写锁，开始执行 [{info.display_name}]",
                        },
                    ),
                    channel=StreamChannel.SUBAGENT,
                )

            await sem.acquire()
            sem_acquired = True

            # 广播初始 started 事件
            self._emit_subagent_event(
                info,
                parent_emitter,
                event="subagent_progress",
                payload=self._build_progress_payload(
                    info,
                    status="started",
                    step=0,
                    max_steps=max_steps,
                    extra={"summary_preview": f"子代理启动 [{info.display_name}]"},
                ),
                channel=StreamChannel.SUBAGENT,
            )

            while step <= max_steps:
                info.steps_taken = step
                if controller and controller.abort_event.is_set():
                    info.status = "TERMINATED"
                    break

                # 消费待处理的纠偏指令
                if controller:
                    steered_msgs = controller.drain_steering_messages()
                    if steered_msgs:
                        steered_text = "\n\n".join(steered_msgs)
                        sub_messages.append(
                            {
                                "role": "user",
                                "content": f"【用户实时纠偏转向指令】\n{steered_text}",
                            }
                        )
                        logger.info("子代理 [%s] Step %d 注入纠偏指令: %s", agent_id, step, steered_text[:80])

                step_text = ""
                step_reasoning = ""
                step_tool_calls: list[dict[str, Any]] = []

                self._emit_subagent_event(
                    info,
                    parent_emitter,
                    event="subagent_progress",
                    payload=self._build_progress_payload(
                        info,
                        status="thinking",
                        step=step,
                        max_steps=max_steps,
                    ),
                    channel=StreamChannel.SUBAGENT,
                )

                # LLM 流式调用
                try:
                    stream = self.llm_adapter.stream_chat(
                        messages=sub_messages,
                        tools=allowed_tools if allowed_tools else None,
                        model=model,
                        temperature=0.3,
                        max_tokens=8192,
                        api_key=api_key,
                        base_url=base_url,
                        provider=provider,
                    )

                    async for chunk in stream:
                        if controller and controller.preempt_event.is_set():
                            logger.info("子代理 [%s] 模型生成期间收到抢占信号", agent_id)
                            break

                        if chunk.type == "text" and chunk.text:
                            step_text += chunk.text
                            self._emit_subagent_event(
                                info,
                                parent_emitter,
                                event="text_delta",
                                payload={"text": chunk.text, "delta": chunk.text, "agent_id": agent_id},
                                channel=StreamChannel.SUBAGENT,
                            )
                        elif chunk.type == "reasoning" and chunk.text:
                            step_reasoning += chunk.text
                            self._emit_subagent_event(
                                info,
                                parent_emitter,
                                event="reasoning_delta",
                                payload={"text": chunk.text, "delta": chunk.text, "agent_id": agent_id},
                                channel=StreamChannel.SUBAGENT,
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
                            info.tokens_used += int(getattr(chunk, "input_tokens", 0) or 0) + int(
                                getattr(chunk, "output_tokens", 0) or 0
                            )
                except asyncio.CancelledError:
                    logger.info("子代理 [%s] 任务被取消中断", agent_id)
                    info.status = "TERMINATED"
                    raise
                except Exception as stream_err:
                    from services.agent_guard import extract_clean_error

                    err_code, err_msg = extract_clean_error(stream_err)
                    logger.error("子代理 [%s] 模型调用异常 (%s): %s", agent_id, err_code, err_msg)
                    info.error = err_msg
                    info.error_code = err_code
                    info.status = "FAILED"
                    info._terminal_emitted = True
                    self.lock_manager.release(agent_id)
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="failed",
                            step=step,
                            max_steps=max_steps,
                            extra={
                                "error_code": err_code,
                                "error_message": err_msg,
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )
                    break

                # 若在生成期间被抢占中断，立即消费纠偏并进入下一步
                if controller and controller.preempt_event.is_set():
                    steered_msgs = controller.drain_steering_messages()
                    steered_text = "\n\n".join(steered_msgs) if steered_msgs else "抢占转向"
                    sub_messages.append(
                        {
                            "role": "user",
                            "content": f"[Interrupted at step {step} by user input]\n{steered_text}",
                        }
                    )
                    controller.clear_preempt()
                    step += 1
                    continue

                info.latest_thinking = step_reasoning.strip() or step_text.strip()

                # 情况 A: 无工具调用，直接输出最终总结（无 200 字截断）
                if not step_tool_calls:
                    final_summary = step_text.strip()
                    info.summary = final_summary
                    info.status = "COMPLETED"
                    info.end_time = time.time()
                    info.latest_preview = final_summary[:200]
                    info._terminal_emitted = True
                    # 提前释放写锁，使完成帧携带最新锁矩阵并立即唤醒排队兄弟代理
                    self.lock_manager.release(agent_id)

                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="completed",
                            step=step,
                            max_steps=max_steps,
                            extra={
                                "full_summary": final_summary,
                                "summary_preview": final_summary[:200],
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )
                    break

                # 情况 B: 发起工具调用
                sub_messages.append(
                    {
                        "role": "assistant",
                        "content": step_text if step_text else None,
                        "tool_calls": [
                            {
                                "id": t["id"],
                                "type": "function",
                                "function": {
                                    "name": t["name"],
                                    "arguments": json.dumps(t["arguments"], ensure_ascii=False)
                                    if isinstance(t["arguments"], dict)
                                    else str(t["arguments"]),
                                },
                            }
                            for t in step_tool_calls
                        ],
                    }
                )

                from services.chat.approval_coordinator import approval_coordinator
                from services.tool_execution_pipeline import (
                    ToolExecutionContext,
                    tool_execution_pipeline,
                )

                async def _subagent_approval_callback(
                    req_tool_name: str,
                    req_tool_args: dict[str, Any],
                    perm_reason: Optional[str],
                    scope_sig: Optional[str],
                    req_tc_id: Optional[str],
                ) -> tuple[bool, Optional[str]]:
                    nonlocal sem_acquired

                    def _emit_conf_if_open(ev_name: str, ev_payload: dict[str, Any]) -> None:
                        eff = parent_emitter or info._parent_emitter
                        if eff is not None and not getattr(eff, "is_closed", False):
                            eff.emit_sse(
                                event=ev_name,
                                payload=ev_payload,
                                channel=StreamChannel.CHAT,
                                agent_id=agent_id,
                                parent_call_id=parent_call_id,
                            )

                    def _on_status_change(next_st: str) -> None:
                        nonlocal sem_acquired
                        if next_st == "awaiting_approval":
                            info.status = "AWAITING_APPROVAL"
                            self._emit_subagent_event(
                                info,
                                parent_emitter,
                                event="subagent_progress",
                                payload=self._build_progress_payload(
                                    info,
                                    status="awaiting_approval",
                                    step=step,
                                    max_steps=max_steps,
                                    extra={
                                        "pending_tool": req_tool_name,
                                        "summary_preview": f"等待用户审批: {req_tool_name.replace('workspace__', '')}",
                                    },
                                ),
                                channel=StreamChannel.SUBAGENT,
                            )
                            # 挂起等待人工审批期间主动让出并发信号量槽位，避免多个待审子代理占满上限阻塞兄弟代理
                            if sem_acquired:
                                sem_acquired = False
                                sem.release()
                        elif info.status == "AWAITING_APPROVAL":
                            info.status = "RUNNING"
                            self._emit_subagent_event(
                                info,
                                parent_emitter,
                                event="subagent_progress",
                                payload=self._build_progress_payload(
                                    info,
                                    status="running",
                                    step=step,
                                    max_steps=max_steps,
                                ),
                                channel=StreamChannel.SUBAGENT,
                            )

                    outcome = await approval_coordinator.request_subagent_approval(
                        session_id=info.session_id,
                        user_id=info.user_id,
                        workspace_root=workspace_root,
                        agent_id=agent_id,
                        agent_role=info.mode,
                        display_name=info.display_name,
                        tool_call_id=req_tc_id,
                        tool_name=req_tool_name,
                        tool_args=req_tool_args,
                        perm_reason=perm_reason,
                        scope_signature=scope_sig,
                        emit_callback=_emit_conf_if_open,
                        on_status_change=_on_status_change,
                    )
                    # 审批结束恢复执行前重新申请并发槽位，确保后续工具与模型调用仍受 max_concurrent_agents 限流
                    if not sem_acquired:
                        await sem.acquire()
                        sem_acquired = True
                    if (
                        (controller and controller.abort_event.is_set())
                        or info.status == "TERMINATED"
                    ):
                        return (
                            False,
                            f"子代理已被终止，取消执行待审批操作: {req_tool_name}",
                        )
                    if outcome.decision == "approved":
                        return True, None
                    return (
                        False,
                        f"用户未批准子代理操作（{outcome.decision}）: {perm_reason or req_tool_name}",
                    )

                sub_ctx = ToolExecutionContext(
                    user_id=info.user_id,
                    session_id=info.session_id,
                    workspace_root=workspace_root,
                    permission_mode=info.permission_mode,
                    is_plan_mode=(info.mode == "explore"),
                    is_subagent=True,
                    subagent_id=agent_id,
                    subagent_mode=info.mode,
                    allowed_tool_names=allowed_tool_names,
                    lock_manager=self.lock_manager,
                    approval_callback=_subagent_approval_callback,
                )

                for tc in step_tool_calls:
                    if (
                        (controller and controller.abort_event.is_set())
                        or info.status == "TERMINATED"
                    ):
                        info.status = "TERMINATED"
                        break
                    tc_id = tc["id"]
                    tc_args_preview = tool_execution_pipeline.parse_tool_arguments(
                        tc.get("arguments")
                    )
                    normalized_preview = tool_execution_pipeline.normalize_tool_name(
                        str(tc.get("name") or "")
                    )

                    # 广播工具调用开始事件
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event=SSEEventName.TOOL_CALL_START.value,
                        payload={
                            "tool_call_id": tc_id,
                            "name": normalized_preview,
                            "arguments": tc_args_preview,
                            "agent_id": agent_id,
                        },
                        channel=StreamChannel.SUBAGENT,
                    )

                    # 全部子代理工具统一经由不可绕过的 ToolExecutionPipeline.execute_subagent_tool_call 执行
                    normalized_name, _, res_payload, is_error, tool_msg = (
                        await tool_execution_pipeline.execute_subagent_tool_call(
                            tc,
                            sub_ctx,
                            gate_output=True,
                            on_modified_file=lambda p: info.modified_files.add(p) if p else None,
                        )
                    )
                    sub_messages.append(tool_msg)

                    # 广播工具执行结果事件
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event=SSEEventName.TOOL_CALL_RESULT.value,
                        payload={
                            "tool_call_id": tc_id,
                            "name": normalized_name,
                            "result": res_payload,
                            "is_error": is_error,
                            "agent_id": agent_id,
                        },
                        channel=StreamChannel.SUBAGENT,
                    )

                    # 为子代理产生的文件变更打上 agent_id 标签广播到 WORKBENCH_DIFF 通道
                    if (
                        not is_error
                        and normalized_name in ("workspace__write_file", "workspace__edit_file")
                        and isinstance(res_payload, dict)
                        and res_payload.get("success")
                    ):
                        diff_path = res_payload.get("path") or tc_args_preview.get("path", "")
                        if diff_path:
                            self._emit_subagent_event(
                                info,
                                parent_emitter,
                                event=SSEEventName.WORKBENCH_FILE_CHANGE.value,
                                payload={
                                    "agent_id": agent_id,
                                    "path": diff_path,
                                    "name": res_payload.get("name")
                                    or os.path.basename(str(diff_path)),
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

                step += 1

            # 若步数耗尽仍未产出总结，且未失败/未中止，触发单轮收尾提炼
            if not final_summary and info.status not in ("TERMINATED", "FAILED"):
                sub_messages.append(
                    {
                        "role": "user",
                        "content": "已达到最大步数上限。请基于前序调查查验的所有信息，直接输出最终结构清晰的完整报告。",
                    }
                )
                try:
                    stream = self.llm_adapter.stream_chat(
                        messages=sub_messages,
                        tools=None,
                        model=model,
                        temperature=0.3,
                        max_tokens=8192,
                        api_key=api_key,
                        base_url=base_url,
                        provider=provider,
                    )
                    async for chunk in stream:
                        if chunk.type == "text" and chunk.text:
                            final_summary += chunk.text
                        elif chunk.type == "finish":
                            info.tokens_used += int(getattr(chunk, "input_tokens", 0) or 0) + int(
                                getattr(chunk, "output_tokens", 0) or 0
                            )
                    info.summary = final_summary.strip()
                    info.status = "COMPLETED"
                    info.end_time = time.time()
                    info._terminal_emitted = True
                    self.lock_manager.release(agent_id)
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="completed",
                            step=step,
                            max_steps=max_steps,
                            extra={
                                "full_summary": info.summary,
                                "summary_preview": info.summary[:200],
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )
                except Exception as e:
                    from services.agent_guard import extract_clean_error

                    err_code, err_msg = extract_clean_error(e)
                    logger.warning("子代理 [%s] 强制总结失败 (%s): %s", agent_id, err_code, err_msg)
                    info.summary = ""
                    info.error = err_msg
                    info.error_code = err_code
                    info.status = "FAILED"
                    info._terminal_emitted = True
                    self.lock_manager.release(agent_id)
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="failed",
                            step=step,
                            max_steps=max_steps,
                            extra={
                                "error_code": err_code,
                                "error_message": err_msg,
                            },
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )

        except asyncio.CancelledError:
            info.status = "TERMINATED"
            raise
        except Exception as err:
            from services.agent_guard import extract_clean_error

            err_code, err_msg = extract_clean_error(err)
            logger.error("子代理 [%s] 异常崩溃 (%s): %s", agent_id, err_code, err_msg)
            info.status = "FAILED"
            info.error = err_msg
            info.error_code = err_code
            info._terminal_emitted = True
            self.lock_manager.release(agent_id)
            self._emit_subagent_event(
                info,
                parent_emitter,
                event="subagent_progress",
                payload=self._build_progress_payload(
                    info,
                    status="failed",
                    step=step,
                    max_steps=max_steps,
                    extra={
                        "error_code": err_code,
                        "error_message": err_msg,
                    },
                ),
                channel=StreamChannel.SUBAGENT,
            )
        finally:
            if sem_acquired:
                sem_acquired = False
                sem.release()
            if info.end_time is None:
                info.end_time = time.time()
            if info.status in ACTIVE_SUBAGENT_STATUSES:
                info.status = "COMPLETED" if not info.error else "FAILED"
            info.waiting_on_agent_id = None
            info.waiting_scope = None

            # 无论何种退出路径，绝对释放当前代理全部锁与等待记录
            self.lock_manager.release(agent_id)

            # 若因外部取消/abort 提前终止且尚未广播终止态，补清挂起审批并广播 terminated 事件
            if info.status == "TERMINATED" and not info._terminal_emitted:
                info._terminal_emitted = True
                try:
                    from services.permission_manager import permission_manager

                    permission_manager.cancel_agent_approvals(info.session_id, agent_id)
                except Exception:
                    pass
                try:
                    self._emit_subagent_event(
                        info,
                        parent_emitter,
                        event="subagent_progress",
                        payload=self._build_progress_payload(
                            info,
                            status="terminated",
                            step=info.steps_taken,
                            max_steps=max_steps,
                            extra={"lock_event": "released"},
                        ),
                        channel=StreamChannel.SUBAGENT,
                    )
                except Exception:
                    pass

            # 从父控制器中解绑
            if parent_controller is not None and info.task_handle is not None:
                parent_controller.active_subtasks.discard(info.task_handle)

            logger.info(
                "子代理 [%s] 协程结束，最终状态: %s (耗时: %.2fs, tokens: %d)",
                agent_id,
                info.status,
                info.end_time - info.start_time,
                info.tokens_used,
            )

    @staticmethod
    def _is_owned_by(
        info: SubagentInfo,
        user_id: Optional[str],
        session_id: Optional[str],
    ) -> bool:
        if user_id and info.user_id and info.user_id != user_id:
            return False
        if session_id and info.session_id and info.session_id != session_id:
            return False
        return True

    async def wait_agent(
        self,
        agent_ids: list[str],
        timeout_ms: int = 30000,
        return_when: Literal["FIRST_COMPLETED", "ALL_COMPLETED"] = "ALL_COMPLETED",
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """基于 asyncio 等待目标子代理完成，返回结构化汇报与进行中快照"""
        if not agent_ids:
            return {"completed": {}, "running": {}, "all_completed": True}

        target_ids = list(agent_ids)
        running_tasks: list[asyncio.Task[Any]] = []
        for aid in target_ids:
            info = self.agents.get(aid)
            if (
                info
                and self._is_owned_by(info, user_id, session_id)
                and info.status in ACTIVE_SUBAGENT_STATUSES
                and info.task_handle
                and not info.task_handle.done()
            ):
                running_tasks.append(info.task_handle)

        if running_tasks:
            timeout_sec = max(0.001, timeout_ms / 1000.0)
            wait_cond = (
                asyncio.FIRST_COMPLETED
                if return_when == "FIRST_COMPLETED"
                else asyncio.ALL_COMPLETED
            )
            try:
                await asyncio.wait(
                    running_tasks,
                    timeout=timeout_sec,
                    return_when=wait_cond,
                )
            except Exception as wait_err:
                logger.warning("wait_agent 等待异常: %s", wait_err)

        completed_dict: dict[str, Any] = {}
        running_dict: dict[str, Any] = {}

        for aid in target_ids:
            info = self.agents.get(aid)
            if not info:
                completed_dict[aid] = {
                    "status": "NOT_FOUND",
                    "success": False,
                    "error": f"未找到子代理 [{aid}]",
                }
                continue
            if not self._is_owned_by(info, user_id, session_id):
                completed_dict[aid] = {
                    "status": "FORBIDDEN",
                    "success": False,
                    "forbidden": True,
                    "error": f"无权访问子代理 [{aid}]",
                }
                continue

            is_done = info.status in ("COMPLETED", "FAILED", "TERMINATED") or (
                info.task_handle is not None and info.task_handle.done()
            )

            if is_done:
                duration = (info.end_time or time.time()) - info.start_time
                completed_dict[aid] = {
                    "status": info.status,
                    "mode": info.mode,
                    "display_name": info.display_name,
                    "summary": info.summary,
                    "full_summary": info.summary,
                    "modified_files": sorted(list(info.modified_files)),
                    "tokens_used": info.tokens_used,
                    "duration_ms": int(duration * 1000),
                    "steps_taken": info.steps_taken,
                    "success": info.status == "COMPLETED",
                    "error": info.error,
                    "error_code": info.error_code,
                }
            else:
                elapsed = time.time() - info.start_time
                running_dict[aid] = {
                    "status": info.status,
                    "mode": info.mode,
                    "display_name": info.display_name,
                    "step": info.steps_taken,
                    "tokens_used": info.tokens_used,
                    "waiting_on_agent_id": info.waiting_on_agent_id,
                    "waiting_scope": info.waiting_scope,
                    "latest_thinking": info.latest_thinking,
                    "latest_preview": info.latest_preview,
                    "elapsed_ms": int(elapsed * 1000),
                }

        return {
            "success": True,
            "completed": completed_dict,
            "running": running_dict,
            "all_completed": len(running_dict) == 0,
        }

    async def send_input(
        self,
        agent_id: str,
        message: str,
        interrupt: bool = True,
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """向运行中的子代理注入纠偏指令，若 interrupt=True 立即触发抢占"""
        info = self.agents.get(agent_id)
        if not info:
            return {
                "success": False,
                "agent_id": agent_id,
                "error": f"未找到子代理 [{agent_id}]",
            }
        if not self._is_owned_by(info, user_id, session_id):
            return {
                "success": False,
                "forbidden": True,
                "agent_id": agent_id,
                "error": f"无权操控子代理 [{agent_id}]",
            }
        if info.status not in ACTIVE_SUBAGENT_STATUSES:
            return {
                "success": False,
                "agent_id": agent_id,
                "error": f"子代理 [{agent_id}] 处于非运行状态 ({info.status})，无法注入指令",
            }

        cleaned = str(message or "").strip()
        if not cleaned:
            return {
                "success": False,
                "agent_id": agent_id,
                "error": "纠偏指令内容不能为空",
            }

        if info.controller is not None:
            info.controller.trigger_steer(cleaned, preempt=interrupt)
            logger.info("已向子代理 [%s] 投递纠偏指令 (interrupt=%s): %s", agent_id, interrupt, cleaned[:60])
            return {
                "success": True,
                "agent_id": agent_id,
                "interrupted": interrupt,
                "message": "纠偏指令已成功注入子代理",
            }

        return {
            "success": False,
            "agent_id": agent_id,
            "error": f"子代理 [{agent_id}] 控制器不可用",
        }

    async def close_agent(
        self,
        agent_id: str,
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """单点强制终止子代理并即时释放其全部锁"""
        info = self.agents.get(agent_id)
        if not info:
            return {
                "success": False,
                "agent_id": agent_id,
                "error": f"未找到子代理 [{agent_id}]",
            }
        if not self._is_owned_by(info, user_id, session_id):
            return {
                "success": False,
                "forbidden": True,
                "agent_id": agent_id,
                "error": f"无权终止子代理 [{agent_id}]",
            }

        was_active = info.status in ACTIVE_SUBAGENT_STATUSES
        if not was_active:
            self.lock_manager.release(agent_id)
            return {
                "success": True,
                "agent_id": agent_id,
                "status": info.status,
                "message": f"子代理 [{agent_id}] 已处于终态 ({info.status})",
            }

        if info.controller is not None:
            info.controller.trigger_abort()
        if info.task_handle is not None and not info.task_handle.done():
            info.task_handle.cancel()
        info.status = "TERMINATED"
        info.waiting_on_agent_id = None
        info.waiting_scope = None
        info.end_time = time.time()

        # 清理该子代理挂起的冒泡审批请求，避免前端残余失效审批卡片
        try:
            from services.permission_manager import permission_manager

            permission_manager.cancel_agent_approvals(info.session_id, agent_id)
        except Exception:
            pass

        # 立即释放其持有的全部读写锁并唤醒排队等待的兄弟子代理
        self.lock_manager.release(agent_id)
        if not info._terminal_emitted:
            info._terminal_emitted = True
            self._emit_subagent_event(
                info,
                info._parent_emitter,
                event="subagent_progress",
                payload=self._build_progress_payload(
                    info,
                    status="terminated",
                    step=info.steps_taken,
                    max_steps=info.max_steps,
                    extra={"lock_event": "released"},
                ),
                channel=StreamChannel.SUBAGENT,
            )
        logger.info("子代理 [%s] 已被单点终止并释放锁", agent_id)

        return {
            "success": True,
            "agent_id": agent_id,
            "status": "TERMINATED",
            "message": f"子代理 [{agent_id}] 已成功终止并释放全部锁",
        }

    def stop_session_agents(self, session_id: str) -> int:
        """连带终止属于指定会话的所有运行中/等待中子代理，清理冒泡审批并广播终止态"""
        stopped = 0
        for aid, info in list(self.agents.items()):
            if info.session_id == session_id and info.status in ACTIVE_SUBAGENT_STATUSES:
                stopped += 1
                if info.controller is not None:
                    info.controller.trigger_abort()
                if info.task_handle is not None and not info.task_handle.done():
                    info.task_handle.cancel()
                info.status = "TERMINATED"
                info.waiting_on_agent_id = None
                info.waiting_scope = None
                info.end_time = time.time()
                try:
                    from services.permission_manager import permission_manager

                    permission_manager.cancel_agent_approvals(info.session_id, aid)
                except Exception:
                    pass
                self.lock_manager.release(aid)
                if not info._terminal_emitted:
                    info._terminal_emitted = True
                    try:
                        self._emit_subagent_event(
                            info,
                            info._parent_emitter,
                            event="subagent_progress",
                            payload=self._build_progress_payload(
                                info,
                                status="terminated",
                                step=info.steps_taken,
                                max_steps=info.max_steps,
                                extra={"lock_event": "released"},
                            ),
                            channel=StreamChannel.SUBAGENT,
                        )
                    except Exception:
                        pass
                logger.info("会话 [%s] 关联子代理 [%s] 已连带终止", session_id, aid)
        return stopped

    _MAX_RETAINED_AGENTS: int = 256

    def _evict_finished_agents(self) -> None:
        """当已注册子代理总数超出上限时，优先淘汰最旧的非运行态记录，防止长期驻留内存泄漏"""
        if len(self.agents) <= self._MAX_RETAINED_AGENTS:
            return
        finished_ids = [
            aid for aid, info in self.agents.items() if info.status not in ACTIVE_SUBAGENT_STATUSES
        ]
        for aid in finished_ids:
            if len(self.agents) <= self._MAX_RETAINED_AGENTS:
                break
            self.agents.pop(aid, None)

    def cleanup_all(self) -> None:
        """终止全量存活子代理并清空锁与子代理注册表"""
        for aid, info in list(self.agents.items()):
            if info.status in ACTIVE_SUBAGENT_STATUSES:
                if info.controller is not None:
                    info.controller.trigger_abort()
                if info.task_handle is not None and not info.task_handle.done():
                    info.task_handle.cancel()
                info.status = "TERMINATED"
                info.waiting_on_agent_id = None
                info.waiting_scope = None
                info.end_time = time.time()
                self.lock_manager.release(aid)
        self.agents.clear()
        self.lock_manager.clear_all()


# 全局多代理网格单例
multi_agent_mesh = MultiAgentMesh(lock_manager=workspace_lock_manager)


# ============================================================================
# 6. 注册工作区工具到 ToolRegistry
# ============================================================================


@tool_registry.register(
    name="workspace__spawn_agent",
    mutating=False,
    requires_approval=False,
    timeout_sec=30.0,
    supports_bridge=False,
)
async def _handle_spawn_agent(
    workspace_root: str,
    tc_args: dict[str, Any],
    user_id: Optional[str] = None,
    session_id: Optional[str] = None,
    controller: Optional[PreemptiveController] = None,
    emitter: Optional[EnvelopeEmitter] = None,
    **kwargs: Any,
) -> dict[str, Any]:
    task = str(tc_args.get("task", ""))
    mode = str(tc_args.get("mode", "explore"))
    fork_context = bool(tc_args.get("fork_context", False))
    write_scope = tc_args.get("write_scope")
    parent_call_id = str(kwargs.get("tool_call_id") or tc_args.get("tool_call_id") or "")

    return await multi_agent_mesh.spawn_agent(
        task=task,
        mode=mode,  # type: ignore[arg-type]
        fork_context=fork_context,
        write_scope=write_scope,
        workspace_root=workspace_root,
        session_id=str(session_id or "default"),
        parent_controller=controller,
        parent_emitter=emitter or kwargs.get("emitter"),
        parent_call_id=parent_call_id or None,
        model=str(kwargs.get("model") or "gpt-4o"),
        api_key=kwargs.get("api_key"),
        base_url=kwargs.get("base_url"),
        provider=kwargs.get("provider"),
        parent_messages=kwargs.get("parent_messages"),
        user_id=user_id,
        permission_mode=kwargs.get("permission_mode"),
    )


@tool_registry.register(
    name="workspace__wait_agent",
    mutating=False,
    requires_approval=False,
    timeout_sec=120.0,
    supports_bridge=False,
)
async def _handle_wait_agent(
    workspace_root: str,
    tc_args: dict[str, Any],
    user_id: Optional[str] = None,
    session_id: Optional[str] = None,
    **kwargs: Any,
) -> dict[str, Any]:
    raw_ids = tc_args.get("agent_ids") or []
    if isinstance(raw_ids, str):
        raw_ids = [raw_ids]
    timeout_ms = int(tc_args.get("timeout_ms", 30000))
    return_when = str(tc_args.get("return_when", "ALL_COMPLETED"))

    return await multi_agent_mesh.wait_agent(
        agent_ids=list(raw_ids),
        timeout_ms=timeout_ms,
        return_when=return_when,  # type: ignore[arg-type]
        user_id=user_id,
        session_id=session_id,
    )


@tool_registry.register(
    name="workspace__send_input",
    mutating=False,
    requires_approval=False,
    timeout_sec=15.0,
    supports_bridge=False,
)
async def _handle_send_input(
    workspace_root: str,
    tc_args: dict[str, Any],
    user_id: Optional[str] = None,
    session_id: Optional[str] = None,
    **kwargs: Any,
) -> dict[str, Any]:
    agent_id = str(tc_args.get("agent_id", ""))
    message = str(tc_args.get("message", ""))
    interrupt = bool(tc_args.get("interrupt", True))

    return await multi_agent_mesh.send_input(
        agent_id=agent_id,
        message=message,
        interrupt=interrupt,
        user_id=user_id,
        session_id=session_id,
    )


@tool_registry.register(
    name="workspace__close_agent",
    mutating=False,
    requires_approval=False,
    timeout_sec=15.0,
    supports_bridge=False,
)
async def _handle_close_agent(
    workspace_root: str,
    tc_args: dict[str, Any],
    user_id: Optional[str] = None,
    session_id: Optional[str] = None,
    **kwargs: Any,
) -> dict[str, Any]:
    agent_id = str(tc_args.get("agent_id", ""))
    return await multi_agent_mesh.close_agent(
        agent_id=agent_id,
        user_id=user_id,
        session_id=session_id,
    )
