-- ============================================================
-- 10_closed_days.sql — 休息日: the dates the shop takes no orders for.
--
-- One row per closed Taipei date. Staff change them on the staff page
-- (接單設定) through the shop-settings function; place-order refuses a
-- pickup time on one. Past dates simply stop mattering.
--
-- RLS is on with ZERO policies, like shop_settings: only the Edge
-- Functions (service role) can reach it.
--
-- Adds one empty table and changes nothing else. Run the whole file in
-- one editor run. Safe to run twice: it never clears saved dates.
-- ============================================================

begin;

create table if not exists public.closed_days (
  day        date        primary key,
  created_at timestamptz not null default now()
);

alter table public.closed_days enable row level security;
-- No policies on purpose.

revoke all on table public.closed_days from public, anon, authenticated;
grant select, insert, delete on table public.closed_days to service_role;

commit;


-- ---- Check (read-only). Expect one row: 0, true, 0, false, true ----
select (select count(*) from public.closed_days) as closed_days,
       c.relrowsecurity as rls_on,
       (select count(*) from pg_policies p
         where p.schemaname = 'public' and p.tablename = 'closed_days') as policies,
       has_table_privilege('anon', c.oid, 'select')
         or has_table_privilege('authenticated', c.oid, 'select') as public_can_read,
       has_table_privilege('service_role', c.oid, 'select')
         and has_table_privilege('service_role', c.oid, 'insert')
         and has_table_privilege('service_role', c.oid, 'delete') as server_can_use
from pg_class c
where c.oid = 'public.closed_days'::regclass;


-- ============================================================
-- UNDO (commented out). The functions treat a missing table as "no
-- closed days", so ordering keeps working without it.
--   drop table public.closed_days;
-- ============================================================
