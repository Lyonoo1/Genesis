-- ==============================================================================
-- Genesis Database Migration: 005_safe_snapshot_metadata.sql
-- 为 file_snapshots 补充安全回滚元数据列（existed_before, post_write_sha256）
-- ==============================================================================

alter table file_snapshots add column if not exists existed_before boolean default true;
alter table file_snapshots add column if not exists post_write_sha256 text;
