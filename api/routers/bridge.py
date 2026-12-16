import asyncio
import json
import logging
from typing import Optional
from fastapi import (
    APIRouter,
    Depends,
    Query,
    WebSocket,
    WebSocketDisconnect,
    status,
)

from core.security import get_current_user, AuthenticatedUser
from services.bridge_manager import BridgeManager

logger = logging.getLogger("genesis.bridge.router")
router = APIRouter(prefix="/bridge", tags=["Local Bridge Tunnel"])


@router.websocket("/ws")
async def bridge_websocket_tunnel(
    websocket: WebSocket,
    token: Optional[str] = Query(default=None),
):
    """本地 Bridge 反向 WebSocket 隧道入口：
    支持通过首帧 bridge_hello.token（推荐）或握手 Header/Query 完成 JWT 鉴权后绑定当前用户。
    """
    from core.security import _extract_ws_handshake_token, verify_jwt_token

    handshake_token, subprotocol = _extract_ws_handshake_token(
        websocket, query_token=token
    )
    user: Optional[AuthenticatedUser] = None
    if handshake_token:
        try:
            user = verify_jwt_token(handshake_token)
        except Exception as e:
            logger.warning("本地 Bridge 握手鉴权失败: %s", e)
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            return

    await websocket.accept(subprotocol=subprotocol)
    manager = BridgeManager.get_instance()
    registered_uid: Optional[str] = None

    try:
        # 等待本地客户端发送握手首帧 Hello Handshake（可携带一次性/短生命周期 token）
        raw_hello = await asyncio.wait_for(websocket.receive_text(), timeout=10.0)
        hello_data = json.loads(raw_hello)
        if not isinstance(hello_data, dict) or hello_data.get("type") != "bridge_hello":
            await websocket.close(code=status.WS_1003_UNSUPPORTED_DATA)
            return

        if user is None:
            frame_token = str(hello_data.get("token") or "").strip()
            if not frame_token:
                await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                return
            try:
                user = verify_jwt_token(frame_token)
            except Exception as e:
                logger.warning("本地 Bridge 首帧鉴权失败: %s", e)
                await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                return

        registered_uid = str(user.id)
        meta = hello_data.get("metadata", {})
        prev_ws = manager.register(user_id=registered_uid, ws=websocket, metadata=meta)
        if prev_ws is not None:
            try:
                await prev_ws.close(code=1000, reason="replaced by new bridge connection")
            except Exception:
                pass

        # 回送握手确认
        await websocket.send_text(
            json.dumps({
                "type": "bridge_ready",
                "user_id": registered_uid,
                "message": "Genesis 云端网关已成功建立本地 Bridge 隧道连接",
            })
        )

        # 持续监听本地客户端传回的 RPC 执行结果与心跳
        while True:
            text = await websocket.receive_text()
            reply = manager.handle_incoming_message(registered_uid, text)
            if reply is not None:
                await websocket.send_text(json.dumps(reply))

    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    except Exception as e:
        logger.error("本地 Bridge 隧道会话异常中断: %s", e)
    finally:
        if registered_uid:
            manager.unregister(registered_uid, ws=websocket)
        try:
            await websocket.close()
        except Exception:
            pass


@router.get(
    "/status",
    summary="查询当前登录用户的本地 Bridge 节点连接状态",
)
async def get_bridge_status(
    user: AuthenticatedUser = Depends(get_current_user),
):
    manager = BridgeManager.get_instance()
    uid = str(user.id)
    connected = manager.is_connected(uid)
    meta = manager.get_metadata(uid) if connected else None

    return {
        "connected": connected,
        "metadata": meta,
    }
