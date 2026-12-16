import asyncio
import json
import logging
import re
from typing import Optional
from fastapi import (
    APIRouter,
    Depends,
    WebSocket,
    WebSocketDisconnect,
    HTTPException,
    status,
    Query,
)

from core.security import AuthenticatedUser, get_current_user, verify_ws_token
from models.schemas.terminal import (
    TerminalSessionInfo,
    TerminalCreateRequest,
    TerminalResizeRequest,
)
from services.terminal_manager import TerminalManager

logger = logging.getLogger("genesis.terminal.router")
router = APIRouter(prefix="/terminal", tags=["Terminal"])
_ANSI_ESCAPE_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")


@router.get(
    "/sessions/{session_id}/history",
    summary="获取指定终端会话最近输出历史（剥离 ANSI 转义序列）",
)
async def get_terminal_session_history(
    session_id: str,
    lines: int = Query(default=80, ge=1, le=500, description="返回最近行数"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = TerminalManager.get_instance()
    existing = manager.get_session(session_id)
    if not existing:
        return {
            "success": True,
            "session_id": session_id,
            "lines": [],
            "text": "",
            "total_lines": 0,
        }
    if not existing.owner_user_id or str(existing.owner_user_id) != str(user.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="无权访问其他用户的终端会话历史",
        )

    raw_text = existing.get_history_text() or ""
    clean_text = _ANSI_ESCAPE_RE.sub("", raw_text).replace("\r\n", "\n")
    all_lines = clean_text.splitlines()
    total_lines = len(all_lines)
    tail_lines = all_lines[-lines:] if total_lines > 0 else []
    return {
        "success": True,
        "session_id": session_id,
        "lines": tail_lines,
        "text": "\n".join(tail_lines),
        "total_lines": total_lines,
    }


@router.get(
    "/sessions",
    response_model=list[TerminalSessionInfo],
    summary="获取当前用户活动终端会话",
)
async def list_terminal_sessions(
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = TerminalManager.get_instance()
    return manager.list_sessions(owner_user_id=user.id)


@router.post(
    "/sessions",
    response_model=TerminalSessionInfo,
    status_code=status.HTTP_201_CREATED,
    summary="创建新终端会话",
)
async def create_terminal_session(
    body: TerminalCreateRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = TerminalManager.get_instance()
    try:
        session = manager.create_session(
            session_id=body.id,
            title=body.title,
            cwd=body.cwd,
            rows=body.rows,
            cols=body.cols,
            owner_user_id=user.id,
        )
    except PermissionError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        )
    return session.to_dict()


@router.delete(
    "/sessions/{session_id}",
    summary="销毁指定终端会话",
)
async def delete_terminal_session(
    session_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = TerminalManager.get_instance()
    existing = manager.get_session(session_id)
    if not existing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Terminal session {session_id} not found",
        )
    if not existing.owner_user_id or str(existing.owner_user_id) != str(user.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="无权销毁其他用户的终端会话",
        )
    success = manager.terminate_session(session_id, owner_user_id=user.id)
    if not success:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Terminal session {session_id} not found",
        )
    return {"message": "Session terminated successfully", "id": session_id}


@router.post(
    "/sessions/{session_id}/restart",
    response_model=TerminalSessionInfo,
    summary="重启指定终端会话",
)
async def restart_terminal_session(
    session_id: str,
    body: Optional[TerminalCreateRequest] = None,
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = TerminalManager.get_instance()
    existing = manager.get_session(session_id)
    if existing and (not existing.owner_user_id or str(existing.owner_user_id) != str(user.id)):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="无权重启其他用户的终端会话",
        )
    cwd = body.cwd if (body and body.cwd) else (existing.cwd if existing else None)
    title = body.title if (body and body.title) else (existing.title if existing else None)
    rows = body.rows if (body and body.rows) else (existing.rows if existing else 24)
    cols = body.cols if (body and body.cols) else (existing.cols if existing else 80)

    try:
        session = manager.restart_session(
            session_id=session_id,
            title=title,
            cwd=cwd,
            rows=rows,
            cols=cols,
            owner_user_id=user.id,
        )
    except PermissionError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        )
    return session.to_dict()


@router.websocket("/ws")
@router.websocket("/ws/{session_id}")
async def terminal_websocket(
    websocket: WebSocket,
    session_id: Optional[str] = None,
    cwd: Optional[str] = Query(default=None),
    rows: int = Query(default=24, ge=1, le=500),
    cols: int = Query(default=80, ge=1, le=1000),
    token: Optional[str] = Query(default=None),
):
    """
    双向终端流式 WebSocket 通道（强制 JWT 鉴权与租户会话归属校验）：
    - 优先读取 Authorization Header / Sec-WebSocket-Protocol (genesis-auth.<jwt>) / Cookie / 首帧 auth
    - 终端会话绑定 owner_user_id，严禁跨用户接管
    """
    try:
        user, subprotocol, already_accepted = await verify_ws_token(
            websocket,
            query_token=token,
            accept_for_first_frame_auth=True,
        )
    except Exception as exc:
        logger.warning("[TerminalWS] 鉴权失败: %s", exc)
        try:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        except Exception:
            pass
        return

    manager = TerminalManager.get_instance()
    target_sid = session_id or f"default_{user.id}"

    # 校验终端会话归属，阻断跨用户接管（Fail-Closed）
    existing = manager.get_session(target_sid)
    if existing and (not existing.owner_user_id or str(existing.owner_user_id) != str(user.id)):
        logger.warning(
            "[TerminalWS] 拒绝跨用户接管终端: user=%s target_sid=%s owner=%s",
            user.id,
            target_sid,
            existing.owner_user_id,
        )
        try:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        except Exception:
            pass
        return

    if not already_accepted:
        await websocket.accept(subprotocol=subprotocol)

    # 获取或创建归属当前用户的终端会话
    try:
        session = manager.get_or_create_session(
            session_id=target_sid,
            title=f"Terminal {target_sid[:6]}",
            cwd=cwd,
            rows=rows,
            cols=cols,
            owner_user_id=user.id,
        )
    except PermissionError:
        try:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        except Exception:
            pass
        return

    # 订阅会话广播流
    queue = session.subscribe()

    send_lock = asyncio.Lock()

    async def safe_send(msg: dict):
        try:
            async with send_lock:
                await websocket.send_text(json.dumps(msg))
        except (asyncio.CancelledError, WebSocketDisconnect):
            raise
        except Exception as e:
            logger.debug(f"[WS-Send] error: {e}")

    # 1. 立即回放历史缓存，还原终端屏幕 (分块发送，防止超大帧阻塞 UI 渲染)
    history_text = session.get_history_text()
    if history_text:
        CHUNK_SIZE = 64 * 1024
        for i in range(0, len(history_text), CHUNK_SIZE):
            await safe_send({"type": "output", "data": history_text[i : i + CHUNK_SIZE]})

    # 2. 启动双向收发协同任务
    async def send_to_client():
        try:
            while True:
                msg = await queue.get()
                await safe_send(msg)
        except (asyncio.CancelledError, WebSocketDisconnect):
            pass
        except Exception as e:
            logger.debug(f"[WS-Send] queue loop error: {e}")

    async def receive_from_client():
        try:
            while True:
                raw_text = await websocket.receive_text()
                try:
                    payload = json.loads(raw_text)
                    msg_type = payload.get("type")

                    # 动态获取最新 session 引用，即使被热重启也能准确寻址
                    curr_session = manager.get_session(target_sid) or session

                    if msg_type == "input":
                        data = payload.get("data", "")
                        curr_session.write(data)

                    elif msg_type == "resize":
                        r = payload.get("rows", 24)
                        c = payload.get("cols", 80)
                        curr_session.resize(r, c)

                    elif msg_type == "ping":
                        await safe_send({"type": "pong"})

                    elif msg_type == "auth":
                        # 忽略握手后重复发送的认证帧
                        continue

                except json.JSONDecodeError:
                    curr_session = manager.get_session(target_sid) or session
                    curr_session.write(raw_text)
        except (asyncio.CancelledError, WebSocketDisconnect):
            pass
        except Exception as e:
            logger.debug(f"[WS-Recv] receive loop error: {e}")

    send_task = asyncio.create_task(send_to_client())
    recv_task = asyncio.create_task(receive_from_client())

    try:
        # 任一任务结束即表示连接断开
        done, pending = await asyncio.wait(
            [send_task, recv_task],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for t in pending:
            t.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    finally:
        # 取消订阅，但注意：不销毁 session！后台常驻任务与 node 服务器继续运行！
        curr_session = manager.get_session(target_sid) or session
        curr_session.unsubscribe(queue)
        try:
            await websocket.close()
        except Exception:
            pass
