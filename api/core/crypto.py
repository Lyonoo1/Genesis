import base64
import hashlib
import logging
from typing import Optional

from cryptography.fernet import Fernet, InvalidToken

from core.config import settings

logger = logging.getLogger("genesis.crypto")

ENCRYPTED_PREFIX = "enc::v1::"


def _derive_fernet_key() -> bytes:
    """基于配置的 JWT_SECRET 派生独立的 Fernet 对称加密密钥（带域分离盐）"""
    secret = (settings.JWT_SECRET or "").encode("utf-8")
    digest = hashlib.sha256(b"genesis-model-api-key-v1::" + secret).digest()
    return base64.urlsafe_b64encode(digest)


def _get_fernet() -> Fernet:
    return Fernet(_derive_fernet_key())


def encrypt_secret(plaintext: Optional[str]) -> str:
    """使用 Fernet 加密敏感密钥并返回带版本前缀的密文"""
    raw = (plaintext or "").strip()
    if not raw:
        return ""
    if raw.startswith(ENCRYPTED_PREFIX):
        return raw
    token = _get_fernet().encrypt(raw.encode("utf-8")).decode("ascii")
    return f"{ENCRYPTED_PREFIX}{token}"


def decrypt_secret(value: Optional[str]) -> str:
    """解密敏感密钥；兼容历史未加密明文记录"""
    raw = (value or "").strip()
    if not raw:
        return ""
    if not raw.startswith(ENCRYPTED_PREFIX):
        return raw
    cipher_text = raw[len(ENCRYPTED_PREFIX) :]
    try:
        return _get_fernet().decrypt(cipher_text.encode("ascii")).decode("utf-8")
    except InvalidToken:
        logger.warning("敏感字段 Fernet 解密失败（可能密钥已轮换）")
        return ""
    except Exception as exc:
        logger.warning("敏感字段解密异常: %s", exc)
        return ""


def mask_secret(plaintext: Optional[str]) -> str:
    """生成用于前端展示的脱敏掩码（例如 sk-****abcd）"""
    raw = (plaintext or "").strip()
    if not raw:
        return ""
    if raw.startswith(ENCRYPTED_PREFIX):
        raw = decrypt_secret(raw)
        if not raw:
            return "****"
    if len(raw) <= 8:
        return "****"
    prefix = raw[:3] if raw[:3].isascii() else ""
    suffix = raw[-4:]
    return f"{prefix}****{suffix}"


def is_masked_placeholder(value: Optional[str]) -> bool:
    """检测输入是否为前端展示用的脱敏占位符，防止误把掩码覆盖回数据库"""
    raw = (value or "").strip()
    return bool(raw and "****" in raw)
