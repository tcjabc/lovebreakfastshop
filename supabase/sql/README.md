# supabase/sql

Hand-run SQL for the Supabase project, kept in version control. Nothing
here runs automatically: every file is pasted into the Supabase SQL
editor by hand. This folder is excluded from the public site by
`.assetsignore` (the whole `supabase/` directory is).

It exists for the move to a single server-side order path: a
`place-order` Edge Function (service role) validates and prices the
order, then calls **one** Postgres function, `place_order()`, that does
every write in one transaction.

## Files

| File | What it is | When to run |
|---|---|---|
| `00_existing_functions.sql` | Verbatim copies of `next_daily_order_number()` and `reserve_pickup_slot()` as they exist live (captured 2026-09-27). Reference only. | **Don't run.** It's the source of record for two functions created directly in the SQL editor. |
| `01_schema_check.sql` | Read-only catalog and data checks (C1–C12). Every `-- ASSUMPTION:` in 02–04 names the check that confirms it. | **Now, first.** Safe any time. |
| `02_place_order.sql` | Creates `public.place_order(...)`: security definer, `search_path = public`, EXECUTE for `service_role` only. It includes a commented-out BEGIN…ROLLBACK smoke test. | **Now**, after 01 checks out. Nothing calls it yet. |
| `03_harden_existing.sql` | **Part A:** re-creates `reserve_pickup_slot()` with `SET search_path = public`; the body is unchanged and grants are kept. **Part B (commented out):** revokes anon EXECUTE on `reserve_pickup_slot` / `next_daily_order_number`. | **Part A now.** **Part B at cutover only.** |
| `04_foreign_keys.sql` | **Part A:** read-only orphan report. **Part B:** commented-out options for cleaning up orphans. **Part C (commented out):** `stored_value_transactions.order_id` text → uuid, FKs from both tables to `orders(id)`, and dropping `spend_stored_value()`. | **Part A now.** **Part C at cutover only**, after orphans are handled. |
| `05_staff_policies.sql` | Lockdown L1: `authenticated` SELECT+UPDATE on `orders` and SELECT on `members`, for the staff dashboard's Supabase Auth login. Added alongside the existing policies, so nothing changes until those are dropped. Starts and ends with read-only policy listings. | **Now.** Needs "Allow anonymous sign-ins" OFF (see file header). |
| `06_place_order_idempotent.sql` | Lockdown L3: `place_order()` re-created with an idempotency step — an existing order with the same `p_order_id` and same caller is returned untouched (no second slot, number or charge); same id + different caller → `invalid_input`. Advisory lock serialises identical concurrent requests. Otherwise identical to 02. Commented-out BEGIN…ROLLBACK smoke tests. | **Run the whole file in one editor run** (create or replace + revoke + grant). Before deploying the place-order version that sends `client_order_id`. |
| `07_cutover.sql` | **Lockdown L4 — the actual cutover.** Drops the "allow all" policies on `orders`/`members`/`favorites`, drops `feature_flags`' anon read policy, revokes anon/PUBLIC EXECUTE on `reserve_pickup_slot`/`next_daily_order_number` (= 03's Part B), re-checks for orphans then runs 04's Part C (FK migration) and drops `spend_stored_value()`. Ends with read-only verification queries. Commented-out ROLLBACK restores the pre-cutover access posture (not the FK/type migration — see the file for why). Drafted from a live probe of real policy/grant names, not guessed. | **Cutover only**, once nothing but `place-order`/`upsert-member`/`member-orders`/`member-favorites` and the signed-in staff client touch these tables — see the file's preconditions. After this, anon has zero table access except `pickup_slots` SELECT. |
| `08_shop_settings.sql` | Single-row `shop_settings` table: the shop-wide 集點活動 switch (`stamps_enabled`, default false, and `stamps_enabled_at`). RLS on, zero policies. Ends with a read-only check. | **Whole file in one run, before** deploying `shop-settings`/`place-order`/`get-stamp-progress`. Running it twice never resets the switch. |
| `09_close_order.sql` | `close_order()` for 取消訂單/未取餐 (refund, pickup place and stamp drink in one transaction; service role only) and a trigger that makes both states final. Stops without changes if `orders.status` already has a check constraint. Ends with a read-only check. | **Whole file in one run, before** deploying `close-order`. Safe to run twice. |
| `10_closed_days.sql` | `closed_days` table (休息日): one row per date the shop takes no orders for. RLS on, zero policies. Ends with a read-only check. | **Whole file in one run, before** deploying `shop-settings`/`place-order`. Safe to run twice; never clears saved dates. |
| `11_slot_controls.sql` | `closed_slots` table (pickup times staff have closed; RLS on, zero policies) and `shop_settings.slot_cap` (orders per pickup time, 1–30; null = menu.json's `perSlot`). Ends with a read-only check. | **Whole file in one run, after 08 and before** deploying `shop-settings`/`place-order`. Safe to run twice; never resets saved values. |

## Run order

**Now (the live app keeps working unchanged):**

1. `01_schema_check.sql`: run each query and check it against the ASSUMPTION lines.
2. `03_harden_existing.sql` Part A.
3. `02_place_order.sql`. Optionally run its smoke test; the whole block rolls back.
4. `04_foreign_keys.sql` Part A: review any orphans.

**At cutover:** once `place-order` is deployed, `app.js` uses it, and a real order has gone through it end to end:

5. Deploy the new `app.js`, remove the `spend-stored-value` and `redeem-stamp-drink` Edge Functions, and give cached old clients time to expire.
6. `04_foreign_keys.sql` Part B as needed, then Part C. Part C refuses to run while orphans remain.
7. `03_harden_existing.sql` Part B (revoke anon EXECUTE).
8. The RLS changes that remove anon access to `orders`. Those aren't in this folder yet.

**Why 04 Part C and 03 Part B can't run early:**
- The current app calls `reserve_pickup_slot` and `next_daily_order_number` directly, so revoking anon EXECUTE on them breaks checkout.
- The current app also writes `stamp_redemptions` and `stored_value_transactions` rows *before* the order exists, so the new FKs would reject those rows.

## `place_order()` error codes

Every error is raised with a custom SQLSTATE, and the message is the code itself. Map on `error.code`:

| SQLSTATE | message | Meaning |
|---|---|---|
| `LB001` | `slot_full` | The slot already has `p_slot_cap` orders |
| `LB002` | `already_redeemed` | This member already redeemed this Taipei week |
| `LB003` | `insufficient_funds` | No stored-value account, or the balance is less than `p_total` |
| `LB004` | `not_friday` | Stamp redemption attempted on a day that isn't Friday in Taipei |
| `LB005` | `order_number_failed` | `next_daily_order_number()` returned NULL |
| `LB020`–`LB024` | `order_not_found`, `already_closed`, `too_early`, `refund_failed`, `use_close_order` | `close_order()` and its trigger, see 09 |
| `LB010` | `invalid_input` | Bad or inconsistent parameters; `detail` says which |

Any error rolls back everything, including the slot reservation and the daily-number bump.

`place_order()` returns a single row `{id, short_id, balance_after}`. Through supabase-js `rpc()`, that arrives as a one-element array.
