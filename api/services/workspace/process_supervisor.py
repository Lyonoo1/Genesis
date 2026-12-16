"""后台命令执行与进程树生命周期管理器 (ProcessSupervisor)。"""

import asyncio
import collections
import logging
import os
import re
import signal
import sys
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger("genesis.workspace.process_supervisor")


class ProcessSupervisor:
    """零死锁双模后台命令执行器与进程组回收器。"""

    DAEMON_COMMAND_REGEX = re.compile(
        r"(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)|vite|next\s+dev|uvicorn|flask\s+run|python[0-9.]*\s+-m\s+http\.server|http\.server)",
        re.IGNORECASE,
    )
    ANSI_ESCAPE_REGEX = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
    PORT_REGEX = re.compile(
        r"(?:https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(?P<p1>\d+)|listening\s+(?:on|at)\s+(?:https?://)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)?:?(?P<p2>\d+)|port\s+(?P<p3>\d+)|ready\s+in\s+\d+|server\s+running\s+at\s+(?P<p4>https?://[^\s]+))",
        re.IGNORECASE,
    )
    _background_tasks: dict[int, dict[str, Any]] = {}

    @staticmethod
    def _kill_process_tree(pid: int) -> None:
        """连根拔起整个子进程组"""
        if sys.platform == "win32":
            import subprocess

            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    capture_output=True,
                    check=False,
                )
            except Exception as exc:
                logger.warning("Windows清理进程组失败 pid=%d: %s", pid, exc)
            return

        try:
            pgid = os.getpgid(pid)
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except Exception as exc:
            logger.warning("清理进程组失败 pid=%d: %s", pid, exc)

    @classmethod
    async def execute_command_async(
        cls,
        workspace_root: str,
        command: str,
        timeout: int = 30,
        is_background: Optional[bool] = None,
        callback: Optional[Any] = None,
        session_id: Optional[str] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        owner_user_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """异步零死锁终端命令执行器（白名单脱敏子进程环境 + 后台任务归属记录）"""
        root = Path(workspace_root).resolve()
        if not root.is_dir():
            return {"success": False, "error": f"工作区目录不存在: {workspace_root}"}

        if is_background is None:
            is_bg = bool(cls.DAEMON_COMMAND_REGEX.search(command))
        else:
            is_bg = bool(is_background) or bool(cls.DAEMON_COMMAND_REGEX.search(command))

        from core.env_sanitizer import build_sanitized_subprocess_env

        safe_env = build_sanitized_subprocess_env(
            ensure_standard_paths=True,
            extra={
                "TERM": "xterm-256color",
                "LANG": "en_US.UTF-8",
                "PYTHONUNBUFFERED": "1",
            },
        )

        proc = None
        try:
            proc = await asyncio.create_subprocess_shell(
                command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
                cwd=str(root),
                env=safe_env,
            )
        except Exception as start_err:
            return {"success": False, "error": f"启动进程失败: {start_err}"}

        buffer: collections.deque[str] = collections.deque(maxlen=500)
        ready_event = asyncio.Event()
        detected_url: Optional[str] = None

        def _extract_url(line: str) -> Optional[str]:
            m = cls.PORT_REGEX.search(line)
            if m:
                if m.groupdict().get("p4"):
                    u = m.group("p4")
                    return u.replace("://0.0.0.0", "://localhost")
                port = (
                    m.groupdict().get("p1")
                    or m.groupdict().get("p2")
                    or m.groupdict().get("p3")
                )
                if port:
                    return f"http://localhost:{port}"
            return None

        async def drain_stdout():
            nonlocal detected_url
            max_line_chars = 65536
            pending_text = ""

            def _emit_line(raw_line: str) -> None:
                nonlocal detected_url
                clean_line = cls.ANSI_ESCAPE_REGEX.sub("", raw_line).rstrip("\r\n")
                buffer.append(clean_line)
                if on_stdout is not None:
                    try:
                        on_stdout(clean_line)
                    except Exception:
                        pass
                if not ready_event.is_set():
                    url = _extract_url(clean_line)
                    if url:
                        detected_url = url
                        ready_event.set()

            try:
                assert proc.stdout is not None
                while True:
                    chunk = await proc.stdout.read(4096)
                    if not chunk:
                        break
                    pending_text += chunk.decode("utf-8", errors="replace")
                    while "\n" in pending_text:
                        line, pending_text = pending_text.split("\n", 1)
                        _emit_line(line)
                    while len(pending_text) >= max_line_chars:
                        _emit_line(pending_text[:max_line_chars])
                        pending_text = pending_text[max_line_chars:]
                if pending_text:
                    _emit_line(pending_text)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("持续排空协程已结束: %s", exc)
            finally:
                if is_bg and proc and proc.pid:
                    cls._background_tasks.pop(proc.pid, None)

        drain_task = asyncio.create_task(drain_stdout())

        if is_bg:
            cls._background_tasks[proc.pid] = {
                "proc": proc,
                "drain_task": drain_task,
                "buffer": buffer,
                "command": command,
                "session_id": str(session_id) if session_id else None,
                "owner_user_id": str(owner_user_id) if owner_user_id else None,
            }
            wait_targets: list[asyncio.Task] = []
            try:
                wait_targets = [
                    asyncio.create_task(ready_event.wait()),
                    asyncio.create_task(proc.wait()),
                ]
                done, pending = await asyncio.wait(
                    wait_targets,
                    timeout=4.5,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for t in pending:
                    t.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
            except asyncio.CancelledError:
                for t in wait_targets:
                    if not t.done():
                        t.cancel()
                if proc.pid:
                    cls._background_tasks.pop(proc.pid, None)
                    cls._kill_process_tree(proc.pid)
                if not drain_task.done():
                    drain_task.cancel()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    pass
                await asyncio.gather(*wait_targets, drain_task, return_exceptions=True)
                raise
            except Exception:
                pass

            if proc.returncode is not None:
                cls._background_tasks.pop(proc.pid, None)
                await drain_task
                stdout = "\n".join(buffer)
                return {
                    "success": proc.returncode == 0,
                    "returncode": proc.returncode,
                    "stdout": stdout,
                    "stderr": "",
                    "command": command,
                    "pid": proc.pid,
                }

            if not detected_url:
                cmd_url = _extract_url(command)
                if cmd_url:
                    detected_url = cmd_url
                else:
                    port_m = re.search(r"(?:--port|-p|\s)(\d{4,5})(?:\s|$)", command)
                    if port_m:
                        p_val = int(port_m.group(1))
                        if 1024 <= p_val <= 65535:
                            detected_url = f"http://localhost:{p_val}"

            recent_50 = list(buffer)[-50:]
            stdout_preview = "\n".join(recent_50)
            res_payload = {
                "success": True,
                "status": "running_in_background",
                "pid": proc.pid,
                "url": detected_url,
                "stdout": stdout_preview,
                "recent_logs": recent_50,
                "command": command,
                "message": f"进程已在后台平稳运行 (PID: {proc.pid})"
                + (f"，探测到服务地址: {detected_url}" if detected_url else ""),
            }
            if callback:
                try:
                    if asyncio.iscoroutinefunction(callback):
                        await callback(res_payload)
                    else:
                        callback(res_payload)
                except Exception as cb_err:
                    logger.warning("后台进程就绪回调异常: %s", cb_err)
            return res_payload

        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
            await drain_task
            stdout = "\n".join(buffer)
            return {
                "success": proc.returncode == 0,
                "returncode": proc.returncode,
                "stdout": stdout,
                "stderr": "",
                "command": command,
                "pid": proc.pid,
                "url": detected_url,
            }
        except asyncio.TimeoutError:
            if proc.pid:
                cls._kill_process_tree(proc.pid)
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                pass
            if not drain_task.done():
                drain_task.cancel()
            await asyncio.gather(drain_task, return_exceptions=True)
            return {
                "success": False,
                "returncode": -1,
                "error": f"命令执行超时 (超过 {timeout} 秒) 已自动熔断",
                "stdout": "\n".join(buffer),
                "command": command,
            }
        except asyncio.CancelledError:
            if proc.pid:
                cls._kill_process_tree(proc.pid)
            if not drain_task.done():
                drain_task.cancel()
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                pass
            await asyncio.gather(drain_task, return_exceptions=True)
            raise

    _execute_command_async = execute_command_async

    @classmethod
    def execute_command(
        cls,
        workspace_root: str,
        command: str,
        timeout: int = 30,
        is_background: Optional[bool] = None,
        callback: Optional[Any] = None,
        session_id: Optional[str] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        owner_user_id: Optional[str] = None,
    ) -> Any:
        """在项目工作区根目录下执行 Shell 指令。"""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None

        if loop and loop.is_running():
            return cls.execute_command_async(
                workspace_root=workspace_root,
                command=command,
                timeout=timeout,
                is_background=is_background,
                callback=callback,
                session_id=session_id,
                on_stdout=on_stdout,
                owner_user_id=owner_user_id,
            )
        return asyncio.run(
            cls.execute_command_async(
                workspace_root=workspace_root,
                command=command,
                timeout=timeout,
                is_background=is_background,
                callback=callback,
                session_id=session_id,
                on_stdout=on_stdout,
                owner_user_id=owner_user_id,
            )
        )

    @classmethod
    def stop_background_process(
        cls, pid: int, owner_user_id: Optional[str] = None
    ) -> bool:
        """仅允许终止已在 _background_tasks 登记且归属当前用户的后台守护进程，严禁向任意未登记 PID 发 killpg"""
        task_info = cls._background_tasks.get(pid)
        if not task_info:
            return False

        task_owner = task_info.get("owner_user_id")
        if owner_user_id is not None and (
            not task_owner or str(task_owner) != str(owner_user_id)
        ):
            raise PermissionError(f"无权终止归属其他用户的后台进程 (PID: {pid})")

        cls._background_tasks.pop(pid, None)
        cls._kill_process_tree(pid)
        drain = task_info.get("drain_task")
        if drain and not drain.done():
            drain.cancel()
        return True

    @classmethod
    def cleanup_all(cls) -> int:
        """服务停机或 Watchdog 退出时全量回收所有后台守护进程树，杜绝孤儿进程占端口"""
        pids = list(cls._background_tasks.keys())
        cleaned = 0
        for pid in pids:
            task_info = cls._background_tasks.pop(pid, None)
            if not task_info:
                continue
            try:
                cls._kill_process_tree(pid)
                cleaned += 1
            except Exception as exc:
                logger.warning("停机清理后台进程 PID=%s 异常: %s", pid, exc)
            drain = task_info.get("drain_task")
            if drain and not drain.done():
                drain.cancel()
        if cleaned:
            logger.info("ProcessSupervisor 已停机清理 %d 个后台进程树", cleaned)
        return cleaned

    @classmethod
    def list_background_processes(
        cls,
        session_id: Optional[str] = None,
        owner_user_id: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        """列出当前存活的后台守护进程，支持按 session_id 与 owner_user_id 过滤（Fail-Closed）"""
        alive = []
        to_remove = []
        for pid, info in cls._background_tasks.items():
            proc = info.get("proc")
            if proc and proc.returncode is None:
                task_owner = info.get("owner_user_id")
                if owner_user_id is not None and (
                    not task_owner or str(task_owner) != str(owner_user_id)
                ):
                    continue
                task_sid = info.get("session_id")
                if session_id and task_sid and str(task_sid) != str(session_id):
                    continue
                alive.append(
                    {
                        "pid": pid,
                        "command": info.get("command", ""),
                        "session_id": task_sid,
                        "buffer_len": len(info.get("buffer", [])),
                    }
                )
            else:
                to_remove.append(pid)
        for pid in to_remove:
            cls._background_tasks.pop(pid, None)
        return alive

    @classmethod
    def get_background_process_logs(
        cls,
        pid: int,
        lines: int = 100,
        owner_user_id: Optional[str] = None,
    ) -> list[str]:
        """获取指定后台进程最近的输出日志"""
        task_info = cls._background_tasks.get(pid)
        if not task_info:
            return []
        task_owner = task_info.get("owner_user_id")
        if owner_user_id is not None and (
            not task_owner or str(task_owner) != str(owner_user_id)
        ):
            return []
        buf = list(task_info.get("buffer", []))
        return buf[-lines:]
