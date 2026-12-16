import asyncio
import logging
import uuid
from typing import Any, Optional
from uuid import UUID

from core.config import settings
from core.exceptions import AppException, ErrorCode
from models.schemas.marketplace import PluginUploadDraft
from core.sqlite_db import (
    db_list_my_plugins,
    db_get_my_plugin_by_id,
    db_create_my_plugin,
    db_delete_my_plugin,
    run_db,
)

logger = logging.getLogger("genesis.repo.plugin")


class PluginRepository:
    """自研插件数据访问仓储（SQLite 物理持久化 + Supabase 可选云端双模同步）"""

    def __init__(self, client: Optional[Any] = None):
        self._client = client

    @property
    def client(self):
        if self._client is None and settings.has_active_supabase:
            try:
                from core.database import get_supabase_client

                self._client = get_supabase_client()
            except Exception:
                logger.warning("初始化 Supabase 客户端失败，已降级本地 SQLite", exc_info=True)
                self._client = None
        return self._client

    async def list_by_user(self, user_id: str) -> list[dict[str, Any]]:
        """获取用户自研插件列表"""
        items = await run_db(db_list_my_plugins, str(user_id))
        if items:
            return items

        if self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("my_plugins")
                    .select("*")
                    .eq("user_id", str(user_id))
                    .order("created_at", desc=True)
                    .execute()
                )
                if res.data:
                    for p in res.data:
                        await run_db(db_create_my_plugin, p)
                    return res.data
            except Exception:
                logger.warning("同步云端插件草稿列表失败", exc_info=True)
        return items

    async def get_by_id(self, user_id: str, plugin_id: UUID) -> Optional[dict[str, Any]]:
        """按 ID 查询插件草稿"""
        item = await run_db(db_get_my_plugin_by_id, str(user_id), str(plugin_id))
        if item:
            return item

        if self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("my_plugins")
                    .select("*")
                    .eq("id", str(plugin_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
                if res.data:
                    return await run_db(db_create_my_plugin, res.data[0])
            except Exception:
                logger.warning("拉取云端插件草稿 [%s] 失败", plugin_id, exc_info=True)
        return None

    async def create_draft(
        self, user_id: str, draft_in: PluginUploadDraft
    ) -> dict[str, Any]:
        """创建或更新自研插件草稿"""
        payload = {
            "id": str(uuid.uuid4()),
            "user_id": str(user_id),
            "name": draft_in.name,
            "manifest": draft_in.manifest,
            "storage_path": draft_in.storage_path,
            "status": "draft",
        }
        saved = await run_db(db_create_my_plugin, payload)

        if self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("my_plugins").insert(saved).execute()
                )
            except Exception:
                logger.warning("同步写入云端插件草稿 [%s] 失败", saved.get("id"), exc_info=True)
        return saved

    async def delete(self, user_id: str, plugin_id: UUID) -> bool:
        """删除插件草稿"""
        item = await self.get_by_id(user_id, plugin_id)
        if not item:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message="指定的插件草稿不存在",
            )
        deleted = await run_db(db_delete_my_plugin, str(user_id), str(plugin_id))

        if self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("my_plugins")
                    .delete()
                    .eq("id", str(plugin_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步删除云端插件草稿 [%s] 失败", plugin_id, exc_info=True)
        return deleted


plugin_repository = PluginRepository()

