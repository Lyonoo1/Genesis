"""Phase 2.1 双模数据库（SQLite + PostgreSQL 迁移脚本）一致性、并发防锁死与仓储 Bug 回归测试"""

import concurrent.futures
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from core.sqlite_db import (
    _resolve_db_path,
    db_create_mcp_connection,
    db_delete_project,
    db_delete_session,
    db_get_mcp_connection_by_id,
    db_insert_installed_skill,
    db_insert_usage_log,
    db_upsert_project,
    db_upsert_session,
    get_db_connection,
    init_sqlite_db,
)
from models.schemas.mcp import McpServerCreate, McpServerResponse
from models.schemas.session import CapabilityItem, SessionCreate
from models.schemas.usage import UsageLogCreate
from repositories.mcp_repository import McpRepository
from repositories.session_repository import SessionRepository
from repositories.usage_repository import UsageRepository


def _parse_pg_migration_schema(migrations_dir: Path) -> dict[str, set[str]]:
    """从 migrations/*.sql 提取 PostgreSQL 所有表及列定义集合，用于与 SQLite 实时 Schema 做自动化一致性比对"""
    tables: dict[str, set[str]] = {}
    sql_files = sorted(migrations_dir.glob("*.sql"))
    assert sql_files, "未找到任何 SQL 迁移脚本"

    create_re = re.compile(
        r"create\s+table\s+if\s+not\s+exists\s+([a-zA-Z0-9_]+)\s*\((.*?)\);",
        re.IGNORECASE | re.DOTALL,
    )
    alter_re = re.compile(
        r"alter\s+table\s+([a-zA-Z0-9_]+)\s+add\s+column\s+if\s+not\s+exists\s+([a-zA-Z0-9_]+)\b",
        re.IGNORECASE,
    )

    for sql_file in sql_files:
        text = sql_file.read_text(encoding="utf-8")
        # 去除行注释
        clean_lines = [line.split("--", 1)[0] for line in text.splitlines()]
        clean_sql = "\n".join(clean_lines)

        for match in create_re.finditer(clean_sql):
            tbl = match.group(1).lower()
            body = match.group(2)
            cols = tables.setdefault(tbl, set())
            for raw_line in body.splitlines():
                line = raw_line.strip().rstrip(",")
                if not line:
                    continue
                first_token = line.split()[0].lower()
                if first_token.startswith(("primary", "unique", "constraint", "foreign", "check")):
                    continue
                cols.add(first_token.strip('"'))

        for match in alter_re.finditer(clean_sql):
            tbl = match.group(1).lower()
            col = match.group(2).lower().strip('"')
            tables.setdefault(tbl, set()).add(col)

    return tables


def _inspect_sqlite_schema() -> dict[str, set[str]]:
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
        table_names = [row["name"] for row in cursor.fetchall()]
        result: dict[str, set[str]] = {}
        for tbl in table_names:
            cursor.execute(f"PRAGMA table_info({tbl});")
            result[tbl.lower()] = {col["name"].lower() for col in cursor.fetchall()}
        return result


def test_sqlite_and_postgres_migrations_schema_parity(monkeypatch, tmp_path):
    """核心一致性门禁：SQLite 与 PostgreSQL 迁移脚本的表集合和列集合必须双向对齐"""
    db_file = tmp_path / "parity.db"
    monkeypatch.setenv("SQLITE_DB_PATH", str(db_file))
    init_sqlite_db()

    sqlite_schema = _inspect_sqlite_schema()
    migrations_dir = Path(__file__).resolve().parent.parent / "migrations"
    pg_schema = _parse_pg_migration_schema(migrations_dir)

    assert set(sqlite_schema.keys()) == set(pg_schema.keys()), (
        f"表集合漂移: sqlite_only={set(sqlite_schema) - set(pg_schema)}, "
        f"pg_only={set(pg_schema) - set(sqlite_schema)}"
    )

    for tbl in sorted(sqlite_schema.keys()):
        sqlite_cols = sqlite_schema[tbl]
        pg_cols = pg_schema[tbl]
        assert sqlite_cols == pg_cols, (
            f"表 [{tbl}] 列定义漂移: sqlite_only={sqlite_cols - pg_cols}, pg_only={pg_cols - sqlite_cols}"
        )

    # 校验 004 迁移脚本为 session_capabilities 补齐了 RLS policy
    sql_004 = (migrations_dir / "004_dual_mode_alignment.sql").read_text(encoding="utf-8").lower()
    assert 'on session_capabilities' in sql_004
    assert 'create policy "users manage own session_capabilities"' in sql_004


def test_resolve_db_path_uses_platformdirs_and_never_copies_source_db(monkeypatch, tmp_path):
    """未配置 SQLITE_DB_PATH / GENESIS_DATA_DIR 时应走 platformdirs，且不拷贝源码 genesis.db"""
    monkeypatch.delenv("SQLITE_DB_PATH", raising=False)
    monkeypatch.delenv("GENESIS_DATA_DIR", raising=False)
    fake_user_dir = tmp_path / "app_support_genesis"
    monkeypatch.setattr("core.sqlite_db.user_data_dir", lambda *args, **kwargs: str(fake_user_dir))

    resolved = _resolve_db_path()
    assert resolved == fake_user_dir / "genesis.db"
    assert fake_user_dir.is_dir()

    # 配置 GENESIS_DATA_DIR 时也不应从源码目录静默复制旧库
    isolated_dir = tmp_path / "desktop_data"
    monkeypatch.setenv("GENESIS_DATA_DIR", str(isolated_dir))
    resolved_desktop = _resolve_db_path()
    assert resolved_desktop == isolated_dir / "genesis.db"
    assert not resolved_desktop.exists()


@pytest.mark.anyio
async def test_mcp_sqlite_persistence_matches_response_schema(monkeypatch, tmp_path):
    """真实 SQLite 持久化 MCP 节点必须与 McpServerResponse 完整匹配，绝不触发 500"""
    monkeypatch.setenv("SQLITE_DB_PATH", str(tmp_path / "mcp.db"))
    init_sqlite_db()

    uid = str(uuid.uuid4())
    repo = McpRepository(client=None)
    created = await repo.create(
        user_id=uid,
        server_in=McpServerCreate(
            name="docs-mcp",
            connection_type="remote_url",
            endpoint="https://mcp.example.com/sse",
            enabled=True,
        ),
        tools=[{"name": "search", "description": "search docs", "enabled": True}],
    )

    resp = McpServerResponse.model_validate(created)
    assert resp.connection_config == {"endpoint": "https://mcp.example.com/sse"}
    assert resp.enabled is True
    assert resp.status == "connected"

    listed = await repo.list_by_user(uid)
    assert len(listed) == 1
    assert McpServerResponse.model_validate(listed[0]).connection_config["endpoint"] == "https://mcp.example.com/sse"

    # 兼容历史 dict 传参（含旧 config 键）
    legacy_id = str(uuid.uuid4())
    legacy_saved = db_create_mcp_connection(
        {
            "id": legacy_id,
            "user_id": uid,
            "name": "legacy-node",
            "connection_type": "remote_url",
            "config": {"endpoint": "https://legacy.example.com"},
        }
    )
    fetched = db_get_mcp_connection_by_id(uid, legacy_id)
    assert fetched is not None
    assert fetched["connection_config"] == {"endpoint": "https://legacy.example.com"}
    assert legacy_saved["enabled"] is True


@pytest.mark.anyio
async def test_session_capabilities_persist_in_sqlite(monkeypatch, tmp_path):
    """单机 SQLite 模式下 session_capabilities 应可读写持久化"""
    monkeypatch.setenv("SQLITE_DB_PATH", str(tmp_path / "caps.db"))
    init_sqlite_db()

    uid = str(uuid.uuid4())
    repo = SessionRepository(client=None)
    sess = await repo.create(uid, SessionCreate(title="Cap Test"))
    cap_id = uuid.uuid4()

    updated = await repo.update_capabilities(
        uid,
        sess["id"],
        [CapabilityItem(capability_type="mcp", capability_id=cap_id, enabled=False)],
    )
    assert len(updated) == 1
    assert updated[0]["enabled"] is False

    fetched = await repo.get_capabilities(uid, sess["id"])
    assert len(fetched) == 1
    assert fetched[0]["capability_id"] == str(cap_id)
    assert fetched[0]["enabled"] is False


def test_delete_project_and_session_return_true_without_children(monkeypatch, tmp_path):
    """修复删除返回值 Bug：无子会话的项目与无消息的会话删除时必须返回 True"""
    monkeypatch.setenv("SQLITE_DB_PATH", str(tmp_path / "delete.db"))
    init_sqlite_db()

    uid = str(uuid.uuid4())
    pid = str(uuid.uuid4())
    sid = str(uuid.uuid4())

    db_upsert_project({"id": pid, "user_id": uid, "name": "Empty Project"})
    assert db_delete_project(uid, pid) is True
    assert db_delete_project(uid, pid) is False

    db_upsert_session({"id": sid, "user_id": uid, "title": "Empty Session"})
    assert db_delete_session(uid, sid) is True
    assert db_delete_session(uid, sid) is False


def test_sqlite_concurrent_writes_never_raise_database_locked(monkeypatch, tmp_path):
    """高并发多线程写入验证：BEGIN IMMEDIATE + 写锁保护下不应抛出 database is locked"""
    monkeypatch.setenv("SQLITE_DB_PATH", str(tmp_path / "concurrent.db"))
    init_sqlite_db()

    uid = str(uuid.uuid4())

    def _worker(idx: int) -> str:
        sid = str(uuid.uuid4())
        db_upsert_session({"id": sid, "user_id": uid, "title": f"Session {idx}"})
        return sid

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(_worker, range(48)))

    assert len(results) == 48


@pytest.mark.anyio
async def test_usage_repository_uuid_range_filter_and_skill_name(monkeypatch, tmp_path):
    """验证 UsageRepository：标准 UUID、range_type 真实时间窗口过滤、移除硬编码日期并解析真实 skill_name"""
    monkeypatch.setenv("SQLITE_DB_PATH", str(tmp_path / "usage.db"))
    init_sqlite_db()

    uid = str(uuid.uuid4())
    sess_id = uuid.uuid4()
    skill_id = uuid.uuid4()

    db_insert_installed_skill(
        {
            "id": str(skill_id),
            "user_id": uid,
            "name": "ast-reviewer",
            "version": "1.0.0",
            "storage_path": "skills/ast.zip",
            "manifest": {},
        }
    )

    repo = UsageRepository(client=None)
    created = await repo.create(
        user_id=uid,
        usage_in=UsageLogCreate(
            session_id=sess_id,
            skill_id=skill_id,
            model="gpt-4o",
            input_tokens=100,
            output_tokens=50,
        ),
        cost_usd=0.01,
    )
    # 主键必须是合法 UUID（不能带 log- 前缀）
    parsed_uuid = uuid.UUID(created["id"])
    assert str(parsed_uuid) == created["id"]

    # 插入一条 45 天前的旧记录，验证 range_type="week"/"month" 过滤掉它而 "year" 包含它
    old_ts = (datetime.now(timezone.utc) - timedelta(days=45)).isoformat()
    db_insert_usage_log(
        {
            "id": str(uuid.uuid4()),
            "user_id": uid,
            "session_id": str(sess_id),
            "skill_id": str(skill_id),
            "model": "gpt-4o",
            "input_tokens": 900,
            "output_tokens": 100,
            "cost_usd": 0.5,
            "created_at": old_ts,
        }
    )

    month_summary = await repo.get_summary(uid, range_type="month")
    assert month_summary.total_input_tokens == 100
    assert month_summary.total_output_tokens == 50
    assert len(month_summary.top_skills) == 1
    assert month_summary.top_skills[0].skill_name == "ast-reviewer"
    assert all(p.date != "2026-09-15" for p in month_summary.daily_points)

    year_summary = await repo.get_summary(uid, range_type="year")
    assert year_summary.total_input_tokens == 1000
    assert year_summary.total_output_tokens == 150
