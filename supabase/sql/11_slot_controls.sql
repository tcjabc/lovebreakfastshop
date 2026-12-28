-- ============================================================
-- 11_slot_controls.sql — closing single pickup times, and the order limit.
--
-- closed_slots: one row per pickup time staff have closed (the slot's
-- start). shop-settings changes it, place-order refuses a time on it, and
-- times that have passed simply stop mattering.
--
-- shop_settings.slot_cap: how many orders one pickup time takes, for every
-- day. NULL means "use menu.json's rules.pickup.perSlot".
--
-- RLS is on with ZERO policies, like closed_days: only the Edge Functions
-- (service role) can reach it.
--
-- Adds one empty table and one empty column, and changes nothing else. Run
-- the whole file in one editor run, after 08. Safe to run twice: it never
-- reopens a closed time or resets a saved limit.
-- ============================================================

begin;

create table if not exists public.closed_slots (
  slot       timestamptz primary key,
  created_at timestamptz not null default now()
);

alter table public.closed_slots enable row level security;
-- No policies on purpose.

revoke all on table public.closed_slots from public, anon, authenticated;
grant select, insert, delete on table public.closed_slots to service_role;

alter table public.shop_settings
  add column if not exists slot_cap integer
    constraint slot_cap_range check (slot_cap between 1 and 30);

commit;


-- ---- Check (read-only). Expect one row: 0, true, 0, false, true, null, true ----
select (select count(*) from public.closed_slots) as closed_slots,
       c.relrowsecurity as rls_on,
       (select count(*) from pg_policies p
         where p.schemaname = 'public' and p.tablename = 'closed_slots') as policies,
       has_table_privilege('anon', c.oid, 'select')
         or has_table_privilege('authenticated', c.oid, 'select') as public_can_read,
       has_table_privilege('service_role', c.oid, 'select')
         and has_table_privilege('service_role', c.oid, 'insert')
         and has_table_privilege('service_role', c.oid, 'delete') as server_can_use,
       (select s.slot_cap from public.shop_settings s) as slot_cap,
       exists (select 1 from pg_constraint k
                where k.conrelid = 'public.shop_settings'::regclass
                  and k.conname = 'slot_cap_range') as cap_is_limited
from pg_class c
where c.oid = 'public.closed_slots'::regclass;


-- ============================================================
-- Back to menu.json's limit (commented out):
--   update public.shop_settings set slot_cap = null;
--
-- UNDO (commented out). The functions treat both as "nothing closed, use
-- menu.json's limit" when they're missing, so ordering keeps working.
--   drop table public.closed_slots;
--   alter table public.shop_settings drop column slot_cap;
-- ============================================================
