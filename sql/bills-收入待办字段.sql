-- ============================================================
-- 待办账单「收入待办」：新增账单方向字段（幂等，可重复执行）
-- 位置：Supabase Dashboard → SQL Editor → 粘贴 → Run
-- 说明：kind = expense（支出待办，默认）/ income（收入待办）
--       收入待办的 preset_amount / paid_amount 允许为负数（冲减、退回）
-- ============================================================

alter table public.bills add column if not exists kind text not null default 'expense';

-- 说明：RLS 策略 own bills（cmd = ALL）已覆盖新列，无需新增策略；
--       老数据 kind 默认 'expense'，行为与改造前完全一致
