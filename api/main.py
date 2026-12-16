from fastapi import FastAPI, Request, status, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.exceptions import RequestValidationError
from pathlib import Path
from typing import Optional
import os
import sys

from core.config import settings
from core.exceptions import AppException, ErrorCode
from core.security import get_current_user, AuthenticatedUser
from fastapi import Depends
from routers.sessions import router as sessions_router
from routers.projects import router as projects_router
from routers.mcp import router as mcp_router
from routers.skills import router as skills_router
from routers.chat import router as chat_router
from routers.marketplace import router as marketplace_router
from routers.usage import router as usage_router
from routers.models import router as models_router
from routers.terminal import router as terminal_router
from routers.preview import router as preview_router
from routers.auth import router as auth_router
from routers.workspace import router as workspace_router
from routers.permission_rules import router as permission_rules_router
from contextlib import asynccontextmanager
from routers.bridge import router as bridge_router
from routers.db_viewer import router as db_viewer_router
from core.sqlite_db import init_sqlite_db

import services.multi_agent_mesh  # noqa: F401 - 注册异步多代理网格内置工具
import services.pty_tool_bridge  # noqa: F401 - 注册交互式 PTY 终端桥接内置工具

# 初始化本地持久化 SQLite 数据库体系
init_sqlite_db()


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    from services.terminal_manager import TerminalManager
    TerminalManager.get_instance().cleanup_all()
    from services.multi_agent_mesh import multi_agent_mesh
    multi_agent_mesh.cleanup_all()
    from services.workspace_tool_executor import WorkspaceToolExecutor
    WorkspaceToolExecutor.cleanup_all()
    from services.llm_adapter import llm_adapter
    await llm_adapter.aclose()


is_dev = settings.ENVIRONMENT == "development"

app = FastAPI(
    title="Genesis AI 智能体工作台 Core API",
    version="0.1.0",
    docs_url="/docs" if is_dev else None,
    redoc_url="/redoc" if is_dev else None,
    lifespan=lifespan,
)

# 挂载业务路由
app.include_router(sessions_router, prefix="/api")
app.include_router(projects_router, prefix="/api")
app.include_router(mcp_router, prefix="/api")
app.include_router(skills_router, prefix="/api")
app.include_router(chat_router, prefix="/api")
app.include_router(marketplace_router, prefix="/api")
app.include_router(usage_router, prefix="/api")
app.include_router(models_router, prefix="/api")
app.include_router(terminal_router, prefix="/api")
app.include_router(bridge_router, prefix="/api")
app.include_router(auth_router, prefix="/api")
app.include_router(preview_router, prefix="/api")
app.include_router(preview_router)
app.include_router(workspace_router, prefix="/api")
app.include_router(permission_rules_router, prefix="/api")

# 仅开发环境且显式开启 ENABLE_DB_VIEWER 时挂载 /db 控制台
if is_dev and settings.ENABLE_DB_VIEWER:
    app.include_router(db_viewer_router)


# CORS 配置：基于 ALLOWED_ORIGINS 精确白名单，彻底移除硬编码公网 IP/域名正则
origins: list[str] = []
if settings.ALLOWED_ORIGINS:
    for item in settings.ALLOWED_ORIGINS.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned and cleaned not in origins:
            origins.append(cleaned)
if settings.FRONTEND_URL:
    cleaned_fe = settings.FRONTEND_URL.strip().rstrip("/")
    if cleaned_fe and cleaned_fe not in origins:
        origins.append(cleaned_fe)
if is_dev or settings.STANDALONE_MODE:
    for local_origin in ("http://localhost:3000", "http://127.0.0.1:3000"):
        if local_origin not in origins:
            origins.append(local_origin)

cors_kwargs = {
    "allow_origins": origins,
    "allow_credentials": True,
    "allow_methods": ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    "allow_headers": [
        "Authorization",
        "Content-Type",
        "X-Genesis-IPC-Secret",
        "X-Requested-With",
        "Accept",
    ],
}
if is_dev or settings.STANDALONE_MODE:
    cors_kwargs["allow_origin_regex"] = r"^http://(localhost|127\.0\.0\.1)(:\d+)?$"

app.add_middleware(CORSMiddleware, **cors_kwargs)


# 全局业务异常拦截器
@app.exception_handler(AppException)
async def app_exception_handler(request: Request, exc: AppException):
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "error": {
                "code": exc.code.value,
                "message": exc.message,
                "details": exc.details,
            }
        },
    )


# 请求参数校验异常拦截器
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={
            "error": {
                "code": ErrorCode.VALIDATION_ERROR.value,
                "message": "请求参数校验失败",
                "details": exc.errors(),
            }
        },
    )


# 未捕获系统异常拦截器
@app.exception_handler(Exception)
async def generic_exception_handler(request: Request, exc: Exception):
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={
            "error": {
                "code": ErrorCode.INTERNAL_SERVER_ERROR.value,
                "message": "服务器内部未知错误",
                "details": str(exc) if settings.ENVIRONMENT == "development" else None,
            }
        },
    )


# 1. 存活健康探针
@app.get("/api/health", tags=["System"])
async def health_check():
    return {
        "status": "ok",
        "service": "genesis-core-api",
        "version": "0.1.0",
        "environment": settings.ENVIRONMENT,
    }


def _start_parent_watchdog():
    """监听父级 Electron 进程，父进程退出时主动自我销毁，防止僵尸孤儿进程残留"""
    parent_pid_str = os.environ.get("PARENT_PID")
    if not parent_pid_str:
        return
    try:
        parent_pid = int(parent_pid_str)
    except ValueError:
        return

    import signal
    import threading
    import time

    def watchdog():
        while True:
            time.sleep(2)
            try:
                if sys.platform == "win32":
                    import ctypes
                    SYNCHRONIZE = 0x00100000
                    handle = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, parent_pid)
                    if not handle:
                        break
                    WAIT_TIMEOUT = 0x00000102
                    res = ctypes.windll.kernel32.WaitForSingleObject(handle, 0)
                    ctypes.windll.kernel32.CloseHandle(handle)
                    if res != WAIT_TIMEOUT:
                        break
                else:
                    os.kill(parent_pid, 0)
            except Exception:
                break

        # 优先触发优雅退出（让 FastAPI lifespan 清理 PTY / 后台进程与 SQLite WAL），超时 3s 后保底硬退
        try:
            if sys.platform != "win32":
                os.kill(os.getpid(), signal.SIGTERM)
                time.sleep(3.0)
            else:
                from services.terminal_manager import TerminalManager
                from services.multi_agent_mesh import multi_agent_mesh
                from services.workspace_tool_executor import WorkspaceToolExecutor

                TerminalManager.get_instance().cleanup_all()
                multi_agent_mesh.cleanup_all()
                WorkspaceToolExecutor.cleanup_all()
        except Exception:
            pass
        os._exit(0)

    t = threading.Thread(target=watchdog, daemon=True, name="ParentWatchdog")
    t.start()


_start_parent_watchdog()


# 获取前端静态资源目录路径 (兼容 PyInstaller 打包后的 _MEIPASS 目录与普通运行目录)
def get_web_dist_path() -> Path:
    env_dist = os.environ.get("WEB_DIST_PATH")
    if env_dist and Path(env_dist).is_dir():
        return Path(env_dist)
    if hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "web_dist"
    return Path(__file__).resolve().parent.parent / "web" / "out"


web_dist = get_web_dist_path()
if web_dist.exists() and (web_dist / "_next").exists():
    app.mount("/_next", StaticFiles(directory=str(web_dist / "_next")), name="next_assets")


def _safe_dist_file(dist_resolved: Path, candidate: Path) -> Optional[Path]:
    """确保静态文件严格位于 dist 目录内，阻断路径穿越与 symlink 逃逸"""
    try:
        resolved = candidate.resolve()
        if resolved.is_relative_to(dist_resolved) and resolved.is_file():
            return resolved
    except (OSError, ValueError):
        return None
    return None


@app.get("/{full_path:path}", include_in_schema=False)
async def serve_spa(full_path: str):
    if full_path.startswith(("api", "docs", "redoc", "openapi.json", "preview", "db")):
        raise HTTPException(status_code=404, detail="Not Found")
    dist = get_web_dist_path().resolve()
    index_file = _safe_dist_file(dist, dist / "index.html")
    if not index_file:
        raise HTTPException(status_code=404, detail="Frontend static dist not found")

    if full_path:
        # 阻断路径穿越段与空字节
        if "\x00" in full_path or ".." in Path(full_path).parts:
            raise HTTPException(status_code=403, detail="Forbidden path")

        target = _safe_dist_file(dist, dist / full_path)
        if target:
            return FileResponse(target)

        html_target = _safe_dist_file(dist, dist / f"{full_path}.html")
        if html_target:
            return FileResponse(html_target)

        index_target = _safe_dist_file(dist, dist / full_path / "index.html")
        if index_target:
            return FileResponse(index_target)

        if full_path.startswith("chat/"):
            chat_default = _safe_dist_file(dist, dist / "chat" / "default.html")
            if chat_default:
                return FileResponse(chat_default)

    return FileResponse(index_file)


if __name__ == "__main__":
    import uvicorn

    is_frozen = getattr(sys, "frozen", False) or hasattr(sys, "_MEIPASS")
    if is_frozen:
        uvicorn.run(app, host="127.0.0.1", port=settings.PORT, reload=False)
    else:
        uvicorn.run(
            "main:app",
            host=settings.HOST,
            port=settings.PORT,
            reload=(settings.ENVIRONMENT == "development"),
        )
