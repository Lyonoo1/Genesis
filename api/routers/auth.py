import hashlib
import hmac
import os
import secrets
import time
import uuid
from typing import Optional

import jwt
from fastapi import APIRouter, Depends, Header, status
from pydantic import BaseModel, Field

from core.config import settings
from core.exceptions import AppException, ErrorCode
from core.security import AuthenticatedUser, get_current_user
from core.sqlite_db import (
    db_count_users,
    db_create_user,
    db_get_user_by_account,
)

router = APIRouter(prefix="/auth", tags=["Authentication"])

SILENT_LOGIN_TTL_SECONDS = 60 * 60 * 12  # 桌面端静默登录签发短生命周期 (12 小时)
STANDARD_LOGIN_TTL_SECONDS = 60 * 60 * 24 * 7  # 常规登录 7 天有效期


class LoginRequest(BaseModel):
    account: str = Field(..., description="用户名或邮箱")
    password: str = Field(..., description="密码")


class RegisterRequest(BaseModel):
    account: str = Field(..., description="用户名或邮箱")
    password: str = Field(..., min_length=6, description="密码")


def _hash_password(password: str) -> str:
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
    return f"{salt.hex()}:{key.hex()}"


def _verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt_hex, key_hex = stored_hash.split(":", 1)
        salt = bytes.fromhex(salt_hex)
        key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
        return hmac.compare_digest(key.hex(), key_hex)
    except Exception:
        return False


def _create_jwt(
    user_id: str,
    email: Optional[str],
    username: str,
    ttl_seconds: int = STANDARD_LOGIN_TTL_SECONDS,
) -> str:
    now = int(time.time())
    payload = {
        "sub": str(user_id),
        "email": email or f"{username}@genesis.local",
        "user_metadata": {
            "name": username,
            "username": username,
        },
        "aud": "authenticated",
        "role": "authenticated",
        "iat": now,
        "exp": now + ttl_seconds,
    }
    return jwt.encode(payload, settings.JWT_SECRET, algorithm="HS256")


@router.post("/silent-login", summary="单机/桌面端静默免密登录")
async def silent_login(
    x_genesis_ipc_secret: Optional[str] = Header(
        default=None, alias="X-Genesis-IPC-Secret"
    ),
):
    """桌面端本地伴生模式下受 IPC 共享密钥保护的静默登录，公网 Web 模式一律返回 403"""
    expected_secret = (settings.GENESIS_IPC_SECRET or "").strip()
    provided_secret = (x_genesis_ipc_secret or "").strip()
    if (
        not settings.STANDALONE_MODE
        or not expected_secret
        or not provided_secret
        or not hmac.compare_digest(provided_secret, expected_secret)
    ):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="安全策略拦截：静默登录仅允许桌面端受信任本地进程使用",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    user_id = "00000000-0000-0000-0000-000000000001"
    account = "developer"
    email = "developer@genesis.local"
    user = db_get_user_by_account(account)
    if not user:
        # 仅桌面端首次自动初始化单机账户，使用不可预测的随机高熵密码哈希，无弱口令
        random_secret = secrets.token_hex(32)
        hashed = _hash_password(random_secret)
        user = db_create_user(user_id, account, email, hashed)

    token = _create_jwt(
        user_id, email, account, ttl_seconds=SILENT_LOGIN_TTL_SECONDS
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": SILENT_LOGIN_TTL_SECONDS,
        "user": {
            "id": user_id,
            "email": email,
            "name": account,
            "username": account,
        },
    }


@router.post("/login", summary="用户登录")
async def login(req: LoginRequest):
    account = req.account.strip()
    password = req.password

    # 1. 如果显式配置了 ADMIN_PASSWORD，使用恒定时间比对
    if settings.ADMIN_PASSWORD and hmac.compare_digest(password, settings.ADMIN_PASSWORD):
        user_id = "00000000-0000-0000-0000-000000000001"
        email = f"{account}@genesis.local" if "@" not in account else account
        token = _create_jwt(user_id, email, account)
        return {
            "access_token": token,
            "token_type": "bearer",
            "expires_in": STANDARD_LOGIN_TTL_SECONDS,
            "user": {
                "id": user_id,
                "email": email,
                "name": account,
                "username": account,
            },
        }

    # 2. 查询本地用户表
    user = db_get_user_by_account(account)

    # 3. 仅在单机模式下首次启动且无任何用户时，允许首位用户以合规密码初始化账号
    if not user and settings.STANDALONE_MODE and db_count_users() == 0 and len(password) >= 6:
        user_id = "00000000-0000-0000-0000-000000000001"
        email = account if "@" in account else f"{account}@genesis.local"
        hashed = _hash_password(password)
        user = db_create_user(user_id, account, email, hashed)

    if not user or not _verify_password(password, user["password_hash"]):
        raise AppException(
            code=ErrorCode.UNAUTHORIZED,
            message="账号或密码错误",
            status_code=status.HTTP_401_UNAUTHORIZED,
        )

    user_id = user["id"]
    email = user.get("email") or f"{user['username']}@genesis.local"
    token = _create_jwt(user_id, email, user["username"])

    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": STANDARD_LOGIN_TTL_SECONDS,
        "user": {
            "id": user_id,
            "email": email,
            "name": user["username"],
            "username": user["username"],
        },
    }


@router.post("/register", summary="用户注册")
async def register(req: RegisterRequest):
    account = req.account.strip()
    password = req.password

    existing = db_get_user_by_account(account)
    if existing:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="该用户名已被注册，请直接登录",
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    user_id = str(uuid.uuid4())
    # 如果是系统的第一个用户，直接赋予预设开发单机主 ID
    if db_count_users() == 0:
        user_id = "00000000-0000-0000-0000-000000000001"

    email = account if "@" in account else f"{account}@genesis.local"
    hashed = _hash_password(password)
    user = db_create_user(user_id, account, email, hashed)
    token = _create_jwt(user_id, email, account)

    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": 60 * 60 * 24 * 30,
        "user": {
            "id": user_id,
            "email": email,
            "name": account,
            "username": account,
        },
    }


@router.get("/me", summary="获取当前登录用户信息")
async def get_current_user_profile(
    user: AuthenticatedUser = Depends(get_current_user),
):
    return {
        "id": user.id,
        "email": user.email,
        "environment": settings.ENVIRONMENT,
        "standalone": settings.STANDALONE_MODE,
    }
