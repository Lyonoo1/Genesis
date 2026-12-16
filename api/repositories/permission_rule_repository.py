import asyncio
import hashlib
import logging
import os
import sqlite3
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from core.config import settings
from core.sqlite_db import get_db_connection, get_db_write_connection, run_db

logger = logging.getLogger("genesis.repo.permission_rules")


def compute_workspace_key(workspace_root: Optional[str]) -> tuple[str, str]:
    """将工作区根目录归一化为 sha256 key 与可读目录名。

    macOS / Windows 文件系统默认大小写不敏感，统一转小写后再哈希。
    """
    raw = str(workspace_root or "").strip()
    if not raw:
        return "", ""
    if raw.startswith("bridge://"):
        normalized = raw
        label = raw.rstrip("/").split("/")[-1] or raw
    else:
        try:
            real = os.path.realpath(raw)
        except OSError:
            real = raw
        label = Path(real).name or real
        normalized = real.lower() if sys.platform in ("darwin", "win32") else real
    ws_key = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    return ws_key, label


class PermissionRuleRepository:
    """工作区级权限规则持久化仓储（SQLite 写锁事务 + Supabase 可选双模同步）。"""

    def __init__(self, client: Optional[Any] = None):
        self._client = client

    @property
    def client(self) -> Optional[Any]:
        if self._client is None and settings.has_active_supabase:
            try:
                from core.database import get_supabase_client

                self._client = get_supabase_client()
            except Exception:
                logger.warning("初始化 Supabase 客户端失败，权限规则降级本地 SQLite", exc_info=True)
                self._client = None
        return self._client

    def list_sync(
        self,
        user_id: str,
        workspace_key: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        with get_db_connection() as conn:
            cursor = conn.cursor()
            if workspace_key:
                cursor.execute(
                    """
                    SELECT id, user_id, workspace_key, workspace_label,
                           scope_signature, created_from_session, created_at, last_used_at
                    FROM permission_rules
                    WHERE user_id = ? AND workspace_key = ?
                    ORDER BY created_at DESC
                    """,
                    (str(user_id), str(workspace_key)),
                )
            else:
                cursor.execute(
                    """
                    SELECT id, user_id, workspace_key, workspace_label,
                           scope_signature, created_from_session, created_at, last_used_at
                    FROM permission_rules
                    WHERE user_id = ?
                    ORDER BY workspace_label ASC, created_at DESC
                    """,
                    (str(user_id),),
                )
            return [dict(row) for row in cursor.fetchall()]

    async def list(
        self,
        user_id: str,
        workspace_key: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        rows = await run_db(self.list_sync, user_id, workspace_key)
        if rows:
            return rows
        if self.client:
            try:
                def _fetch_cloud():
                    q = self.client.table("permission_rules").select("*").eq("user_id", str(user_id))
                    if workspace_key:
                        q = q.eq("workspace_key", str(workspace_key))
                    return q.order("created_at", desc=True).execute()

                res = await asyncio.to_thread(_fetch_cloud)
                if res.data:
                    return res.data
            except Exception:
                logger.warning("同步云端 permission_rules 失败", exc_info=True)
        return rows

    def add_sync(
        self,
        user_id: str,
        workspace_key: str,
        label: str,
        sig: str,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        with get_db_write_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(
                """
                SELECT id, user_id, workspace_key, workspace_label,
                       scope_signature, created_from_session, created_at, last_used_at
                FROM permission_rules
                WHERE user_id = ? AND workspace_key = ? AND scope_signature = ?
                """,
                (str(user_id), str(workspace_key), str(sig)),
            )
            existing = cursor.fetchone()
            if existing:
                cursor.execute(
                    "UPDATE permission_rules SET last_used_at = ?, workspace_label = ? WHERE id = ?",
                    (now, label or existing["workspace_label"], existing["id"]),
                )
                res = dict(existing)
                res["last_used_at"] = now
                return res

            rule_id = f"pr_{uuid.uuid4().hex[:16]}"
            try:
                cursor.execute(
                    """
                    INSERT INTO permission_rules (
                        id, user_id, workspace_key, workspace_label,
                        scope_signature, created_from_session, created_at, last_used_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        rule_id,
                        str(user_id),
                        str(workspace_key),
                        label or "",
                        str(sig),
                        str(session_id) if session_id else None,
                        now,
                        now,
                    ),
                )
            except sqlite3.IntegrityError:
                cursor.execute(
                    """
                    SELECT id, user_id, workspace_key, workspace_label,
                           scope_signature, created_from_session, created_at, last_used_at
                    FROM permission_rules
                    WHERE user_id = ? AND workspace_key = ? AND scope_signature = ?
                    """,
                    (str(user_id), str(workspace_key), str(sig)),
                )
                row = cursor.fetchone()
                if row:
                    return dict(row)
                raise

            return {
                "id": rule_id,
                "user_id": str(user_id),
                "workspace_key": str(workspace_key),
                "workspace_label": label or "",
                "scope_signature": str(sig),
                "created_from_session": str(session_id) if session_id else None,
                "created_at": now,
                "last_used_at": now,
            }

    async def add(
        self,
        user_id: str,
        workspace_key: str,
        label: str,
        sig: str,
        session_id: Optional[str] = None,
    ) -> dict[str, Any]:
        saved = await run_db(self.add_sync, user_id, workspace_key, label, sig, session_id)
        if self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("permission_rules")
                    .upsert(saved, on_conflict="user_id,workspace_key,scope_signature")
                    .execute()
                )
            except Exception:
                logger.warning("同步写入云端 permission_rules 失败", exc_info=True)
        return saved

    def delete_sync(self, user_id: str, rule_id: str) -> Optional[str]:
        """删除单条规则，返回被删规则所属的 workspace_key（用于刷新缓存）。"""
        with get_db_write_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(
                "SELECT workspace_key FROM permission_rules WHERE id = ? AND user_id = ?",
                (str(rule_id), str(user_id)),
            )
            row = cursor.fetchone()
            if not row:
                return None
            ws_key = str(row["workspace_key"])
            cursor.execute(
                "DELETE FROM permission_rules WHERE id = ? AND user_id = ?",
                (str(rule_id), str(user_id)),
            )
            return ws_key

    async def delete(self, user_id: str, rule_id: str) -> Optional[str]:
        ws_key = await run_db(self.delete_sync, user_id, rule_id)
        if ws_key and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("permission_rules")
                    .delete()
                    .eq("id", str(rule_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步删除云端 permission_rules [%s] 失败", rule_id, exc_info=True)
        return ws_key

    def delete_by_workspace_sync(
        self,
        user_id: str,
        workspace_key: Optional[str] = None,
    ) -> int:
        with get_db_write_connection() as conn:
            cursor = conn.cursor()
            if workspace_key:
                cursor.execute(
                    "DELETE FROM permission_rules WHERE user_id = ? AND workspace_key = ?",
                    (str(user_id), str(workspace_key)),
                )
            else:
                cursor.execute(
                    "DELETE FROM permission_rules WHERE user_id = ?",
                    (str(user_id),),
                )
            return cursor.rowcount

    async def delete_by_workspace(
        self,
        user_id: str,
        workspace_key: Optional[str] = None,
    ) -> int:
        count = await run_db(self.delete_by_workspace_sync, user_id, workspace_key)
        if self.client:
            try:
                def _del_cloud():
                    q = self.client.table("permission_rules").delete().eq("user_id", str(user_id))
                    if workspace_key:
                        q = q.eq("workspace_key", str(workspace_key))
                    return q.execute()

                await asyncio.to_thread(_del_cloud)
            except Exception:
                logger.warning("同步清空云端 permission_rules 失败", exc_info=True)
        return count

    def touch_sync(self, user_id: str, workspace_key: str, sig: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with get_db_write_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(
                """
                UPDATE permission_rules
                SET last_used_at = ?
                WHERE user_id = ? AND workspace_key = ? AND scope_signature = ?
                """,
                (now, str(user_id), str(workspace_key), str(sig)),
            )


permission_rule_repository = PermissionRuleRepository()

