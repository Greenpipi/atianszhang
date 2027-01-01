-- ============================================================
-- 财务管家 · Supabase 建表脚本（单语句兼容版）
-- 你的项目执行通道一次只接受一条 SQL（多语句报 Only singular query allowed）
-- 因此分两步运行，每步都是单条语句：
--
--   第 1 步：把本文件全部内容粘贴进 SQL Editor，点 Run（无输出即成功）
--   第 2 步：新建查询，粘贴下面这一行，点 Run，看到 done 即建表成功
--       select public.setup_finance_tables();
--
-- 幂等安全：重复执行不会报错，只会补齐缺失的表/列/策略。
-- ============================================================
create or replace function public.setup_finance_tables() returns text
language plpgsql
as $fn$
begin
  execute $ddl$ create table if not exists ledgers (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null,
    type text not null default 'personal',
    kind text not null default '',
    icon text not null default '',
    color text not null default '',
    sort integer not null default 0,
    archived boolean not null default false,
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists categories (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    name text not null,
    kind text not null default 'expense',
    subs jsonb not null default '[]'::jsonb,
    icon text not null default '',
    sort integer not null default 0,
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists records (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    amount numeric not null default 0,
    note text not null default '',
    favorite boolean not null default false,
    rating integer not null default 0,
    date text not null default '',
    image text,
    kind text not null default 'expense',
    status text not null default '',
    images text[] not null default '{}'::text[],
    purchase_platform text not null default '',
    attribute text not null default '',
    status_since text not null default '',
    remark text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists budgets (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    amount numeric not null default 0,
    month text not null default '',
    note text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists templates (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    label text not null default '',
    section text not null default '',
    emoji text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 周期性待办账单（与 records 分开存储；确认入账时才写入 records）
  execute $ddl$ create table if not exists bills (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null default '',
    kind text not null default 'expense',
    cat text not null default '',
    sub text not null default '',
    btype text not null default '',
    custom_type text not null default '',
    cycle text not null default 'monthly',
    cycle_months integer not null default 1,
    due_day integer not null default 1,
    due_month integer not null default 1,
    remind_time text not null default '09:00',
    start_date text not null default '',
    end_mode text not null default 'never',
    end_date text not null default '',
    preset_amount numeric,
    paused boolean not null default false,
    paid_period text not null default '',
    paid_amount numeric,
    paid_record_id uuid,
    paid_at timestamptz,
    payment_method text not null default 'manual',
    paid_by text not null default '',
    note text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 顶部横幅配置（每用户一行，banner 图 + 位置）
  execute $ddl$ create table if not exists banners (
    user_id uuid primary key references auth.users(id) on delete cascade,
    img text not null default '',
    pos_x double precision not null default 50,
    pos_y double precision not null default 30,
    updated_at timestamptz not null default now()
  ) $ddl$;

  -- 旅行账本整册状态（每用户一行 JSON，跨设备同步）
  execute $ddl$ create table if not exists travel_state (
    user_id uuid primary key references auth.users(id) on delete cascade,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
  ) $ddl$;

  -- 账户余额快照（每个账户一行，balances 存各期间期末余额 {"2026-H1": 12345}）
  execute $ddl$ create table if not exists account_snapshots (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null default '',
    type text not null default '储蓄卡',
    balances jsonb not null default '{}'::jsonb,
    meta jsonb not null default '{}'::jsonb,
    sort integer not null default 0,
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 账户盘点：每期备注 / 盘点日期（meta = {"2026-H2":{"note":"","checked_at":"2026-12-04"}}）
  execute $ddl$ alter table account_snapshots add column if not exists meta jsonb not null default '{}'::jsonb $ddl$;

  -- 统计复盘白板（每个期间一条：HTML 正文 + 满意/不满意支出快照）
  execute $ddl$ create table if not exists stats_reviews (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    period_type text not null default 'month',
    period text not null default '',
    content text not null default '',
    highlights jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
  ) $ddl$;
  execute $ddl$ create unique index if not exists stats_reviews_user_period_uidx on stats_reviews(user_id, period_type, period) $ddl$;

  -- 账单标签列（多选标签，文本数组）
  execute $ddl$ alter table records add column if not exists tags text[] not null default '{}'::text[] $ddl$;

  -- 好物使用状态（使用中/闲置中/未使用/已弃用，存中文 label）
  execute $ddl$ alter table records add column if not exists status text not null default '' $ddl$;

  -- 好物多图（images 优先，兼容老数据单图 image 列）
  execute $ddl$ alter table records add column if not exists images text[] not null default '{}'::text[] $ddl$;

  -- 好物购买平台 / 属性 / 状态起始日（status_since 同时承载已弃用/已磬用的定格快照：弃用日|天数|每日成本）
  execute $ddl$ alter table records add column if not exists purchase_platform text not null default '' $ddl$;
  execute $ddl$ alter table records add column if not exists attribute text not null default '' $ddl$;
  execute $ddl$ alter table records add column if not exists status_since text not null default '' $ddl$;

  -- 编辑弹窗「备注」多行文本框（与 note/描述 分开）
  execute $ddl$ alter table records add column if not exists remark text not null default '' $ddl$;

  -- 老表补列（create table if not exists 不会给已存在的表加列，这里逐列补齐，幂等）
  execute $ddl$ alter table ledgers    add column if not exists kind     text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists icon     text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists color    text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists sort     integer      not null default 0 $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists archived boolean     not null default false $ddl$;
  execute $ddl$ alter table categories add column if not exists icon     text         not null default '' $ddl$;
  execute $ddl$ alter table categories add column if not exists sort     integer      not null default 0 $ddl$;
  execute $ddl$ alter table templates  add column if not exists label    text         not null default '' $ddl$;
  execute $ddl$ alter table templates  add column if not exists section  text         not null default '' $ddl$;
  execute $ddl$ alter table templates  add column if not exists emoji    text         not null default '' $ddl$;
  execute $ddl$ alter table budgets    add column if not exists month    text         not null default '' $ddl$;
  execute $ddl$ alter table budgets    add column if not exists note     text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists cat      text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists sub      text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists payment_method text  not null default 'manual' $ddl$;
  execute $ddl$ alter table bills      add column if not exists paid_by  text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists kind     text         not null default 'expense' $ddl$;

  -- 行级安全：每个用户只能读写自己的数据
  execute $ddl$ alter table ledgers    enable row level security $ddl$;
  execute $ddl$ alter table categories enable row level security $ddl$;
  execute $ddl$ alter table records    enable row level security $ddl$;
  execute $ddl$ alter table budgets    enable row level security $ddl$;
  execute $ddl$ alter table templates  enable row level security $ddl$;
  execute $ddl$ alter table banners    enable row level security $ddl$;
  execute $ddl$ alter table bills      enable row level security $ddl$;
  execute $ddl$ alter table travel_state enable row level security $ddl$;
  execute $ddl$ alter table account_snapshots enable row level security $ddl$;
  execute $ddl$ alter table stats_reviews enable row level security $ddl$;

  execute $ddl$ drop policy if exists "own ledgers" on ledgers $ddl$;
  execute $ddl$ create policy "own ledgers" on ledgers for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own categories" on categories $ddl$;
  execute $ddl$ create policy "own categories" on categories for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own records" on records $ddl$;
  execute $ddl$ create policy "own records" on records for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own budgets" on budgets $ddl$;
  execute $ddl$ create policy "own budgets" on budgets for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own templates" on templates $ddl$;
  execute $ddl$ create policy "own templates" on templates for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own banners" on banners $ddl$;
  execute $ddl$ create policy "own banners" on banners for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own bills" on bills $ddl$;
  execute $ddl$ create policy "own bills" on bills for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own travel_state" on travel_state $ddl$;
  execute $ddl$ create policy "own travel_state" on travel_state for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own account_snapshots" on account_snapshots $ddl$;
  execute $ddl$ create policy "own account_snapshots" on account_snapshots for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own stats_reviews" on stats_reviews $ddl$;
  execute $ddl$ create policy "own stats_reviews" on stats_reviews for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  return 'done：10 张表已创建（含 banners、bills、travel_state、account_snapshots、stats_reviews），records.tags 列与 templates/ledgers 等全部所需列已补齐，RLS 已启用。可到 Database > Replication 开启实时同步。';
end
$fn$;

-- ============================================================
-- 复盘图片存储：bucket mindset-images
-- 路径规则 {userId}/{noteId}/{uuid}.{ext}，数据库只存 public URL。
-- 在 SQL Editor 执行以下语句即可创建 bucket 与访问策略（幂等）。
-- ============================================================
insert into storage.buckets (id, name, public)
values ('mindset-images', 'mindset-images', true)
on conflict (id) do update set public = true;

-- 公开读（public bucket 必须，才能用 getPublicUrl 直接访问）
do $st$
begin
  execute $p$ drop policy if exists "mindset images public read" on storage.objects $p$;
  execute $p$ create policy "mindset images public read" on storage.objects for select
    using (bucket_id = 'mindset-images') $p$;

  -- 仅本人可写：路径第一段必须是自己的 uid
  execute $p$ drop policy if exists "mindset images own write" on storage.objects $p$;
  execute $p$ create policy "mindset images own write" on storage.objects for insert
    with check (bucket_id = 'mindset-images' and (storage.foldername(name))[1] = auth.uid()::text) $p$;

  execute $p$ drop policy if exists "mindset images own update" on storage.objects $p$;
  execute $p$ create policy "mindset images own update" on storage.objects for update
    using (bucket_id = 'mindset-images' and (storage.foldername(name))[1] = auth.uid()::text) $p$;

  execute $p$ drop policy if exists "mindset images own delete" on storage.objects $p$;
  execute $p$ create policy "mindset images own delete" on storage.objects for delete
    using (bucket_id = 'mindset-images' and (storage.foldername(name))[1] = auth.uid()::text) $p$;
end
$st$;
