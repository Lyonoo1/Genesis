-- ==============================================================================
-- Genesis Database Migration: 004_dual_mode_alignment.sql
-- 双向对齐 PostgreSQL (Supabase) 与本地 SQLite 的全部 13 张核心表、列与 RLS 策略
-- ==============================================================================

-- 1. 补齐 projects 表
create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  icon text,
  description text,
  folder_name text,
  folder_path text,
  is_expanded boolean not null default true,
  is_archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_projects_user on projects(user_id, created_at desc);

-- 2. 补齐 model_configs 表
create table if not exists model_configs (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  model_id text not null,
  provider text not null default 'openai',
  base_url text,
  api_key text,
  is_default boolean not null default false,
  temperature double precision default 0.7,
  max_tokens integer default 10000,
  context_window integer default 1048576,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_model_configs_user on model_configs(user_id, updated_at desc);

-- 3. 补齐 users 表（用于自托管 PostgreSQL 独立认证双模对齐）
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  email text unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

-- 4. 补齐 sessions 缺失列 (project_id, is_archived)
alter table sessions add column if not exists project_id uuid references projects(id) on delete set null;
alter table sessions add column if not exists is_archived boolean not null default false;
create index if not exists idx_sessions_project on sessions(project_id);

-- 5. 补齐 messages 缺失列 (metrics)
alter table messages add column if not exists metrics jsonb null;

-- 6. 补齐 mcp_connections 缺失列 (status, error_message, updated_at)
alter table mcp_connections add column if not exists status text not null default 'disconnected';
alter table mcp_connections add column if not exists error_message text null;
alter table mcp_connections add column if not exists updated_at timestamptz not null default now();

-- 7. 补齐 RLS 与隔离策略（含 001 中遗漏的 session_capabilities 策略）
alter table projects enable row level security;
alter table model_configs enable row level security;
alter table file_snapshots enable row level security;
alter table agent_goals enable row level security;
alter table permission_rules enable row level security;

drop policy if exists "Users manage own projects" on projects;
create policy "Users manage own projects" on projects
  for all using (auth.uid() = user_id);

drop policy if exists "Users manage own model_configs" on model_configs;
create policy "Users manage own model_configs" on model_configs
  for all using (auth.uid() = user_id);

drop policy if exists "Users manage own session_capabilities" on session_capabilities;
create policy "Users manage own session_capabilities" on session_capabilities
  for all using (
    exists (
      select 1 from sessions s
      where s.id = session_capabilities.session_id
        and s.user_id = auth.uid()
    )
  );

drop policy if exists "Users manage own file_snapshots" on file_snapshots;
create policy "Users manage own file_snapshots" on file_snapshots
  for all using (
    exists (
      select 1 from sessions s
      where s.id::text = file_snapshots.session_id
        and s.user_id = auth.uid()
    )
  );

drop policy if exists "Users manage own agent_goals" on agent_goals;
create policy "Users manage own agent_goals" on agent_goals
  for all using (
    exists (
      select 1 from sessions s
      where s.id::text = agent_goals.session_id
        and s.user_id = auth.uid()
    )
  );

drop policy if exists "Users manage own permission_rules" on permission_rules;
create policy "Users manage own permission_rules" on permission_rules
  for all using (auth.uid()::text = user_id);
