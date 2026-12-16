import asyncio
import logging
from fastapi import APIRouter, Depends, status
from pydantic import BaseModel, Field
from typing import Optional, Any

logger = logging.getLogger("genesis.router.models")
from core.config import settings
from core.crypto import encrypt_secret, is_masked_placeholder, mask_secret
from core.exceptions import AppException, ErrorCode
from core.security import get_current_user, AuthenticatedUser
from core.sqlite_db import db_list_models, db_upsert_model, db_delete_model
from core.ssrf_guard import validate_outbound_url

from services.agent_guard import (
    default_base_url_for_provider,
    extract_url_origin,
    infer_model_context_window,
)

router = APIRouter(prefix="/models", tags=["Model Configurations"])


class ModelConfigPayload(BaseModel):
    id: str
    name: str
    modelId: str
    provider: str = "openai"
    baseUrl: Optional[str] = ""
    apiKey: Optional[str] = ""
    isDefault: Optional[bool] = False
    temperature: Optional[float] = 0.7
    maxTokens: Optional[int] = 32768
    contextWindow: Optional[int] = None


def _sanitize_model_response(model_row: dict[str, Any]) -> dict[str, Any]:
    """剥离响应中的明文 apiKey，仅返回脱敏掩码 maskedApiKey 与 hasApiKey 标识"""
    plain_key = str(model_row.get("apiKey") or "").strip()
    sanitized = dict(model_row)
    sanitized["apiKey"] = ""
    sanitized["maskedApiKey"] = mask_secret(plain_key) if plain_key else ""
    sanitized["hasApiKey"] = bool(plain_key)
    return sanitized


@router.get("", summary="获取当前用户已保存的模型配置列表")
async def list_models(user: AuthenticatedUser = Depends(get_current_user)):
    models = db_list_models(user.id)
    result = []
    for m in models:
        m["contextWindow"] = infer_model_context_window(
            m.get("modelId"), m.get("contextWindow")
        )
        result.append(_sanitize_model_response(m))
    return result


@router.post("", summary="保存或更新模型配置")
async def save_model(
    payload: ModelConfigPayload,
    user: AuthenticatedUser = Depends(get_current_user),
):
    data = payload.model_dump()
    data["contextWindow"] = infer_model_context_window(
        data.get("modelId"), data.get("contextWindow")
    )

    # 1. 若填写了自定义 baseUrl，落库前执行统一 SSRF 校验，防止内网/元数据地址持久化
    cleaned_base = str(data.get("baseUrl") or "").strip()
    if cleaned_base:
        validate_outbound_url(cleaned_base, allow_localhost_if_configured=True)
        data["baseUrl"] = cleaned_base

    # 2. 若前端未重新填写 apiKey（或传了掩码），仅允许同源保留用户原有已存密钥；
    #    严禁修改 baseUrl 跨源后继续复用旧密钥（阻断 POST /api/models -> /completion 两步外泄链）
    raw_key = str(data.get("apiKey") or "").strip()
    if not raw_key or is_masked_placeholder(raw_key):
        existing_models = db_list_models(user.id)
        existing = next((m for m in existing_models if m["id"] == data["id"]), None)
        if existing and existing.get("apiKey"):
            old_base = (
                str(existing.get("baseUrl") or "").strip()
                or default_base_url_for_provider(existing.get("provider"))
            )
            new_base = cleaned_base or default_base_url_for_provider(data.get("provider"))
            old_origin = extract_url_origin(old_base)
            new_origin = extract_url_origin(new_base)
            if old_origin is None or new_origin is None or old_origin != new_origin:
                raise AppException(
                    code=ErrorCode.FORBIDDEN,
                    message="安全策略拦截：修改 API Base URL 域名后必须重新输入 API Key，禁止向新地址复用旧密钥",
                    status_code=status.HTTP_403_FORBIDDEN,
                )
            data["apiKey"] = existing["apiKey"]
        else:
            data["apiKey"] = ""

    saved = await asyncio.to_thread(db_upsert_model, user.id, data)

    # 仅在有效云端 Supabase 模式下同步，且上传加密密文而非明文
    if settings.has_active_supabase:
        try:
            from core.database import get_supabase_client

            supabase = get_supabase_client()
            await asyncio.to_thread(
                lambda: supabase.table("model_configs")
                .upsert(
                    {
                        "id": saved["id"],
                        "user_id": str(user.id),
                        "name": saved["name"],
                        "model_id": saved["modelId"],
                        "provider": saved["provider"],
                        "base_url": saved["baseUrl"],
                        "api_key": encrypt_secret(saved.get("apiKey") or ""),
                        "is_default": saved["isDefault"],
                        "temperature": saved["temperature"],
                        "max_tokens": saved["maxTokens"],
                        "context_window": saved["contextWindow"],
                        "created_at": saved["created_at"],
                        "updated_at": saved["updated_at"],
                    }
                )
                .execute()
            )
        except Exception:
            logger.warning("同步模型配置 [%s] 至云端失败", saved.get("id"), exc_info=True)

    return _sanitize_model_response(saved)


@router.delete("/{model_id}", summary="删除指定的模型配置")
async def delete_model(
    model_id: str,
    user: AuthenticatedUser = Depends(get_current_user),
):
    success = await asyncio.to_thread(db_delete_model, user.id, model_id)
    if settings.has_active_supabase:
        try:
            from core.database import get_supabase_client

            supabase = get_supabase_client()
            await asyncio.to_thread(
                lambda: supabase.table("model_configs")
                .delete()
                .eq("id", model_id)
                .eq("user_id", str(user.id))
                .execute()
            )
        except Exception:
            logger.warning("同步删除云端模型配置 [%s] 失败", model_id, exc_info=True)
    return {"success": success, "id": model_id}
