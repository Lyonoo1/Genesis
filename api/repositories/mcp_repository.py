import asyncio
import logging
from typing import Any, Optional
from uuid import UUID
import uuid

from core.config import settings
from core.exceptions import AppException, ErrorCode
from models.schemas.mcp import McpServerCreate, McpServerUpdate
from core.sqlite_db import (
    db_list_mcp_connections,
    db_get_mcp_connection_by_id,
    db_get_mcp_connection_by_name,
    db_create_mcp_connection,
    db_bulk_upsert_mcp_connections,
    db_update_mcp_connection,
    db_delete_mcp_connection,
    run_db,
)

logger = logging.getLogger("genesis.repo.mcp")


def _to_supabase_mcp_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """仅保留与 PG mcp_connections 表对齐的标准列，避免未知列写入报错"""
    allowed_keys = (
        "id",
        "user_id",
        "name",
        "connection_type",
        "connection_config",
        "tools",
        "enabled",
        "status",
        "error_message",
        "created_at",
        "updated_at",
    )
    return {k: payload[k] for k in allowed_keys if k in payload}


class McpRepository:
    """MCP 连接池数据访问仓储 (优先 SQLite 单机物理持久化，可选 Supabase 云端同步)"""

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
        """获取用户已配置的全部 MCP Server 连接节点"""
        nodes = await run_db(db_list_mcp_connections, str(user_id))
        if nodes:
            return nodes

        if self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .select("*")
                    .eq("user_id", str(user_id))
                    .order("created_at", desc=False)
                    .execute()
                )
                if res.data:
                    await run_db(db_bulk_upsert_mcp_connections, res.data)
                    return await run_db(db_list_mcp_connections, str(user_id))
            except Exception:
                logger.warning("同步云端 MCP 节点列表失败，返回本地结果", exc_info=True)
        return nodes

    async def get_by_id(self, user_id: str, server_id: UUID) -> Optional[dict[str, Any]]:
        """根据 ID 查询用户所属的 MCP Server"""
        node = await run_db(db_get_mcp_connection_by_id, str(user_id), str(server_id))
        if node:
            return node

        if self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .select("*")
                    .eq("id", str(server_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
                if res.data:
                    return await run_db(db_create_mcp_connection, res.data[0])
            except Exception:
                logger.warning("查询云端 MCP 节点 [%s] 失败", server_id, exc_info=True)
        return None

    async def get_by_name(self, user_id: str, name: str) -> Optional[dict[str, Any]]:
        """根据名称查询节点"""
        node = await run_db(db_get_mcp_connection_by_name, str(user_id), name)
        if node:
            return node

        if self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .select("*")
                    .eq("name", name)
                    .eq("user_id", str(user_id))
                    .execute()
                )
                if res.data:
                    return await run_db(db_create_mcp_connection, res.data[0])
            except Exception:
                logger.warning("按名称查询云端 MCP 节点 [%s] 失败", name, exc_info=True)
        return None

    async def create(
        self, user_id: str, server_in: McpServerCreate, tools: Optional[list[dict[str, Any]]] = None
    ) -> dict[str, Any]:
        """新建 MCP Server 连接记录"""
        existing = await self.get_by_name(user_id, server_in.name)
        if existing:
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"已存在同名 MCP 节点 [{server_in.name}]",
            )

        config: dict[str, Any] = {}
        if server_in.connection_type == "remote_url":
            config["endpoint"] = server_in.endpoint
        else:
            config["command"] = server_in.command
            config["args"] = server_in.args or []
        if server_in.env:
            config["env"] = server_in.env

        sid = str(uuid.uuid4())
        payload = {
            "id": sid,
            "user_id": str(user_id),
            "name": server_in.name,
            "connection_type": server_in.connection_type,
            "connection_config": config,
            "tools": tools or [],
            "status": "connected" if tools else "disconnected",
            "enabled": server_in.enabled,
        }

        saved = await run_db(db_create_mcp_connection, payload)

        if self.client:
            try:
                pg_payload = _to_supabase_mcp_payload(saved)
                await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections").insert(pg_payload).execute()
                )
            except Exception:
                logger.warning("同步新建 MCP 节点 [%s] 至云端失败", sid, exc_info=True)

        return saved

    async def update(
        self, user_id: str, server_id: UUID, update_in: McpServerUpdate
    ) -> dict[str, Any]:
        """更新节点属性与配置"""
        current = await self.get_by_id(user_id, server_id)
        if not current:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message="指定的 MCP 节点不存在",
            )

        update_payload: dict[str, Any] = {}
        if update_in.name is not None and update_in.name != current["name"]:
            existing = await self.get_by_name(user_id, update_in.name)
            if existing:
                raise AppException(
                    code=ErrorCode.VALIDATION_ERROR,
                    message=f"已存在同名 MCP 节点 [{update_in.name}]",
                )
            update_payload["name"] = update_in.name

        if update_in.connection_config is not None:
            update_payload["connection_config"] = update_in.connection_config

        if update_in.enabled is not None:
            update_payload["enabled"] = update_in.enabled

        if not update_payload:
            return current

        updated = await run_db(
            db_update_mcp_connection, str(user_id), str(server_id), update_payload
        )

        if self.client:
            try:
                pg_update = _to_supabase_mcp_payload(update_payload)
                await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .update(pg_update)
                    .eq("id", str(server_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步更新 MCP 节点 [%s] 至云端失败", server_id, exc_info=True)

        return updated or current

    async def update_tools(
        self, user_id: str, server_id: UUID, tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        """更新探测到的工具列表清单"""
        updated = await run_db(
            db_update_mcp_connection,
            str(user_id),
            str(server_id),
            {"tools": tools, "status": "connected"},
        )

        if self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .update({"tools": tools, "status": "connected"})
                    .eq("id", str(server_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步 MCP 工具清单 [%s] 至云端失败", server_id, exc_info=True)

        if not updated:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message="更新工具清单失败，节点不存在",
            )
        return updated

    async def toggle_tool(
        self, user_id: str, server_id: UUID, tool_name: str, enabled: bool
    ) -> dict[str, Any]:
        """启停某一个工具项"""
        server = await self.get_by_id(user_id, server_id)
        if not server:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message="指定的 MCP 节点不存在",
            )

        tools: list[dict[str, Any]] = server.get("tools") or []
        found = False
        for t in tools:
            if t.get("name") == tool_name:
                t["enabled"] = enabled
                found = True
                break

        if not found:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message=f"未在节点中找到名为 [{tool_name}] 的工具",
            )

        return await self.update_tools(user_id, server_id, tools)

    async def delete(self, user_id: str, server_id: UUID) -> bool:
        """删除 MCP 节点配置"""
        server = await self.get_by_id(user_id, server_id)
        if not server:
            raise AppException(
                code=ErrorCode.NOT_FOUND,
                message="指定的 MCP 节点不存在",
            )

        await run_db(db_delete_mcp_connection, str(user_id), str(server_id))

        if self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("mcp_connections")
                    .delete()
                    .eq("id", str(server_id))
                    .eq("user_id", str(user_id))
                    .execute()
                )
            except Exception:
                logger.warning("同步删除云端 MCP 节点 [%s] 失败", server_id, exc_info=True)

        return True

