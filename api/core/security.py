import asyncio
import json
from typing import Optional
from urllib.parse import unquote

import jwt
from fastapi import Cookie, Header, WebSocket, status
from jwt import PyJWKClient

from core.config import settings
from core.exceptions import AppException, ErrorCode


class AuthenticatedUser:
    def __init__(self, user_id: str, email: Optional[str] = None):
        self.id = user_id
        self.email = email


_jwks_client: Optional[PyJWKClient] = None


def get_jwks_client() -> Optional[PyJWKClient]:
    global _jwks_client
    if (
        _jwks_client is None
        and settings.SUPABASE_URL
        and "placeholder" not in settings.SUPABASE_URL
        and "your-project" not in settings.SUPABASE_URL
    ):
        jwks_url = f"{settings.SUPABASE_URL.rstrip('/')}/auth/v1/.well-known/jwks.json"
        try:
            _jwks_client = PyJWKClient(jwks_url, cache_jwk_set=True, lifespan=3600)
        except Exception:
            _jwks_client = None
    return _jwks_client


def verify_jwt_token(token: str) -> AuthenticatedUser:
    """严格校验 JWT 签名与有效期（仅接受配置的 HS256 密钥或 Supabase JWKS ES256）"""
    clean_token = (token or "").strip()
    if not clean_token or len(clean_token.split(".")) != 3:
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="JWT 凭证结构非法",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )

    try:
        unverified_header = jwt.get_unverified_header(clean_token)
        alg = unverified_header.get("alg", "")
        payload = None

        if alg == "ES256":
            jwks = get_jwks_client()
            if jwks:
                signing_key = jwks.get_signing_key_from_jwt(clean_token)
                payload = jwt.decode(
                    clean_token,
                    signing_key.key,
                    algorithms=["ES256"],
                    audience="authenticated",
                    options={"verify_exp": True},
                )
        elif alg == "HS256":
            # 1. 优先尝试使用本地 JWT_SECRET 验签
            if settings.JWT_SECRET:
                try:
                    payload = jwt.decode(
                        clean_token,
                        settings.JWT_SECRET,
                        algorithms=["HS256"],
                        options={"verify_exp": True, "verify_aud": False},
                    )
                except jwt.ExpiredSignatureError:
                    raise
                except Exception:
                    payload = None

            # 2. 备选尝试 Supabase JWT 签名验签 (混合云模式)
            if (
                payload is None
                and settings.SUPABASE_JWT_SECRET
                and "placeholder" not in settings.SUPABASE_JWT_SECRET
            ):
                try:
                    payload = jwt.decode(
                        clean_token,
                        settings.SUPABASE_JWT_SECRET,
                        algorithms=["HS256"],
                        audience="authenticated",
                        options={"verify_exp": True},
                    )
                except jwt.ExpiredSignatureError:
                    raise
                except Exception:
                    payload = None

        if payload is None:
            raise AppException(
                code=ErrorCode.UNAUTHORIZED,
                message="JWT 凭证校验失效或被篡改",
                status_code=status.HTTP_401_UNAUTHORIZED,
            )

        user_id = payload.get("sub")
        if not user_id:
            raise AppException(
                code=ErrorCode.UNAUTHORIZED,
                message="JWT 凭证缺少用户标识 (sub)",
                status_code=status.HTTP_401_UNAUTHORIZED,
            )

        return AuthenticatedUser(
            user_id=str(user_id),
            email=payload.get("email"),
        )
    except jwt.ExpiredSignatureError:
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="认证凭证已过期，请重新登录",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )
    except AppException:
        raise
    except Exception:
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="JWT 凭证校验失效或被篡改",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )


async def get_current_user(
    authorization: Optional[str] = Header(default=None),
) -> AuthenticatedUser:
    """提取并严格校验 Bearer JWT Token，注入当前登录用户实体"""
    if not authorization or not authorization.startswith("Bearer "):
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="未提供有效的认证凭证 (Bearer Token)",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )

    token = authorization.split(" ", 1)[1].strip()
    return verify_jwt_token(token)


async def get_current_user_or_cookie(
    authorization: Optional[str] = Header(default=None),
    genesis_auth_token: Optional[str] = Cookie(default=None),
) -> AuthenticatedUser:
    """支持 Bearer Header 或同源 Cookie 鉴权（供浏览器 iframe 预览静态资源等无法自定义 Header 的场景）"""
    if authorization and authorization.startswith("Bearer "):
        token = authorization.split(" ", 1)[1].strip()
        return verify_jwt_token(token)
    if genesis_auth_token:
        return verify_jwt_token(unquote(genesis_auth_token))
    raise AppException(
        code=ErrorCode.UNAUTHORIZED,
        message="未提供有效的认证凭证",
        status_code=status.HTTP_401_UNAUTHORIZED,
    )


def _extract_ws_handshake_token(
    websocket: WebSocket, query_token: Optional[str] = None
) -> tuple[Optional[str], Optional[str]]:
    """从 WebSocket 握手请求中提取凭证，返回 (token, matched_subprotocol)。

    提取优先级：
    1. Authorization: Bearer <token>
    2. Sec-WebSocket-Protocol 子协议中的 genesis-auth.<token>
    3. 同源 Cookie genesis_auth_token
    4. 兼容降级：URL query ?token=...
    """
    token, subprotocol, _ = _extract_ws_handshake_token_with_source(
        websocket, query_token=query_token
    )
    return token, subprotocol


def _extract_ws_handshake_token_with_source(
    websocket: WebSocket, query_token: Optional[str] = None
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """返回 (token, matched_subprotocol, source)"""
    auth_header = websocket.headers.get("authorization") or ""
    if auth_header.startswith("Bearer "):
        return auth_header.split(" ", 1)[1].strip(), None, "header"

    raw_protocols = websocket.headers.get("sec-websocket-protocol") or ""
    for proto in [p.strip() for p in raw_protocols.split(",") if p.strip()]:
        if proto.startswith("genesis-auth."):
            return proto[len("genesis-auth.") :].strip(), proto, "subprotocol"

    cookie_token = websocket.cookies.get("genesis_auth_token")
    if cookie_token:
        return unquote(cookie_token).strip(), None, "cookie"

    if query_token:
        return query_token.strip(), None, "query"

    return None, None, None


async def verify_ws_token(
    websocket: WebSocket,
    query_token: Optional[str] = None,
    *,
    accept_for_first_frame_auth: bool = False,
    first_frame_timeout: float = 5.0,
) -> tuple[AuthenticatedUser, Optional[str], bool]:
    """统一 WebSocket 鉴权入口。

    返回 (AuthenticatedUser, accepted_subprotocol, already_accepted)。
    若握手头/子协议/Cookie 均未提供有效 token 且 accept_for_first_frame_auth=True，
    则先 accept 并在限时内等待首帧 `{"type": "auth", "token": "..."}`。
    当浏览器自动携带的隐式 Cookie 过期/失效时，同样允许回退至首帧 auth 使用前端最新 Token 认证。
    鉴权失败将抛出 AppException(401)。
    """
    token, subprotocol, source = _extract_ws_handshake_token_with_source(
        websocket, query_token=query_token
    )
    if token:
        try:
            user = verify_jwt_token(token)
            return user, subprotocol, False
        except AppException:
            # 显式传入的 Header / 子协议 / Query 凭证无效时直接拒绝；
            # 仅当来源为浏览器自动携带的隐式 Cookie 且允许首帧认证时，回退等待首帧 auth
            if not (source == "cookie" and accept_for_first_frame_auth):
                raise

    if not accept_for_first_frame_auth:
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="WebSocket 连接缺少有效认证凭证",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )

    await websocket.accept()
    try:
        raw_msg = await asyncio.wait_for(
            websocket.receive_text(), timeout=first_frame_timeout
        )
        data = json.loads(raw_msg)
        if not isinstance(data, dict) or data.get("type") != "auth":
            raise AppException(
                code=ErrorCode.UNAUTHORIZED,
                message="WebSocket 首帧认证协议非法",
                status_code=status.HTTP_401_UNAUTHORIZED,
            )
        frame_token = str(data.get("token") or "").strip()
        user = verify_jwt_token(frame_token)
        return user, None, True
    except AppException:
        raise
    except Exception:
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="WebSocket 首帧认证超时或失败",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )
