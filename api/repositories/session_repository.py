import asyncio
import logging
from datetime import datetime, timezone
from typing import Any, Optional
import uuid as uuid_mod
from supabase import Client

from core.database import get_supabase_client
from core.exceptions import AppException, ErrorCode
from core.config import settings
from core.sqlite_db import (
    db_list_sessions,
    db_get_session,
    db_upsert_session,
    db_bulk_upsert_sessions,
    db_delete_session,
    db_get_session_capabilities,
    db_upsert_session_capabilities,
    run_db,
)
from models.schemas.session import (
    SessionCreate,
    SessionUpdate,
    CapabilityItem,
)

logger = logging.getLogger("genesis.repo.session")


class SessionRepository:
    """会话与能力开关数据访问仓储（基于本地 SQLite 物理落地，兼备 Supabase 云端同步）"""

    def __init__(self, client: Optional[Client] = None):
        self._client = client

    @property
    def client(self) -> Optional[Client]:
        if self._client is None and settings.has_active_supabase:
            try:
                self._client = get_supabase_client()
            except Exception:
                logger.warning("初始化 Supabase 客户端失败，已降级本地 SQLite", exc_info=True)
                self._client = None
        return self._client

    async def list_by_user(self, user_id: str) -> list[dict[str, Any]]:
        """获取用户全部会话，置顶在前，更新时间倒序"""
        sessions = await run_db(db_list_sessions, str(user_id))
        if sessions:
            return sessions

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("sessions")
                    .select("*")
                    .eq("user_id", str(user_id))
                    .order("pinned", desc=True)
                    .order("updated_at", desc=True)
                    .execute()
                )
                if res.data:
                    await run_db(db_bulk_upsert_sessions, res.data)
                    return res.data
            except Exception:
                logger.warning("同步云端会话列表失败", exc_info=True)
        return sessions

    async def get_by_id(
        self, user_id: str, session_id: Any
    ) -> Optional[dict[str, Any]]:
        """根据 ID 获取单个属于该用户的会话"""
        sid = str(session_id)
        sess = await run_db(db_get_session, str(user_id), sid)
        if sess:
            return sess

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("sessions")
                    .select("*")
                    .eq("id", sid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
                if res.data:
                    return await run_db(db_upsert_session, res.data[0])
            except Exception:
                logger.warning("拉取云端会话 [%s] 失败", sid, exc_info=True)

        return None

    async def create(
        self, user_id: str, session_in: SessionCreate
    ) -> dict[str, Any]:
        """创建新会话"""
        sid = str(session_in.id) if session_in.id else str(uuid_mod.uuid4())
        now = datetime.now(timezone.utc).isoformat()
        payload = {
            "id": sid,
            "user_id": str(user_id),
            "title": session_in.title or "新对话",
            "pinned": False,
            "is_archived": False,
            "project_id": str(session_in.project_id) if session_in.project_id else None,
            "created_at": now,
            "updated_at": now,
        }
        saved = await run_db(db_upsert_session, payload)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("sessions").insert(payload).execute()
                )
            except Exception:
                logger.warning("同步创建云端会话 [%s] 失败", sid, exc_info=True)

        return saved

    async def update(
        self, user_id: str, session_id: Any, session_in: SessionUpdate
    ) -> dict[str, Any]:
        """更新会话标题或置顶状态"""
        sid = str(session_id)
        sess = await self.get_by_id(user_id, sid)
        if not sess:
            raise AppException(
                code=ErrorCode.SESSION_NOT_FOUND,
                message="目标会话不存在或无权操作",
                status_code=404,
            )

        now = datetime.now(timezone.utc).isoformat()
        if session_in.title is not None:
            sess["title"] = session_in.title
        if session_in.pinned is not None:
            sess["pinned"] = session_in.pinned
        if "project_id" in session_in.model_fields_set:
            sess["project_id"] = str(session_in.project_id) if session_in.project_id else None
        if session_in.is_archived is not None:
            sess["is_archived"] = session_in.is_archived
        sess["updated_at"] = now

        saved = await run_db(db_upsert_session, sess)

        if settings.has_active_supabase and self.client:
            try:
                update_data: dict[str, Any] = {"updated_at": now}
                if session_in.title is not None:
                    update_data["title"] = session_in.title
                if session_in.pinned is not None:
                    update_data["pinned"] = session_in.pinned
                if "project_id" in session_in.model_fields_set:
                    update_data["project_id"] = str(session_in.project_id) if session_in.project_id else None
                if session_in.is_archived is not None:
                    update_data["is_archived"] = session_in.is_archived
                await asyncio.to_thread(
                    lambda: self.client.table("sessions")
                    .update(update_data)
                    .eq("id", sid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步更新云端会话 [%s] 失败", sid, exc_info=True)

        return saved

    async def delete(self, user_id: str, session_id: Any) -> bool:
        """物理级联删除会话"""
        sid = str(session_id)
        deleted = await run_db(db_delete_session, str(user_id), sid)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("sessions")
                    .delete()
                    .eq("id", sid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步删除云端会话 [%s] 失败", sid, exc_info=True)

        return deleted or True

    async def get_capabilities(
        self, user_id: str, session_id: Any
    ) -> list[dict[str, Any]]:
        """获取当前会话的能力开关配置（优先 SQLite 持久化，可选 Supabase 同步）"""
        sid = str(session_id)
        session = await self.get_by_id(user_id, sid)
        if not session:
            raise AppException(
                code=ErrorCode.SESSION_NOT_FOUND,
                message="会话不存在或无权查看",
                status_code=404,
            )

        local_caps = await run_db(db_get_session_capabilities, sid)
        if local_caps:
            return local_caps

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("session_capabilities")
                    .select("*")
                    .eq("session_id", sid)
                    .execute()
                )
                if res.data:
                    return await run_db(db_upsert_session_capabilities, sid, res.data)
            except Exception:
                logger.warning("拉取云端 session_capabilities [%s] 失败", sid, exc_info=True)
        return local_caps

    async def update_capabilities(
        self,
        user_id: str,
        session_id: Any,
        capabilities: list[CapabilityItem],
    ) -> list[dict[str, Any]]:
        """批量更新会话能力开关配置（双模持久化）"""
        sid = str(session_id)
        session = await self.get_by_id(user_id, sid)
        if not session:
            raise AppException(
                code=ErrorCode.SESSION_NOT_FOUND,
                message="会话不存在或无权配置",
                status_code=404,
            )

        if not capabilities:
            return []

        records = [
            {
                "session_id": sid,
                "capability_type": item.capability_type,
                "capability_id": str(item.capability_id),
                "enabled": item.enabled,
            }
            for item in capabilities
        ]

        saved = await run_db(db_upsert_session_capabilities, sid, records)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("session_capabilities")
                    .upsert(records, on_conflict="session_id,capability_type,capability_id")
                    .execute()
                )
            except Exception:
                logger.warning("同步写入云端 session_capabilities [%s] 失败", sid, exc_info=True)
        return saved

