import asyncio
import json
import logging
import os
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Generator, Optional, TypeVar

from platformdirs import user_data_dir

logger = logging.getLogger("genesis.sqlite_db")
_SQLITE_WRITE_LOCK = threading.RLock()
_T = TypeVar("_T")


def _resolve_db_path() -> Path:
    """解析 SQLite 数据库物理路径：
    1. 显式 SQLITE_DB_PATH（测试或高级运维覆写）
    2. 显式 GENESIS_DATA_DIR（桌面端 Sidecar 传入）
    3. platformdirs.user_data_dir('Genesis')（杜绝回落至只读安装目录或源码目录）
    """
    env_path = os.environ.get("SQLITE_DB_PATH")
    if env_path:
        return Path(env_path)
    data_dir = os.environ.get("GENESIS_DATA_DIR")
    if data_dir:
        dir_path = Path(data_dir)
        dir_path.mkdir(parents=True, exist_ok=True)
        return dir_path / "genesis.db"
    default_dir = Path(user_data_dir("Genesis", appauthor=False))
    default_dir.mkdir(parents=True, exist_ok=True)
    return default_dir / "genesis.db"


DB_PATH = _resolve_db_path()


@contextmanager
def get_db_connection() -> Generator[sqlite3.Connection, None, None]:
    """受控 SQLite 读/通用连接上下文管理器：保证退出显式 close() 并开启 busy_timeout 与外键校验"""
    db_path = _resolve_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0, check_same_thread=False)
    conn.execute("PRAGMA busy_timeout=5000;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def get_db_write_connection() -> Generator[sqlite3.Connection, None, None]:
    """受控 SQLite 写事务连接：通过模块级 RLock + BEGIN IMMEDIATE 杜绝高并发读升级写锁触发 database is locked"""
    with _SQLITE_WRITE_LOCK:
        db_path = _resolve_db_path()
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            str(db_path),
            timeout=30.0,
            check_same_thread=False,
            isolation_level=None,
        )
        conn.execute("PRAGMA busy_timeout=5000;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN IMMEDIATE;")
        try:
            yield conn
            if conn.in_transaction:
                conn.execute("COMMIT;")
        except BaseException:
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK;")
                except sqlite3.Error:
                    logger.warning("SQLite 事务回滚失败", exc_info=True)
            raise
        finally:
            conn.close()


async def run_db(fn: Callable[..., _T], *args: Any, **kwargs: Any) -> _T:
    """在工作线程池中执行同步 SQLite 操作，避免阻塞 FastAPI asyncio 事件循环"""
    return await asyncio.to_thread(fn, *args, **kwargs)


def _ensure_column(cursor: sqlite3.Cursor, table: str, column: str, col_def: str) -> None:
    """幂等安全补列（避免盲目 ALTER TABLE + 裸 except 吞错）"""
    cursor.execute(f"PRAGMA table_info({table});")
    existing_cols = {col["name"] for col in cursor.fetchall()}
    if column not in existing_cols:
        cursor.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_def};")


def _safe_json_loads(raw: Optional[str], default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        logger.warning("SQLite JSON 字段解析失败，已回退默认值", exc_info=True)
        return default


def init_sqlite_db() -> None:
    """初始化 Genesis 本地持久化 SQLite 数据库体系（与 PostgreSQL Schema 双向对齐）"""
    with _SQLITE_WRITE_LOCK:
        with get_db_connection() as wal_conn:
            wal_conn.execute("PRAGMA journal_mode=WAL;")
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        # 1. 项目表 (Projects)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                icon TEXT,
                description TEXT,
                folder_name TEXT,
                folder_path TEXT,
                is_expanded INTEGER NOT NULL DEFAULT 1,
                is_archived INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id, created_at DESC);"
        )
        _ensure_column(cursor, "projects", "folder_name", "TEXT")
        _ensure_column(cursor, "projects", "folder_path", "TEXT")

        # 2. 会话表 (Sessions)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                user_id TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '新对话',
                pinned INTEGER NOT NULL DEFAULT 0,
                is_archived INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, updated_at DESC);"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);"
        )
        _ensure_column(cursor, "sessions", "project_id", "TEXT")
        _ensure_column(cursor, "sessions", "is_archived", "INTEGER NOT NULL DEFAULT 0")

        # 3. 消息表 (Messages)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                parent_id TEXT,
                role TEXT NOT NULL,
                content TEXT,
                reasoning_content TEXT,
                raw_tool_calls TEXT,
                tool_call_id TEXT,
                active_skill_id TEXT,
                status TEXT NOT NULL DEFAULT 'success',
                metrics TEXT,
                created_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);"
        )
        _ensure_column(cursor, "messages", "metrics", "TEXT")

        # 4. 模型配置表 (Model Configs)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS model_configs (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                model_id TEXT NOT NULL,
                provider TEXT NOT NULL DEFAULT 'openai',
                base_url TEXT,
                api_key TEXT,
                is_default INTEGER NOT NULL DEFAULT 0,
                temperature REAL DEFAULT 0.7,
                max_tokens INTEGER DEFAULT 10000,
                context_window INTEGER DEFAULT 1048576,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        _ensure_column(cursor, "model_configs", "context_window", "INTEGER DEFAULT 1048576")
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_model_configs_user ON model_configs(user_id, updated_at DESC);"
        )

        # 5. 用户认证表 (Users) - 单机独立认证体系
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT UNIQUE NOT NULL,
                email TEXT UNIQUE,
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )

        # 6. 已安装技能表 (Installed Skills)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS installed_skills (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                version TEXT NOT NULL,
                storage_path TEXT,
                local_dir TEXT,
                manifest TEXT,
                auto_trigger INTEGER NOT NULL DEFAULT 1,
                installed_at TEXT NOT NULL
            );
            """
        )
        _ensure_column(cursor, "installed_skills", "local_dir", "TEXT")
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_installed_skills_user ON installed_skills(user_id, installed_at DESC);"
        )

        # 7. MCP 连接节点表 (MCP Connections，与 PG 统一为 connection_config / enabled / status)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS mcp_connections (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                connection_type TEXT NOT NULL,
                connection_config TEXT,
                enabled INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'disconnected',
                tools TEXT,
                error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """
        )
        _ensure_column(cursor, "mcp_connections", "connection_config", "TEXT")
        _ensure_column(cursor, "mcp_connections", "enabled", "INTEGER NOT NULL DEFAULT 1")
        # 兼容旧库：若旧列 config 有值且 connection_config 为空，则自动回填
        cursor.execute("PRAGMA table_info(mcp_connections);")
        mcp_cols = {col["name"] for col in cursor.fetchall()}
        if "config" in mcp_cols:
            cursor.execute(
                """
                UPDATE mcp_connections
                SET connection_config = config
                WHERE (connection_config IS NULL OR connection_config = '')
                  AND config IS NOT NULL AND config != ''
                """
            )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections(user_id, created_at ASC);"
        )

        # 8. 自研插件草稿表 (My Plugins)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS my_plugins (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                manifest TEXT,
                storage_path TEXT,
                status TEXT NOT NULL DEFAULT 'draft',
                created_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_my_plugins_user ON my_plugins(user_id, created_at DESC);"
        )

        # 9. 用量成本统计表 (Usage Logs)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS usage_logs (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                session_id TEXT,
                skill_id TEXT,
                model TEXT,
                input_tokens INTEGER DEFAULT 0,
                output_tokens INTEGER DEFAULT 0,
                cost_usd REAL DEFAULT 0.0,
                created_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_usage_logs_user ON usage_logs(user_id, created_at DESC);"
        )

        # 10. 文件快照与 Diff 回滚表 (File Snapshots)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS file_snapshots (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                turn_id TEXT,
                tool_call_id TEXT,
                file_path TEXT NOT NULL,
                original_content TEXT,
                modified_content TEXT,
                unified_diff TEXT,
                shadow_commit_hash TEXT,
                existed_before INTEGER DEFAULT 1,
                post_write_sha256 TEXT,
                status TEXT NOT NULL DEFAULT 'applied',
                created_at TEXT NOT NULL
            );
            """
        )
        _ensure_column(cursor, "file_snapshots", "existed_before", "INTEGER DEFAULT 1")
        _ensure_column(cursor, "file_snapshots", "post_write_sha256", "TEXT")
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_file_snapshots_session ON file_snapshots(session_id, created_at DESC);"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_file_snapshots_path ON file_snapshots(session_id, file_path);"
        )

        # 11. Agent 目标与规划状态持久化表 (Agent Goals)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS agent_goals (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT 'act',
                lifecycle_state TEXT NOT NULL DEFAULT 'IDLE',
                proposed_plan TEXT,
                updated_at TEXT NOT NULL
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_agent_goals_session ON agent_goals(session_id);"
        )

        # 12. 工作区级持久化权限规则表 (Permission Rules, P2-3)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS permission_rules (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                workspace_key TEXT NOT NULL,
                workspace_label TEXT,
                scope_signature TEXT NOT NULL,
                created_from_session TEXT,
                created_at TEXT NOT NULL,
                last_used_at TEXT
            );
            """
        )
        cursor.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_permission_rules ON permission_rules(user_id, workspace_key, scope_signature);"
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_permission_rules_ws ON permission_rules(user_id, workspace_key);"
        )

        # 13. 会话级能力开关表 (Session Capabilities，与 PG 双向对齐)
        cursor.execute(
            """
            CREATE TABLE IF NOT EXISTS session_capabilities (
                session_id TEXT NOT NULL,
                capability_type TEXT NOT NULL,
                capability_id TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                PRIMARY KEY (session_id, capability_type, capability_id)
            );
            """
        )
        cursor.execute(
            "CREATE INDEX IF NOT EXISTS idx_session_capabilities_session ON session_capabilities(session_id);"
        )


def _row_to_project(r: sqlite3.Row) -> dict[str, Any]:
    keys = r.keys()
    return {
        "id": r["id"],
        "user_id": r["user_id"],
        "name": r["name"],
        "icon": r["icon"],
        "description": r["description"],
        "folder_name": r["folder_name"] if "folder_name" in keys else None,
        "folder_path": r["folder_path"] if "folder_path" in keys else None,
        "is_expanded": bool(r["is_expanded"]),
        "is_archived": bool(r["is_archived"]),
        "created_at": r["created_at"],
        "updated_at": r["updated_at"],
    }


def _row_to_session(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": r["id"],
        "project_id": r["project_id"],
        "user_id": r["user_id"],
        "title": r["title"],
        "pinned": bool(r["pinned"]),
        "is_archived": bool(r["is_archived"]),
        "created_at": r["created_at"],
        "updated_at": r["updated_at"],
    }


# ==============================================================================
# 1. Projects SQLite CRUD
# ==============================================================================
def db_list_projects(user_id: str) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM projects WHERE user_id = ? ORDER BY created_at DESC",
            (str(user_id),),
        )
        return [_row_to_project(r) for r in cursor.fetchall()]


def db_get_project(user_id: str, project_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM projects WHERE id = ? AND user_id = ?",
            (str(project_id), str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_project(r) if r else None


def db_upsert_project(data: dict[str, Any]) -> dict[str, Any]:
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            """
            INSERT INTO projects (id, user_id, name, icon, description, folder_name, folder_path, is_expanded, is_archived, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = coalesce(excluded.name, projects.name),
                icon = coalesce(excluded.icon, projects.icon),
                description = coalesce(excluded.description, projects.description),
                folder_name = coalesce(excluded.folder_name, projects.folder_name),
                folder_path = coalesce(excluded.folder_path, projects.folder_path),
                is_expanded = coalesce(excluded.is_expanded, projects.is_expanded),
                is_archived = coalesce(excluded.is_archived, projects.is_archived),
                updated_at = excluded.updated_at
            WHERE projects.user_id = excluded.user_id
            RETURNING *
            """,
            (
                str(data["id"]),
                str(data["user_id"]),
                data["name"],
                data.get("icon"),
                data.get("description"),
                data.get("folder_name"),
                data.get("folder_path"),
                1 if data.get("is_expanded", True) else 0,
                1 if data.get("is_archived", False) else 0,
                data.get("created_at") or now,
                data.get("updated_at") or now,
            ),
        )
        row = cursor.fetchone()
        if row is None:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的项目资源",
                status_code=403,
            )
        return _row_to_project(row)


def db_bulk_upsert_projects(items: list[dict[str, Any]]) -> None:
    """单事务批量同步云端项目至本地 SQLite，消除 N+1 事务开销"""
    if not items:
        return
    now = datetime.now(timezone.utc).isoformat()
    params = [
        (
            str(d["id"]),
            str(d["user_id"]),
            d["name"],
            d.get("icon"),
            d.get("description"),
            d.get("folder_name"),
            d.get("folder_path"),
            1 if d.get("is_expanded", True) else 0,
            1 if d.get("is_archived", False) else 0,
            d.get("created_at") or now,
            d.get("updated_at") or now,
        )
        for d in items
    ]
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO projects (id, user_id, name, icon, description, folder_name, folder_path, is_expanded, is_archived, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = coalesce(excluded.name, projects.name),
                icon = coalesce(excluded.icon, projects.icon),
                description = coalesce(excluded.description, projects.description),
                folder_name = coalesce(excluded.folder_name, projects.folder_name),
                folder_path = coalesce(excluded.folder_path, projects.folder_path),
                is_expanded = coalesce(excluded.is_expanded, projects.is_expanded),
                is_archived = coalesce(excluded.is_archived, projects.is_archived),
                updated_at = excluded.updated_at
            WHERE projects.user_id = excluded.user_id
            """,
            params,
        )


def db_delete_project(user_id: str, project_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM projects WHERE id = ? AND user_id = ?",
            (str(project_id), str(user_id)),
        )
        deleted = cursor.rowcount > 0
        # 解绑相关会话的 project_id
        cursor.execute(
            "UPDATE sessions SET project_id = NULL WHERE project_id = ? AND user_id = ?",
            (str(project_id), str(user_id)),
        )
        return deleted


# ==============================================================================
# 2. Sessions SQLite CRUD
# ==============================================================================
def db_list_sessions(user_id: str) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM sessions WHERE user_id = ? ORDER BY pinned DESC, updated_at DESC",
            (str(user_id),),
        )
        return [_row_to_session(r) for r in cursor.fetchall()]


def db_get_session(user_id: str, session_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM sessions WHERE id = ? AND user_id = ?",
            (str(session_id), str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_session(r) if r else None


def db_get_session_owner(session_id: str) -> Optional[str]:
    """查询会话当前归属 user_id（用于区分会话不存在与跨租户 IDOR 访问）"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT user_id FROM sessions WHERE id = ?",
            (str(session_id),),
        )
        r = cursor.fetchone()
        return str(r["user_id"]) if r and r["user_id"] is not None else None


def db_upsert_session(data: dict[str, Any]) -> dict[str, Any]:
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            """
            INSERT INTO sessions (id, project_id, user_id, title, pinned, is_archived, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                project_id = coalesce(excluded.project_id, sessions.project_id),
                title = coalesce(excluded.title, sessions.title),
                pinned = coalesce(excluded.pinned, sessions.pinned),
                is_archived = coalesce(excluded.is_archived, sessions.is_archived),
                updated_at = excluded.updated_at
            WHERE sessions.user_id = excluded.user_id
            RETURNING *
            """,
            (
                str(data["id"]),
                str(data["project_id"]) if data.get("project_id") else None,
                str(data["user_id"]),
                data.get("title") or "新对话",
                1 if data.get("pinned", False) else 0,
                1 if data.get("is_archived", False) else 0,
                data.get("created_at") or now,
                data.get("updated_at") or now,
            ),
        )
        row = cursor.fetchone()
        if row is None:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的会话资源",
                status_code=403,
            )
        return _row_to_session(row)


def db_bulk_upsert_sessions(items: list[dict[str, Any]]) -> None:
    """单事务批量同步云端会话至本地 SQLite"""
    if not items:
        return
    now = datetime.now(timezone.utc).isoformat()
    params = [
        (
            str(d["id"]),
            str(d["project_id"]) if d.get("project_id") else None,
            str(d["user_id"]),
            d.get("title") or "新对话",
            1 if d.get("pinned", False) else 0,
            1 if d.get("is_archived", False) else 0,
            d.get("created_at") or now,
            d.get("updated_at") or now,
        )
        for d in items
    ]
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO sessions (id, project_id, user_id, title, pinned, is_archived, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                project_id = coalesce(excluded.project_id, sessions.project_id),
                title = coalesce(excluded.title, sessions.title),
                pinned = coalesce(excluded.pinned, sessions.pinned),
                is_archived = coalesce(excluded.is_archived, sessions.is_archived),
                updated_at = excluded.updated_at
            WHERE sessions.user_id = excluded.user_id
            """,
            params,
        )


def db_delete_session(user_id: str, session_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM sessions WHERE id = ? AND user_id = ?",
            (str(session_id), str(user_id)),
        )
        deleted = cursor.rowcount > 0
        # 联动删除消息与能力开关
        cursor.execute(
            "DELETE FROM messages WHERE session_id = ? AND user_id = ?",
            (str(session_id), str(user_id)),
        )
        cursor.execute(
            "DELETE FROM session_capabilities WHERE session_id = ?",
            (str(session_id),),
        )
        return deleted


def db_get_session_capabilities(session_id: str) -> list[dict[str, Any]]:
    """查询指定会话已持久化的能力开关清单"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT session_id, capability_type, capability_id, enabled
            FROM session_capabilities
            WHERE session_id = ?
            ORDER BY capability_type ASC, capability_id ASC
            """,
            (str(session_id),),
        )
        return [
            {
                "session_id": r["session_id"],
                "capability_type": r["capability_type"],
                "capability_id": r["capability_id"],
                "enabled": bool(r["enabled"]),
            }
            for r in cursor.fetchall()
        ]


def db_upsert_session_capabilities(
    session_id: str, records: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """单事务批量写入会话级能力开关"""
    if not records:
        return []
    params = [
        (
            str(session_id),
            str(item["capability_type"]),
            str(item["capability_id"]),
            1 if item.get("enabled", True) else 0,
        )
        for item in records
    ]
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO session_capabilities (session_id, capability_type, capability_id, enabled)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(session_id, capability_type, capability_id) DO UPDATE SET
                enabled = excluded.enabled
            """,
            params,
        )
    return db_get_session_capabilities(session_id)


# ==============================================================================
# 3. Messages SQLite CRUD
# ==============================================================================
def db_list_messages(
    session_id: str, user_id: str, limit: int = 50, cursor_time: Optional[str] = None
) -> tuple[list[dict[str, Any]], Optional[str], bool]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        if cursor_time:
            cursor.execute(
                """
                SELECT * FROM messages
                WHERE session_id = ? AND user_id = ? AND created_at < ?
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (str(session_id), str(user_id), cursor_time, limit + 1),
            )
        else:
            cursor.execute(
                """
                SELECT * FROM messages
                WHERE session_id = ? AND user_id = ?
                ORDER BY created_at DESC
                LIMIT ?
                """,
                (str(session_id), str(user_id), limit + 1),
            )
        rows = cursor.fetchall()
        has_more = len(rows) > limit
        items = rows[:limit]
        next_cursor = items[-1]["created_at"] if has_more and items else None

        result = []
        for r in items:
            raw_tools = _safe_json_loads(r["raw_tool_calls"], []) if r["raw_tool_calls"] else None
            metrics_obj = (
                _safe_json_loads(r["metrics"], None)
                if "metrics" in r.keys() and r["metrics"]
                else None
            )
            result.append(
                {
                    "id": r["id"],
                    "session_id": r["session_id"],
                    "user_id": r["user_id"],
                    "parent_id": r["parent_id"],
                    "role": r["role"],
                    "content": r["content"],
                    "reasoning_content": r["reasoning_content"],
                    "raw_tool_calls": raw_tools,
                    "tool_call_id": r["tool_call_id"],
                    "active_skill_id": r["active_skill_id"],
                    "status": r["status"],
                    "metrics": metrics_obj,
                    "created_at": r["created_at"],
                }
            )
        result.reverse()  # 返回正序
        return result, next_cursor, has_more


def db_create_message(data: dict[str, Any]) -> dict[str, Any]:
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        raw_tools_str = None
        if data.get("raw_tool_calls") is not None:
            raw_tools_str = json.dumps(data["raw_tool_calls"], ensure_ascii=False)
        metrics_str = None
        if data.get("metrics") is not None:
            metrics_str = json.dumps(data["metrics"], ensure_ascii=False)

        cursor.execute(
            """
            INSERT INTO messages (id, session_id, user_id, parent_id, role, content,
                                  reasoning_content, raw_tool_calls, tool_call_id,
                                  active_skill_id, status, metrics, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                content = excluded.content,
                reasoning_content = excluded.reasoning_content,
                raw_tool_calls = excluded.raw_tool_calls,
                status = excluded.status,
                metrics = coalesce(excluded.metrics, messages.metrics)
            WHERE messages.user_id = excluded.user_id
            """,
            (
                str(data["id"]),
                str(data["session_id"]),
                str(data["user_id"]),
                str(data["parent_id"]) if data.get("parent_id") else None,
                data["role"].value if hasattr(data["role"], "value") else str(data["role"]),
                data.get("content"),
                data.get("reasoning_content"),
                raw_tools_str,
                data.get("tool_call_id"),
                str(data["active_skill_id"]) if data.get("active_skill_id") else None,
                data.get("status").value if hasattr(data.get("status"), "value") else str(data.get("status", "success")),
                metrics_str,
                data.get("created_at") or now,
            ),
        )
        if cursor.rowcount == 0:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的消息记录",
                status_code=403,
            )
        # 联动刷新所属会话的 updated_at（限定归属当前用户）
        cursor.execute(
            "UPDATE sessions SET updated_at = ? WHERE id = ? AND user_id = ?",
            (data.get("created_at") or now, str(data["session_id"]), str(data["user_id"])),
        )
        return data


def db_bulk_create_messages(items: list[dict[str, Any]]) -> None:
    """单事务批量同步云端消息至本地 SQLite"""
    if not items:
        return
    now = datetime.now(timezone.utc).isoformat()
    params = []
    for d in items:
        raw_tools_str = (
            json.dumps(d["raw_tool_calls"], ensure_ascii=False)
            if d.get("raw_tool_calls") is not None
            else None
        )
        metrics_str = (
            json.dumps(d["metrics"], ensure_ascii=False)
            if d.get("metrics") is not None
            else None
        )
        params.append(
            (
                str(d["id"]),
                str(d["session_id"]),
                str(d["user_id"]),
                str(d["parent_id"]) if d.get("parent_id") else None,
                d["role"].value if hasattr(d["role"], "value") else str(d["role"]),
                d.get("content"),
                d.get("reasoning_content"),
                raw_tools_str,
                d.get("tool_call_id"),
                str(d["active_skill_id"]) if d.get("active_skill_id") else None,
                d.get("status").value if hasattr(d.get("status"), "value") else str(d.get("status", "success")),
                metrics_str,
                d.get("created_at") or now,
            )
        )
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO messages (id, session_id, user_id, parent_id, role, content,
                                  reasoning_content, raw_tool_calls, tool_call_id,
                                  active_skill_id, status, metrics, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                content = excluded.content,
                reasoning_content = excluded.reasoning_content,
                raw_tool_calls = excluded.raw_tool_calls,
                status = excluded.status,
                metrics = coalesce(excluded.metrics, messages.metrics)
            WHERE messages.user_id = excluded.user_id
            """,
            params,
        )


def db_update_message_metrics(message_id: str, metrics: dict[str, Any]) -> bool:
    """更新消息的指标数据（总耗时、Token 用量等）"""
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        metrics_str = json.dumps(metrics, ensure_ascii=False) if metrics else None
        cursor.execute(
            "UPDATE messages SET metrics = ? WHERE id = ?",
            (metrics_str, str(message_id)),
        )
        return cursor.rowcount > 0


def db_prune_messages(session_id: str, user_id: str, parent_id: str) -> int:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT created_at FROM messages WHERE id = ? AND session_id = ? AND user_id = ?",
            (str(parent_id), str(session_id), str(user_id)),
        )
        parent = cursor.fetchone()
        if not parent:
            return 0
        parent_time = parent["created_at"]
        cursor.execute(
            "DELETE FROM messages WHERE session_id = ? AND user_id = ? AND created_at > ?",
            (str(session_id), str(user_id), parent_time),
        )
        return cursor.rowcount


# ==============================================================================
# 4. Model Configs SQLite CRUD
# ==============================================================================
def db_list_models(user_id: str) -> list[dict[str, Any]]:
    from core.crypto import decrypt_secret

    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM model_configs WHERE user_id = ? ORDER BY is_default DESC, updated_at DESC",
            (str(user_id),),
        )
        rows = cursor.fetchall()
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "modelId": r["model_id"],
                "provider": r["provider"],
                "baseUrl": r["base_url"] or "",
                "apiKey": decrypt_secret(r["api_key"] or ""),
                "isDefault": bool(r["is_default"]),
                "temperature": r["temperature"],
                "maxTokens": r["max_tokens"],
                "contextWindow": r["context_window"] if "context_window" in r.keys() and r["context_window"] else 1048576,
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in rows
        ]


def db_upsert_model(user_id: str, data: dict[str, Any]) -> dict[str, Any]:
    from core.crypto import decrypt_secret, encrypt_secret
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        mid = str(data["id"])
        is_def = 1 if data.get("isDefault", False) else 0
        plain_api_key = str(data.get("apiKey") or data.get("api_key") or "").strip()
        encrypted_api_key = encrypt_secret(plain_api_key) if plain_api_key else ""

        # 先检查是否存在归属他人的同 ID 记录，避免误重置当前用户 is_default
        cursor.execute("SELECT user_id FROM model_configs WHERE id = ?", (mid,))
        existing_row = cursor.fetchone()
        if existing_row and str(existing_row["user_id"]) != str(user_id):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的模型配置",
                status_code=403,
            )

        # 如果设为默认，取消其它模型的默认标记
        if is_def:
            cursor.execute(
                "UPDATE model_configs SET is_default = 0 WHERE user_id = ?",
                (str(user_id),),
            )

        cursor.execute(
            """
            INSERT INTO model_configs (id, user_id, name, model_id, provider, base_url, api_key, is_default, temperature, max_tokens, context_window, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                model_id = excluded.model_id,
                provider = excluded.provider,
                base_url = excluded.base_url,
                api_key = excluded.api_key,
                is_default = excluded.is_default,
                temperature = excluded.temperature,
                max_tokens = excluded.max_tokens,
                context_window = excluded.context_window,
                updated_at = excluded.updated_at
            WHERE model_configs.user_id = excluded.user_id
            RETURNING *
            """,
            (
                mid,
                str(user_id),
                data["name"],
                data.get("modelId") or data.get("model_id"),
                data.get("provider", "openai"),
                data.get("baseUrl") or data.get("base_url") or "",
                encrypted_api_key,
                is_def,
                float(data.get("temperature", 0.7)),
                int(data.get("maxTokens") or data.get("max_tokens") or 32768),
                int(data.get("contextWindow") or data.get("context_window") or 1048576),
                data.get("created_at") or now,
                data.get("updated_at") or now,
            ),
        )
        r = cursor.fetchone()
        if r is None:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的模型配置",
                status_code=403,
            )
        return {
            "id": r["id"],
            "name": r["name"],
            "modelId": r["model_id"],
            "provider": r["provider"],
            "baseUrl": r["base_url"] or "",
            "apiKey": decrypt_secret(r["api_key"] or ""),
            "isDefault": bool(r["is_default"]),
            "temperature": r["temperature"],
            "maxTokens": r["max_tokens"],
            "contextWindow": r["context_window"] if "context_window" in r.keys() and r["context_window"] else 1048576,
            "created_at": r["created_at"],
            "updated_at": r["updated_at"],
        }


def db_delete_model(user_id: str, model_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM model_configs WHERE id = ? AND user_id = ?",
            (str(model_id), str(user_id)),
        )
        return cursor.rowcount > 0


# ==============================================================================
# 5. Users SQLite CRUD (单机认证)
# ==============================================================================
def db_get_user_by_account(account: str) -> Optional[dict[str, Any]]:
    clean = account.strip().lower()
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM users WHERE lower(username) = ? OR lower(email) = ? LIMIT 1",
            (clean, clean),
        )
        row = cursor.fetchone()
        return dict(row) if row else None


def db_create_user(user_id: str, username: str, email: Optional[str], password_hash: str) -> dict[str, Any]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            """
            INSERT INTO users (id, username, email, password_hash, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(username) DO UPDATE SET
                password_hash = excluded.password_hash,
                email = coalesce(excluded.email, users.email)
            RETURNING *
            """,
            (str(user_id), username, email, password_hash, now),
        )
        row = cursor.fetchone()
        return dict(row) if row else {}


def db_count_users() -> int:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT count(*) FROM users")
        row = cursor.fetchone()
        return row[0] if row else 0


# ==============================================================================
# 6. Installed Skills SQLite CRUD
# ==============================================================================
def _row_to_installed_skill(r: sqlite3.Row) -> dict[str, Any]:
    keys = r.keys()
    manifest_val = _safe_json_loads(r["manifest"], {}) if r["manifest"] else None
    return {
        "id": r["id"],
        "user_id": r["user_id"],
        "name": r["name"],
        "version": r["version"],
        "storage_path": r["storage_path"],
        "local_dir": r["local_dir"] if "local_dir" in keys else None,
        "manifest": manifest_val,
        "auto_trigger": bool(r["auto_trigger"]),
        "installed_at": r["installed_at"],
    }


def db_list_installed_skills(user_id: str) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM installed_skills WHERE user_id = ? ORDER BY installed_at DESC",
            (str(user_id),),
        )
        return [_row_to_installed_skill(r) for r in cursor.fetchall()]


def db_get_installed_skill_by_id(user_id: str, skill_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM installed_skills WHERE id = ? AND user_id = ?",
            (str(skill_id), str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_installed_skill(r) if r else None


def db_get_installed_skill_by_name(user_id: str, name: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM installed_skills WHERE name = ? AND user_id = ?",
            (name, str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_installed_skill(r) if r else None


def db_insert_installed_skill(data: dict[str, Any]) -> dict[str, Any]:
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        manifest_str = json.dumps(data.get("manifest", {}), ensure_ascii=False)
        sid = str(data.get("id") or uuid.uuid4())
        now = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            """
            INSERT INTO installed_skills (id, user_id, name, version, storage_path, local_dir, manifest, auto_trigger, installed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                version = excluded.version,
                storage_path = excluded.storage_path,
                local_dir = coalesce(excluded.local_dir, installed_skills.local_dir),
                manifest = excluded.manifest,
                auto_trigger = excluded.auto_trigger
            WHERE installed_skills.user_id = excluded.user_id
            RETURNING *
            """,
            (
                sid,
                str(data["user_id"]),
                data["name"],
                data.get("version", "1.0.0"),
                data.get("storage_path"),
                data.get("local_dir"),
                manifest_str,
                1 if data.get("auto_trigger", True) else 0,
                data.get("installed_at") or now,
            ),
        )
        row = cursor.fetchone()
        if row is None:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的已安装技能",
                status_code=403,
            )
        return _row_to_installed_skill(row)


def db_bulk_upsert_installed_skills(items: list[dict[str, Any]]) -> None:
    """单事务批量同步云端已安装技能至本地 SQLite"""
    if not items:
        return
    now = datetime.now(timezone.utc).isoformat()
    params = [
        (
            str(d.get("id") or uuid.uuid4()),
            str(d["user_id"]),
            d["name"],
            d.get("version", "1.0.0"),
            d.get("storage_path"),
            d.get("local_dir"),
            json.dumps(d.get("manifest", {}), ensure_ascii=False),
            1 if d.get("auto_trigger", True) else 0,
            d.get("installed_at") or now,
        )
        for d in items
    ]
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO installed_skills (id, user_id, name, version, storage_path, local_dir, manifest, auto_trigger, installed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                version = excluded.version,
                storage_path = excluded.storage_path,
                local_dir = coalesce(excluded.local_dir, installed_skills.local_dir),
                manifest = excluded.manifest,
                auto_trigger = excluded.auto_trigger
            WHERE installed_skills.user_id = excluded.user_id
            """,
            params,
        )


def db_update_installed_skill_auto_trigger(user_id: str, skill_id: str, auto_trigger: bool) -> Optional[dict[str, Any]]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            UPDATE installed_skills
            SET auto_trigger = ?
            WHERE id = ? AND user_id = ?
            RETURNING *
            """,
            (1 if auto_trigger else 0, str(skill_id), str(user_id)),
        )
        row = cursor.fetchone()
        return _row_to_installed_skill(row) if row else None


def db_delete_installed_skill(user_id: str, skill_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM installed_skills WHERE id = ? AND user_id = ?",
            (str(skill_id), str(user_id)),
        )
        return cursor.rowcount > 0


# ==============================================================================
# 7. MCP Connections SQLite CRUD（统一 connection_config / enabled / status 契约）
# ==============================================================================
def _row_to_mcp_connection(r: sqlite3.Row) -> dict[str, Any]:
    keys = r.keys()
    raw_cfg = None
    if "connection_config" in keys and r["connection_config"]:
        raw_cfg = r["connection_config"]
    elif "config" in keys and r["config"]:
        raw_cfg = r["config"]
    cfg = _safe_json_loads(raw_cfg, {}) if raw_cfg else {}
    tools = _safe_json_loads(r["tools"], []) if r["tools"] else []
    enabled_val = bool(r["enabled"]) if "enabled" in keys and r["enabled"] is not None else True
    return {
        "id": r["id"],
        "user_id": r["user_id"],
        "name": r["name"],
        "connection_type": r["connection_type"],
        "connection_config": cfg,
        "enabled": enabled_val,
        "status": r["status"] or "disconnected",
        "tools": tools,
        "error_message": r["error_message"],
        "created_at": r["created_at"],
        "updated_at": r["updated_at"],
    }


def db_list_mcp_connections(user_id: str) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM mcp_connections WHERE user_id = ? ORDER BY created_at ASC",
            (str(user_id),),
        )
        return [_row_to_mcp_connection(r) for r in cursor.fetchall()]


def db_get_mcp_connection_by_id(user_id: str, server_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM mcp_connections WHERE id = ? AND user_id = ?",
            (str(server_id), str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_mcp_connection(r) if r else None


def db_get_mcp_connection_by_name(user_id: str, name: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM mcp_connections WHERE name = ? AND user_id = ?",
            (name, str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_mcp_connection(r) if r else None


def db_create_mcp_connection(data: dict[str, Any]) -> dict[str, Any]:
    from core.exceptions import AppException, ErrorCode

    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        cfg_obj = data.get("connection_config")
        if cfg_obj is None:
            cfg_obj = data.get("config", {})
        cfg_str = json.dumps(cfg_obj or {}, ensure_ascii=False)
        tools_str = json.dumps(data.get("tools", []), ensure_ascii=False)
        sid = str(data.get("id") or uuid.uuid4())
        enabled_int = 1 if data.get("enabled", True) else 0
        cursor.execute(
            """
            INSERT INTO mcp_connections (
                id, user_id, name, connection_type, connection_config,
                enabled, status, tools, error_message, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                connection_type = excluded.connection_type,
                connection_config = excluded.connection_config,
                enabled = excluded.enabled,
                status = excluded.status,
                tools = excluded.tools,
                error_message = excluded.error_message,
                updated_at = excluded.updated_at
            WHERE mcp_connections.user_id = excluded.user_id
            RETURNING *
            """,
            (
                sid,
                str(data["user_id"]),
                data["name"],
                data["connection_type"],
                cfg_str,
                enabled_int,
                data.get("status", "disconnected"),
                tools_str,
                data.get("error_message"),
                data.get("created_at") or now,
                data.get("updated_at") or now,
            ),
        )
        row = cursor.fetchone()
        if row is None:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message="无权覆写或修改他人名下的 MCP 连接节点",
                status_code=403,
            )
        return _row_to_mcp_connection(row)


def db_bulk_upsert_mcp_connections(items: list[dict[str, Any]]) -> None:
    """单事务批量同步云端 MCP 节点至本地 SQLite"""
    if not items:
        return
    now = datetime.now(timezone.utc).isoformat()
    params = []
    for d in items:
        cfg_obj = d.get("connection_config")
        if cfg_obj is None:
            cfg_obj = d.get("config", {})
        params.append(
            (
                str(d.get("id") or uuid.uuid4()),
                str(d["user_id"]),
                d["name"],
                d["connection_type"],
                json.dumps(cfg_obj or {}, ensure_ascii=False),
                1 if d.get("enabled", True) else 0,
                d.get("status", "disconnected"),
                json.dumps(d.get("tools", []), ensure_ascii=False),
                d.get("error_message"),
                d.get("created_at") or now,
                d.get("updated_at") or now,
            )
        )
    with get_db_write_connection() as conn:
        conn.executemany(
            """
            INSERT INTO mcp_connections (
                id, user_id, name, connection_type, connection_config,
                enabled, status, tools, error_message, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                connection_type = excluded.connection_type,
                connection_config = excluded.connection_config,
                enabled = excluded.enabled,
                status = excluded.status,
                tools = excluded.tools,
                error_message = excluded.error_message,
                updated_at = excluded.updated_at
            WHERE mcp_connections.user_id = excluded.user_id
            """,
            params,
        )


def db_update_mcp_connection(user_id: str, server_id: str, data: dict[str, Any]) -> Optional[dict[str, Any]]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        updates = ["updated_at = ?"]
        params: list[Any] = [now]
        if "name" in data:
            updates.append("name = ?")
            params.append(data["name"])
        if "connection_type" in data:
            updates.append("connection_type = ?")
            params.append(data["connection_type"])
        if "connection_config" in data or "config" in data:
            cfg_obj = data.get("connection_config") if "connection_config" in data else data.get("config")
            updates.append("connection_config = ?")
            params.append(json.dumps(cfg_obj or {}, ensure_ascii=False))
        if "enabled" in data:
            updates.append("enabled = ?")
            params.append(1 if data["enabled"] else 0)
        if "status" in data:
            updates.append("status = ?")
            params.append(data["status"])
        if "tools" in data:
            updates.append("tools = ?")
            params.append(json.dumps(data["tools"], ensure_ascii=False))
        if "error_message" in data:
            updates.append("error_message = ?")
            params.append(data["error_message"])

        params.extend([str(server_id), str(user_id)])
        cursor.execute(
            f"UPDATE mcp_connections SET {', '.join(updates)} WHERE id = ? AND user_id = ? RETURNING *",
            params,
        )
        row = cursor.fetchone()
        return _row_to_mcp_connection(row) if row else None


def db_delete_mcp_connection(user_id: str, server_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM mcp_connections WHERE id = ? AND user_id = ?",
            (str(server_id), str(user_id)),
        )
        return cursor.rowcount > 0


# ==============================================================================
# 8. My Plugins SQLite CRUD
# ==============================================================================
def _row_to_my_plugin(r: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": r["id"],
        "user_id": r["user_id"],
        "name": r["name"],
        "manifest": _safe_json_loads(r["manifest"], {}) if r["manifest"] else {},
        "storage_path": r["storage_path"],
        "status": r["status"],
        "created_at": r["created_at"],
    }


def db_list_my_plugins(user_id: str) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM my_plugins WHERE user_id = ? ORDER BY created_at DESC",
            (str(user_id),),
        )
        return [_row_to_my_plugin(r) for r in cursor.fetchall()]


def db_get_my_plugin_by_id(user_id: str, plugin_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM my_plugins WHERE id = ? AND user_id = ?",
            (str(plugin_id), str(user_id)),
        )
        r = cursor.fetchone()
        return _row_to_my_plugin(r) if r else None


def db_create_my_plugin(data: dict[str, Any]) -> dict[str, Any]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        sid = str(data.get("id") or uuid.uuid4())
        man_str = json.dumps(data.get("manifest", {}), ensure_ascii=False)
        cursor.execute(
            """
            INSERT INTO my_plugins (id, user_id, name, manifest, storage_path, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                manifest = excluded.manifest,
                storage_path = excluded.storage_path,
                status = excluded.status
            WHERE my_plugins.user_id = excluded.user_id
            RETURNING *
            """,
            (
                sid,
                str(data["user_id"]),
                data["name"],
                man_str,
                data.get("storage_path"),
                data.get("status", "draft"),
                data.get("created_at") or now,
            ),
        )
        row = cursor.fetchone()
        return _row_to_my_plugin(row) if row else data


def db_delete_my_plugin(user_id: str, plugin_id: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "DELETE FROM my_plugins WHERE id = ? AND user_id = ?",
            (str(plugin_id), str(user_id)),
        )
        return cursor.rowcount > 0


# ==============================================================================
# 9. Usage Logs SQLite CRUD
# ==============================================================================
def db_insert_usage_log(data: dict[str, Any]) -> dict[str, Any]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        sid = str(data.get("id") or uuid.uuid4())
        cursor.execute(
            """
            INSERT INTO usage_logs (id, user_id, session_id, skill_id, model, input_tokens, output_tokens, cost_usd, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                sid,
                str(data["user_id"]),
                str(data["session_id"]) if data.get("session_id") else None,
                str(data["skill_id"]) if data.get("skill_id") else None,
                data.get("model", "gpt-4o"),
                int(data.get("input_tokens", 0)),
                int(data.get("output_tokens", 0)),
                float(data.get("cost_usd", 0.0)),
                data.get("created_at") or now,
            ),
        )
    data["id"] = sid
    return data


def db_get_usage_summary(user_id: str) -> dict[str, Any]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT 
                coalesce(sum(input_tokens), 0) as total_in,
                coalesce(sum(output_tokens), 0) as total_out,
                coalesce(sum(cost_usd), 0.0) as total_cost,
                count(*) as total_requests
            FROM usage_logs WHERE user_id = ?
            """,
            (str(user_id),),
        )
        r = cursor.fetchone()
        return {
            "total_tokens": (r["total_in"] + r["total_out"]) if r else 0,
            "input_tokens": r["total_in"] if r else 0,
            "output_tokens": r["total_out"] if r else 0,
            "total_cost_usd": round(r["total_cost"], 4) if r else 0.0,
            "total_requests": r["total_requests"] if r else 0,
        }


def db_list_usage_logs(user_id: str, limit: int = 500) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM usage_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
            (str(user_id), limit),
        )
        rows = cursor.fetchall()
        return [dict(r) for r in rows]


# ==============================================================================
# 10. File Snapshots SQLite CRUD
# ==============================================================================
def db_insert_file_snapshot(data: dict[str, Any]) -> dict[str, Any]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        sid = str(data.get("id") or f"snap-{uuid.uuid4().hex[:12]}")
        existed_raw = data.get("existed_before")
        if existed_raw is None:
            existed_int = 1
        else:
            existed_int = 1 if bool(existed_raw) else 0
        cursor.execute(
            """
            INSERT INTO file_snapshots (
                id, session_id, turn_id, tool_call_id, file_path,
                original_content, modified_content, unified_diff,
                shadow_commit_hash, existed_before, post_write_sha256,
                status, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                modified_content = excluded.modified_content,
                unified_diff = excluded.unified_diff,
                shadow_commit_hash = excluded.shadow_commit_hash,
                existed_before = excluded.existed_before,
                post_write_sha256 = excluded.post_write_sha256
            """,
            (
                sid,
                str(data["session_id"]),
                data.get("turn_id"),
                data.get("tool_call_id"),
                str(data["file_path"]),
                data.get("original_content"),
                data.get("modified_content"),
                data.get("unified_diff"),
                data.get("shadow_commit_hash"),
                existed_int,
                data.get("post_write_sha256"),
                data.get("status", "applied"),
                data.get("created_at") or now,
            ),
        )
    data["id"] = sid
    return data


def db_get_file_snapshot(patch_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM file_snapshots WHERE id = ?", (str(patch_id),))
        r = cursor.fetchone()
        return dict(r) if r else None


def db_get_latest_file_snapshot(session_id: str, file_path: Optional[str] = None) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        if file_path:
            cursor.execute(
                "SELECT * FROM file_snapshots WHERE session_id = ? AND file_path = ? ORDER BY created_at DESC LIMIT 1",
                (str(session_id), str(file_path)),
            )
        else:
            cursor.execute(
                "SELECT * FROM file_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT 1",
                (str(session_id),),
            )
        r = cursor.fetchone()
        return dict(r) if r else None


def db_update_file_snapshot_status(patch_id: str, status: str) -> bool:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE file_snapshots SET status = ? WHERE id = ?",
            (str(status), str(patch_id)),
        )
        return cursor.rowcount > 0


def db_list_file_snapshots(session_id: str, limit: int = 50) -> list[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM file_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
            (str(session_id), limit),
        )
        return [dict(r) for r in cursor.fetchall()]


# ==============================================================================
# 11. Agent Goals SQLite CRUD
# ==============================================================================
def db_upsert_agent_goal(data: dict[str, Any]) -> dict[str, Any]:
    with get_db_write_connection() as conn:
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat()
        gid = str(data.get("id") or f"goal-{data.get('session_id', 'default')}")
        cursor.execute(
            """
            INSERT INTO agent_goals (id, session_id, mode, lifecycle_state, proposed_plan, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                mode = excluded.mode,
                lifecycle_state = excluded.lifecycle_state,
                proposed_plan = excluded.proposed_plan,
                updated_at = excluded.updated_at
            RETURNING *
            """,
            (
                gid,
                str(data["session_id"]),
                data.get("mode", "act"),
                data.get("lifecycle_state", "IDLE"),
                data.get("proposed_plan"),
                data.get("updated_at") or now,
            ),
        )
        row = cursor.fetchone()
        return dict(row) if row else data


def db_get_agent_goal(session_id: str) -> Optional[dict[str, Any]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT * FROM agent_goals WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1",
            (str(session_id),),
        )
        r = cursor.fetchone()
        return dict(r) if r else None



