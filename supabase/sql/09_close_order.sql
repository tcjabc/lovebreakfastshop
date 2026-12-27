-- ============================================================
-- 09_close_order.sql — 取消訂單 (cancelled) and 未取餐 (no_show).
--
-- close_order() does everything in one transaction, or nothing:
--   cancelled  open order only. Returns a stored-value payment to the
--              member, frees a pickup slot that is still ahead, and gives
--              back a free stamp-card drink.
--   no_show    only once the order is ready and its pickup time has
--              passed. Nothing is refunded, freed or given back.
--
-- Asking again for the same result is safe: it returns the saved outcome
-- and never refunds twice.
--
-- The trigger makes both states final and lets only close_order() set
-- them. Without it, an old staff page could move an already refunded
-- order back to 製作中, or mark one cancelled without the refund.
--
-- Run the whole file in one editor run, BEFORE deploying the close-order
-- function. Safe to run twice.
-- ============================================================

begin;

-- Stop if orders.status is limited to a fixed list we don't know about.
do $$
declare v text;
begin
  select string_agg(pg_get_constraintdef(c.oid), '; ') into v
    from pg_constraint c
   where c.conrelid = 'public.orders'::regclass and c.contype = 'c'
     and pg_get_constraintdef(c.oid) ilike '%status%';
  if v is not null then
    raise exception 'orders.status already has a check constraint, nothing was changed: %', v;
  end if;
end;
$$;

create or replace function public.close_order(p_order_id uuid, p_status text)
returns table (status text, refunded integer, balance_after integer)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_order   record;
  v_refund  integer := 0;
  v_balance integer;
begin
  if p_order_id is null or p_status is null or p_status not in ('cancelled', 'no_show') then
    raise exception using errcode = 'LB010', message = 'invalid_input';
  end if;

  -- The row lock makes two taps on two devices queue up here.
  select o.* into v_order from orders o where o.id = p_order_id for update;
  if not found then
    raise exception using errcode = 'LB020', message = 'order_not_found';
  end if;

  if v_order.status = p_status then
    -- Already done (a retry after a lost answer): report it, change nothing.
    select coalesce(sum(t.amount), 0) into v_refund
      from stored_value_transactions t
     where t.order_id = p_order_id and t.type = 'refund';
  else
    if v_order.status not in ('pending', 'preparing', 'ready') then
      raise exception using errcode = 'LB021', message = 'already_closed';
    end if;
    if p_status = 'no_show' and (v_order.status <> 'ready' or v_order.pickup_slot > now()) then
      raise exception using errcode = 'LB022', message = 'too_early';
    end if;

    update orders o set status = p_status where o.id = p_order_id;

    if p_status = 'cancelled' then
      -- Refund what the ledger says was really taken, not orders.total.
      select -coalesce(sum(t.amount), 0) into v_refund
        from stored_value_transactions t
       where t.order_id = p_order_id and t.type in ('deduction', 'refund');
      if v_refund > 0 then
        update stored_value_accounts a
           set balance = a.balance + v_refund, updated_at = now()
         where a.user_id = v_order.user_id;
        if not found then
          raise exception using errcode = 'LB023', message = 'refund_failed';
        end if;
        insert into stored_value_transactions (user_id, amount, type, order_id)
        values (v_order.user_id, v_refund, 'refund', p_order_id);
      else
        v_refund := 0;
      end if;

      if v_order.pickup_slot > now() then
        update pickup_slots s set taken = greatest(s.taken - 1, 0) where s.slot = v_order.pickup_slot;
      end if;

      delete from stamp_redemptions r where r.order_id = p_order_id;
    end if;
  end if;

  select a.balance into v_balance from stored_value_accounts a where a.user_id = v_order.user_id;

  status        := p_status;
  refunded      := v_refund;
  balance_after := v_balance;
  return next;
end;
$$;

revoke all on function public.close_order(uuid, text) from public, anon, authenticated;
grant execute on function public.close_order(uuid, text) to service_role;

-- Runs as the caller (not security definer), so current_user is the
-- signed-in staff role for a direct update and the owner inside close_order().
create or replace function public.guard_closed_orders()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.status in ('cancelled', 'no_show') and new.status is distinct from old.status then
    raise exception using errcode = 'LB021', message = 'already_closed';
  end if;
  if new.status in ('cancelled', 'no_show') and new.status is distinct from old.status
     and current_user in ('anon', 'authenticated') then
    raise exception using errcode = 'LB024', message = 'use_close_order';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_closed_orders on public.orders;
create trigger guard_closed_orders
  before update of status on public.orders
  for each row execute function public.guard_closed_orders();

commit;


-- ---- Check (read-only). Expect one row: true, false, false, true ----
select has_function_privilege('service_role',  'public.close_order(uuid, text)', 'execute') as server_can_run,
       has_function_privilege('authenticated', 'public.close_order(uuid, text)', 'execute') as staff_can_run,
       has_function_privilege('anon',          'public.close_order(uuid, text)', 'execute') as public_can_run,
       exists (select 1 from pg_trigger
                where tgrelid = 'public.orders'::regclass and tgname = 'guard_closed_orders') as guard_on;


-- ============================================================
-- UNDO (commented out). Orders already closed keep their status.
--   drop trigger guard_closed_orders on public.orders;
--   drop function public.guard_closed_orders();
--   drop function public.close_order(uuid, text);
-- ============================================================
