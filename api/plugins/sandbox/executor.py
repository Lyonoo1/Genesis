import asyncio
import os
import signal
import sys
import json
from typing import Any

from core.exceptions import AppException, ErrorCode

MAX_SANDBOX_OUTPUT_BYTES = 4 * 1024 * 1024  # 4MB 输出硬上限，防死循环打印 OOM


async def _read_bounded(stream: asyncio.StreamReader, max_bytes: int) -> bytes:
    """分块限长读取子进程流，超限后继续丢弃避免管道写满死锁同时防止 OOM"""
    chunks: list[bytes] = []
    collected = 0
    while True:
        chunk = await stream.read(8192)
        if not chunk:
            break
        if collected < max_bytes:
            remaining = max_bytes - collected
            chunks.append(chunk[:remaining])
            collected += min(len(chunk), remaining)
    return b"".join(chunks)


async def _kill_process_tree_async(
    process: asyncio.subprocess.Process, is_win: bool
) -> None:
    if process.returncode is not None:
        return
    try:
        if is_win:
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/F",
                "/T",
                "/PID",
                str(process.pid),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(killer.wait(), timeout=5.0)
        else:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        try:
            process.kill()
        except ProcessLookupError:
            pass
    except Exception:
        try:
            process.kill()
        except ProcessLookupError:
            pass
    try:
        await asyncio.wait_for(process.wait(), timeout=5.0)
    except Exception:
        pass


class SandboxExecutor:
    """工业级安全子进程沙箱执行器：环境变量白名单、有界流读取与异步进程组树级强杀（防孤儿/僵尸/OOM）。"""

    @staticmethod
    async def run_skill(
        entry_path: str,
        working_dir: str,
        input_args: dict[str, Any],
        timeout: int = 30,
        max_output_bytes: int = MAX_SANDBOX_OUTPUT_BYTES,
    ) -> dict[str, Any]:
        safe_env = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "PYTHONUNBUFFERED": "1",
            "LANG": "en_US.UTF-8",
        }

        payload = json.dumps(input_args).encode("utf-8")

        is_win = sys.platform == "win32"
        is_frozen = getattr(sys, "frozen", False) or hasattr(sys, "_MEIPASS")
        if is_frozen:
            import shutil

            python_bin = (
                shutil.which("python3")
                or shutil.which("python")
                or ("python" if is_win else "python3")
            )
        else:
            python_bin = sys.executable or ("python" if is_win else "python3")

        process = await asyncio.create_subprocess_exec(
            python_bin,
            entry_path,
            cwd=working_dir,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=safe_env,
            start_new_session=not is_win,
        )

        async def _communicate_bounded() -> tuple[bytes, bytes]:
            if process.stdin is not None:
                try:
                    process.stdin.write(payload)
                    await process.stdin.drain()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    process.stdin.close()

            assert process.stdout is not None and process.stderr is not None
            out_task = asyncio.create_task(_read_bounded(process.stdout, max_output_bytes))
            err_task = asyncio.create_task(_read_bounded(process.stderr, max_output_bytes // 4))
            try:
                stdout_bytes, stderr_bytes = await asyncio.gather(out_task, err_task)
                await process.wait()
                return stdout_bytes, stderr_bytes
            except BaseException:
                out_task.cancel()
                err_task.cancel()
                await asyncio.gather(out_task, err_task, return_exceptions=True)
                raise

        try:
            stdout_data, stderr_data = await asyncio.wait_for(
                _communicate_bounded(),
                timeout=timeout,
            )
        except asyncio.CancelledError:
            await _kill_process_tree_async(process, is_win)
            raise
        except asyncio.TimeoutError:
            await _kill_process_tree_async(process, is_win)
            raise AppException(
                code=ErrorCode.SKILL_TIMEOUT,
                message=f"Skill 执行超时（超过 {timeout} 秒），已被安全熔断并强杀",
            )

        if process.returncode != 0:
            err_msg = stderr_data.decode("utf-8", errors="replace").strip()
            raise AppException(
                code=ErrorCode.SANDBOX_ERROR,
                message=f"Skill 执行错误 (退出码 {process.returncode}): {err_msg}",
                details={"returncode": process.returncode, "stderr": err_msg},
            )

        output_str = stdout_data.decode("utf-8", errors="replace").strip()
        if not output_str:
            return {}

        try:
            return json.loads(output_str)
        except json.JSONDecodeError:
            for line in reversed(output_str.splitlines()):
                line = line.strip()
                if line.startswith("{") and line.endswith("}"):
                    try:
                        return json.loads(line)
                    except json.JSONDecodeError:
                        continue
            return {"raw_output": output_str}
