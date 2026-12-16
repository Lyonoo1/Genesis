import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from supabase import Client

from core.config import settings
from core.database import get_supabase_client
from core.sqlite_db import (
    db_insert_usage_log,
    db_list_installed_skills,
    db_list_usage_logs,
    run_db,
)
from models.schemas.usage import (
    UsageLogCreate,
    DailyUsagePoint,
    TopSkillUsage,
    UsageSummaryResponse,
)

logger = logging.getLogger("genesis.repo.usage")

_RANGE_DAYS: dict[str, int] = {
    "day": 1,
    "today": 1,
    "week": 7,
    "month": 30,
    "quarter": 90,
    "year": 365,
}


def _parse_iso_datetime(raw: Optional[str]) -> Optional[datetime]:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


class UsageRepository:
    """用量与成本数据访问仓储（SQLite + Supabase 双模兼容）"""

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

    async def create(
        self, user_id: str, usage_in: UsageLogCreate, cost_usd: float
    ) -> dict[str, Any]:
        """向 usage_logs 插入一条用量记录（主键采用标准 UUID 兼容 PostgreSQL uuid 列）"""
        payload = {
            "id": str(uuid.uuid4()),
            "user_id": str(user_id),
            "session_id": str(usage_in.session_id) if usage_in.session_id else None,
            "skill_id": str(usage_in.skill_id) if usage_in.skill_id else None,
            "model": usage_in.model,
            "input_tokens": usage_in.input_tokens,
            "output_tokens": usage_in.output_tokens,
            "cost_usd": cost_usd,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

        await run_db(db_insert_usage_log, payload)

        if settings.has_active_supabase and self.client:
            try:
                await asyncio.to_thread(
                    lambda: self.client.table("usage_logs").insert(payload).execute()
                )
            except Exception:
                logger.warning("同步写入云端 usage_logs 失败", exc_info=True)

        return payload

    async def list_by_user(self, user_id: str, limit: int = 500) -> list[dict[str, Any]]:
        """拉取指定用户近期的用量明细记录"""
        logs = await run_db(db_list_usage_logs, str(user_id), limit)
        if logs:
            return logs

        if settings.has_active_supabase and self.client:
            try:
                res = await asyncio.to_thread(
                    lambda: self.client.table("usage_logs")
                    .select("*")
                    .eq("user_id", str(user_id))
                    .order("created_at", desc=True)
                    .limit(limit)
                    .execute()
                )
                if res.data:
                    return res.data
            except Exception:
                logger.warning("拉取云端 usage_logs 失败", exc_info=True)

        return []

    async def get_summary(self, user_id: str, range_type: str = "month") -> UsageSummaryResponse:
        """按时间范围聚合生成仪表盘数据（兼容 SQLite 与 PostgreSQL）"""
        logs = await self.list_by_user(user_id=user_id, limit=2000)

        now_utc = datetime.now(timezone.utc)
        range_key = (range_type or "month").strip().lower()
        cutoff: Optional[datetime] = None
        if range_key in _RANGE_DAYS:
            cutoff = now_utc - timedelta(days=_RANGE_DAYS[range_key])

        # 预加载已安装技能名称映射，避免将 skill_name 错误地赋值为 model
        skill_name_by_id: dict[str, str] = {}
        try:
            installed = await run_db(db_list_installed_skills, str(user_id))
            for item in installed:
                if item.get("id") and item.get("name"):
                    skill_name_by_id[str(item["id"])] = str(item["name"])
        except Exception:
            logger.warning("加载用户技能名称映射失败，将使用降级名称", exc_info=True)

        total_in = 0
        total_out = 0
        total_cost = 0.0

        daily_map: dict[str, dict[str, Any]] = {}
        skill_map: dict[str, dict[str, Any]] = {}
        fallback_day = now_utc.strftime("%Y-%m-%d")

        for log in logs:
            created_at_str = log.get("created_at") or ""
            created_dt = _parse_iso_datetime(created_at_str)
            if cutoff is not None and created_dt is not None and created_dt < cutoff:
                continue

            inp = int(log.get("input_tokens") or 0)
            out = int(log.get("output_tokens") or 0)
            cost = float(log.get("cost_usd") or 0.0)

            total_in += inp
            total_out += out
            total_cost += cost

            # 按日期统计 YYYY-MM-DD
            if created_dt is not None:
                day_str = created_dt.strftime("%Y-%m-%d")
            elif len(created_at_str) >= 10:
                day_str = created_at_str[:10]
            else:
                day_str = fallback_day

            if day_str not in daily_map:
                daily_map[day_str] = {
                    "date": day_str,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cost_usd": 0.0,
                }
            daily_map[day_str]["input_tokens"] += inp
            daily_map[day_str]["output_tokens"] += out
            daily_map[day_str]["cost_usd"] += cost

            # 按 Skill 统计（使用真实技能名，而非误用 model 字段）
            skill_id = log.get("skill_id")
            if skill_id:
                s_key = str(skill_id)
                if s_key not in skill_map:
                    resolved_name = (
                        log.get("skill_name")
                        or skill_name_by_id.get(s_key)
                        or f"Skill {s_key[:8]}"
                    )
                    skill_map[s_key] = {
                        "skill_id": s_key,
                        "skill_name": str(resolved_name),
                        "call_count": 0,
                        "total_tokens": 0,
                        "cost_usd": 0.0,
                    }
                skill_map[s_key]["call_count"] += 1
                skill_map[s_key]["total_tokens"] += inp + out
                skill_map[s_key]["cost_usd"] += cost

        daily_points = [
            DailyUsagePoint(
                date=v["date"],
                input_tokens=v["input_tokens"],
                output_tokens=v["output_tokens"],
                cost_usd=round(v["cost_usd"], 6),
            )
            for v in sorted(daily_map.values(), key=lambda x: x["date"])
        ]

        top_skills = [
            TopSkillUsage(
                skill_id=v["skill_id"],
                skill_name=v["skill_name"],
                call_count=v["call_count"],
                total_tokens=v["total_tokens"],
                cost_usd=round(v["cost_usd"], 6),
            )
            for v in sorted(
                skill_map.values(), key=lambda x: x["cost_usd"], reverse=True
            )[:5]
        ]

        return UsageSummaryResponse(
            total_input_tokens=total_in,
            total_output_tokens=total_out,
            total_cost_usd=round(total_cost, 6),
            daily_points=daily_points,
            top_skills=top_skills,
        )


usage_repository = UsageRepository()

