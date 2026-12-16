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
    db_list_projects,
    db_get_project,
    db_upsert_project,
    db_bulk_upsert_projects,
    db_delete_project,
    run_db,
)
from models.schemas.project import ProjectCreate, ProjectUpdate

logger = logging.getLogger("genesis.repo.project")


class ProjectRepository:
    """项目数据访问仓储（基于本地 SQLite 物理落地，兼备 Supabase 云端同步）"""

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
        """获取用户全部项目，按创建时间倒序"""
        projects = await run_db(db_list_projects, str(user_id))
        if projects:
            return projects

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("projects")
                    .select("*")
                    .eq("user_id", str(user_id))
                    .order("created_at", desc=True)
                    .execute()
                )
                if res.data:
                    await run_db(db_bulk_upsert_projects, res.data)
                    return res.data
            except Exception:
                logger.warning("同步云端项目列表失败", exc_info=True)
        return projects

    async def get_by_id(
        self, user_id: str, project_id: str
    ) -> Optional[dict[str, Any]]:
        pid = str(project_id)
        proj = await run_db(db_get_project, str(user_id), pid)
        if proj:
            return proj

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("projects")
                    .select("*")
                    .eq("id", pid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
                if res.data:
                    return await run_db(db_upsert_project, res.data[0])
            except Exception:
                logger.warning("拉取云端项目 [%s] 失败", pid, exc_info=True)
        return None

    async def create(self, user_id: str, project_in: ProjectCreate) -> dict[str, Any]:
        pid = str(project_in.id) if project_in.id else str(uuid_mod.uuid4())
        now = datetime.now(timezone.utc).isoformat()
        payload = {
            "id": pid,
            "user_id": str(user_id),
            "name": project_in.name,
            "icon": project_in.icon,
            "description": project_in.description,
            "folder_name": project_in.folder_name,
            "folder_path": project_in.folder_path,
            "is_expanded": True,
            "is_archived": False,
            "created_at": now,
            "updated_at": now,
        }
        saved = await run_db(db_upsert_project, payload)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("projects").insert(payload).execute()
                )
            except Exception:
                logger.warning("同步创建云端项目 [%s] 失败", pid, exc_info=True)
        return saved

    async def update(
        self, user_id: str, project_id: str, project_in: ProjectUpdate
    ) -> dict[str, Any]:
        pid = str(project_id)
        proj = await run_db(db_get_project, str(user_id), pid)
        if not proj:
            raise AppException(
                code=ErrorCode.NOT_FOUND, message="项目不存在", status_code=404
            )

        now = datetime.now(timezone.utc).isoformat()
        update_data: dict[str, Any] = {"updated_at": now}
        if project_in.name is not None:
            update_data["name"] = project_in.name
        if project_in.icon is not None:
            update_data["icon"] = project_in.icon
        if project_in.description is not None:
            update_data["description"] = project_in.description
        if project_in.folder_name is not None:
            update_data["folder_name"] = project_in.folder_name
        if project_in.folder_path is not None:
            update_data["folder_path"] = project_in.folder_path
        if project_in.is_expanded is not None:
            update_data["is_expanded"] = project_in.is_expanded
        if project_in.is_archived is not None:
            update_data["is_archived"] = project_in.is_archived

        proj.update(update_data)
        saved = await run_db(db_upsert_project, proj)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("projects")
                    .update(update_data)
                    .eq("id", pid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步更新云端项目 [%s] 失败", pid, exc_info=True)
        return saved

    async def delete(self, user_id: str, project_id: str) -> None:
        pid = str(project_id)
        await run_db(db_delete_project, str(user_id), pid)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("projects")
                    .delete()
                    .eq("id", pid)
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步删除云端项目 [%s] 失败", pid, exc_info=True)

