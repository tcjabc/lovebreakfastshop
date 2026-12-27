-- ============================================================
-- 08_shop_settings.sql — shop-wide settings, one row.
--
-- First setting: the Weekday Stamp Card (集點) switch. OFF by default,
-- so the shop can launch with ordering only.
--
-- RLS is on with ZERO policies, like the stored-value tables: only the
-- Edge Functions (service role) can reach it. The public reads the
-- on/off state through the shop-settings function, never this table.
--
-- Run the whole file in one editor run. Safe to run twice: it never
-- resets a setting that already exists.
-- ============================================================

begin;

create table if not exists public.shop_settings (
  -- Only `true` is allowed, so the primary key makes a second row impossible.
  id                boolean     primary key default true check (id),

  stamps_enabled    boolean     not null default false,
  -- When it was last switched ON. Only orders after this count as stamps.
  stamps_enabled_at timestamptz,

  updated_at        timestamptz not null default now(),

  constraint stamps_on_needs_a_start
    check (not stamps_enabled or stamps_enabled_at is not null)
);

-- Later settings are one more column each, for example:
--   alter table public.shop_settings
--     add column accepting_orders boolean not null default true;

insert into public.shop_settings (id) values (true) on conflict (id) do nothing;

alter table public.shop_settings enable row level security;
-- No policies on purpose.

revoke all on table public.shop_settings from public, anon, authenticated;
grant select, update on table public.shop_settings to service_role;

commit;


-- ---- Check (read-only). Expect one row: false, null, true, 0 ----
select s.stamps_enabled,
       s.stamps_enabled_at,
       c.relrowsecurity as rls_on,
       (select count(*) from pg_policies p
         where p.schemaname = 'public' and p.tablename = 'shop_settings') as policies
from public.shop_settings s, pg_class c
where c.oid = 'public.shop_settings'::regclass;


-- ============================================================
-- UNDO (commented out). The functions treat a missing table as OFF, so
-- ordering keeps working without it.
--   drop table public.shop_settings;
-- ============================================================
