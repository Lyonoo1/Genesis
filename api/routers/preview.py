import os
from pathlib import Path
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import HTMLResponse, FileResponse

from core.security import AuthenticatedUser, get_current_user_or_cookie
from core.workspace_guard import (
    get_isolated_sandbox_workspace,
    is_forbidden_workspace_path,
    is_sandbox_root_path,
)
from services.chat_service import chat_service
from services.preview_service import inject_preview_bridge
from services.terminal_manager import get_default_workspace
from services.workspace_tool_executor import WorkspaceToolExecutor

router = APIRouter(prefix="/preview", tags=["Workspace Preview Bridge"])


async def _resolve_authorized_workspace_root(
    user_id: str,
    session_id: Optional[str] = None,
    project_id: Optional[str] = None,
) -> str:
    """仅由服务端根据已认证用户的 session_id/project_id 解析合法工作区根目录，彻底拒绝客户端任意路径覆写"""
    ws_root = await chat_service.resolve_workspace_root(
        user_id=user_id,
        session_id=session_id,
        project_id=project_id,
    )
    if ws_root.startswith("bridge://") or is_forbidden_workspace_path(ws_root):
        return get_default_workspace(user_id=user_id)
    if is_sandbox_root_path(ws_root):
        return get_isolated_sandbox_workspace(user_id=user_id, base_dir=ws_root)
    return os.path.abspath(ws_root)


def _ensure_within_root(ws_root: str, target: Path) -> Path:
    root = Path(ws_root).resolve()
    resolved = target.resolve()
    if not (resolved == root or resolved.is_relative_to(root)):
        raise PermissionError(f"目标路径超出工作区范围: {target}")
    return resolved


def _resolve_target_file(ws_root: str, path: str, user_id: str) -> Path:
    # 1. 直接尝试从 ws_root 解析
    candidate: Optional[Path] = None
    try:
        candidate = _ensure_within_root(
            ws_root, WorkspaceToolExecutor.resolve_safe_path(ws_root, path)
        )
        if candidate.exists():
            return candidate
    except PermissionError:
        raise
    except Exception:
        candidate = None

    # 2. 如果包含首段 session_id (例如 uuid/index.html 或 sess-1/style.css)
    if "/" in path:
        first_segment, remaining = path.split("/", 1)
        try:
            sub_candidate = _ensure_within_root(
                ws_root, WorkspaceToolExecutor.resolve_safe_path(ws_root, remaining)
            )
            if sub_candidate.exists():
                return sub_candidate
        except PermissionError:
            raise
        except Exception:
            pass

        # 仅查归属当前用户的会话关联项目目录（严禁跨用户查表）
        try:
            from core.sqlite_db import get_db_connection

            with get_db_connection() as conn:
                cursor = conn.cursor()
                cursor.execute(
                    "SELECT project_id FROM sessions WHERE id = ? AND user_id = ?",
                    (first_segment, str(user_id)),
                )
                row = cursor.fetchone()
                if row and row[0]:
                    proj_id = row[0]
                    cursor.execute(
                        "SELECT name, folder_path FROM projects WHERE id = ? AND user_id = ?",
                        (proj_id, str(user_id)),
                    )
                    p_row = cursor.fetchone()
                    if p_row:
                        folder_path = p_row["folder_path"]
                        if (
                            folder_path
                            and os.path.isdir(folder_path)
                            and not is_forbidden_workspace_path(folder_path)
                        ):
                            c_target = _ensure_within_root(
                                folder_path,
                                WorkspaceToolExecutor.resolve_safe_path(
                                    folder_path, remaining
                                ),
                            )
                            if c_target.exists():
                                return c_target
                        if p_row["name"]:
                            candidate_dir = _ensure_within_root(
                                ws_root, Path(ws_root) / p_row["name"]
                            )
                            if candidate_dir.is_dir():
                                c_target = _ensure_within_root(
                                    str(candidate_dir),
                                    WorkspaceToolExecutor.resolve_safe_path(
                                        str(candidate_dir), remaining
                                    ),
                                )
                                if c_target.exists():
                                    return c_target
        except PermissionError:
            raise
        except Exception:
            pass

    if candidate is not None:
        return candidate
    return _ensure_within_root(
        ws_root, WorkspaceToolExecutor.resolve_safe_path(ws_root, path)
    )


@router.get(
    "",
    summary="工作区预览根路由默认 index.html",
    include_in_schema=False,
)
@router.get(
    "/",
    summary="工作区预览根路由默认 index.html",
    include_in_schema=False,
)
@router.get(
    "/{file_path:path}",
    summary="工作区静态页面与资源预览代理路由（强制鉴权 + 服务端项目解析 + 探针注入）",
)
async def preview_workspace_file(
    file_path: str = "",
    project_id: Optional[str] = Query(default=None, description="项目 ID（服务端查库解析工作区）"),
    session_id: Optional[str] = Query(default=None, description="会话 ID（服务端查库解析工作区）"),
    user: AuthenticatedUser = Depends(get_current_user_or_cookie),
):
    clean_path = (file_path or "").split("?")[0].split("#")[0].strip("/")
    if not clean_path:
        clean_path = "index.html"

    # 若未显式传 session_id 且首段可能是 session_id，检查该会话是否属于当前用户以解析项目工作区
    effective_session_id = session_id
    if not effective_session_id and "/" in clean_path:
        first_seg = clean_path.split("/", 1)[0]
        from core.sqlite_db import db_get_session

        if db_get_session(user.id, first_seg):
            effective_session_id = first_seg

    ws_root = await _resolve_authorized_workspace_root(
        user_id=user.id,
        session_id=effective_session_id,
        project_id=project_id,
    )
    try:
        target = _resolve_target_file(ws_root, clean_path, user_id=user.id)
    except PermissionError as e:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"禁止越权访问工作区外部路径: {e}",
        )

    if not target.exists():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"预览文件未找到: {file_path}",
        )

    # 若请求的是目录，自动寻找子目录下的 index.html 并再次验证仍在工作区内
    if target.is_dir():
        candidate = target / "index.html"
        try:
            candidate = _ensure_within_root(ws_root, candidate)
        except PermissionError as e:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"禁止越权访问工作区外部路径: {e}",
            )
        if candidate.exists():
            target = candidate
        else:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"目录缺少 index.html 入口: {file_path}",
            )

    # 若为 HTML 文件，自动注入 genesis-preview-bridge 探针脚本
    if target.suffix.lower() in (".html", ".htm"):
        raw_html = target.read_text(encoding="utf-8", errors="replace")
        injected_html = inject_preview_bridge(raw_html)
        return HTMLResponse(
            content=injected_html,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )

    # 其他静态资源 (JS/CSS/图片/字体等) 原样流式返回
    return FileResponse(
        str(target),
        headers={"Cache-Control": "public, max-age=60"},
    )
