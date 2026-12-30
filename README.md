# Breakfast Shop Ordering App — Setup Guide

This app opens inside LINE (via the Official Account) and lets customers
build an order, then sends it straight into the shop's LINE chat as a
message. No backend, no database, no monthly cost beyond an optional
custom domain.

## What you'll need (all free)

- Your wife's LINE Official Account (already exists)
- A LINE Developers account (any personal LINE account can create one)
- A place to host the files — Netlify, Vercel, or GitHub Pages all have
  free tiers that comfortably cover this. (Not Cloudflare **Pages**:
  this repo is actually set up for Cloudflare **Workers** with static
  assets — see `wrangler.jsonc` and Step 7 — and the two aren't
  interchangeable once you get there.)

## Step 1 — Edit the menu

Open `menu.json` and edit the `menu` array: category names, item names,
and prices. All user-facing text in this app is Chinese-only (see
CLAUDE.md) — leave `nameEn` blank (`""`) as the other items do; it's
still there as a field, just unused by design now. No other file
needs to change for a menu update, but **every price/option change must
bump `version`**, and option/add-on `id`s must never be renamed or
reused (they're stored in customers' carts) — see the file's own
`_notes`. The 蛋奶素 and 熱門 badges come from an item's optional
`tags` (`"veg"`, `"popular"`), never from its name; the 熱門商品 row
shows the first popular item of each category. Each category's `short`
is the name shown in front of its items on orders and tickets
(吐司｜招牌肉排蛋). An option group with `"required": true` opens with
nothing ticked: the customer has to pick (熱 or 冰, for example), and the
pick is always shown on the order. Its `prompt` is the message they see if
they don't. A group without it opens on its first option. `DOCS/menu-extracted.md`
says how the shop's printed menu maps to this file. Also update `shopInfo.name` to the real shop name.

## Step 2 — Host the files

Easiest option: **Netlify**
1. Go to netlify.com, sign up free
2. Drag the whole `breakfast-order-app` folder onto the Netlify dashboard
3. It gives you a URL like `https://yourshop-order.netlify.app`

(Vercel works the same way if you prefer it. Cloudflare **Pages**
does not, despite the similar name — this repo's `wrangler.jsonc` is
configured as a Cloudflare **Worker** with static assets, which Pages
doesn't run; see Step 7 for why that distinction actually matters
here, not just naming pedantry.)

## Step 3 — Create a LINE Login channel + LIFF app

1. Go to https://developers.line.biz/console/ and log in
2. Select the same provider your wife's Official Account uses (or create
   one)
3. Create a new channel → **LINE Login** channel
4. Inside that channel, go to the **LIFF** tab → **Add**
   - App name: e.g. "樂福 Order"
   - Size: **Full**
   - Endpoint URL: the Netlify URL from Step 2
   - Scopes: check `chat_message.write` (needed for sendMessages)
   - Bot link feature: **On**, linked to your wife's Official Account
5. Copy the **LIFF ID** it generates (looks like `1234567890-AbCdEfGh`)

## Step 4 — Connect the LIFF ID to the app

Open `app.js`, find this line near the top:

```js
const LIFF_ID = "PUT_YOUR_LIFF_ID_HERE";
```

Replace it with your real LIFF ID, then re-upload the folder to Netlify
(or just drag it again — it redeploys instantly).

## Step 5 — Add it to the Official Account

In LINE Official Account Manager:
- Add a **Rich Menu** button, or a message in the greeting/menu, with the
  link: `https://liff.line.me/YOUR_LIFF_ID`
- Tapping it opens your ordering app directly inside LINE

## How orders arrive

When a customer taps "送出訂單 Send order," the app sends a formatted
text message into the LINE chat between that customer and the shop —
it shows up in the Official Account Manager's chat inbox exactly like a
normal message, e.g.:

```
📋 新訂單 New Order

原味蛋餅 x2 — NT$60
豆漿 x1 — NT$20

總計 Total: NT$80

備註 Note: 少冰
```

Your wife just reads new orders as they come into the chat — no extra
app or dashboard for her to learn.

## Testing before going live

Open the Netlify URL directly in a normal browser — the menu and cart
work outside LINE too (orders will just log to the browser console
instead of sending, since `sendMessages` only works inside the LINE
app). To test the real send flow, open the `liff.line.me/...` link from
inside LINE on your phone.

## Step 6 — Set up Supabase (order tracking + printing)

This adds order status tracking, a staff dashboard, and receipt printing.

1. Go to supabase.com, sign up free, create a new project
2. In the SQL editor, run:

```sql
create table orders (
  id uuid primary key default gen_random_uuid(),
  short_id text not null,
  items jsonb not null,
  total int not null,
  note text,
  status text not null default 'pending',
  created_at timestamptz not null default now(),
  printed boolean not null default false -- staff dashboard auto-print tracking
);

alter table orders enable row level security;

-- Allow anyone with the anon key to insert/select/update.
-- Fine for a single small shop; tighten later if needed.
create policy "allow all" on orders for all using (true) with check (true);
```

**Update (lockdown L4, complete):** this got tightened. Orders are now
placed exclusively through the `place-order` Edge Function's
`place_order()` Postgres function (service role); the "allow all"
policy above was dropped in `supabase/sql/07_cutover.sql`, replaced
with `authenticated`-only `SELECT`/`UPDATE` policies for the staff
dashboard (see `supabase/sql/05_staff_policies.sql`). A fresh setup
should skip creating this policy and follow the SQL files in
`supabase/sql/` instead, in the order given in that folder's
`README.md`.

3. Go to Project Settings → API. Copy the **Project URL** and the
   **anon public key**
4. Open `supabase-config.js` and paste them in:

```js
const SUPABASE_URL = "https://xxxx.supabase.co";
const SUPABASE_ANON_KEY = "eyJ...";
```

5. Re-upload the folder to Netlify

### Feature flags (tester gating for the upcoming LIFF login flow)

Optional until you're ready to test LINE login — run this whenever
that starts. In the same SQL editor:

```sql
create table feature_flags (
  line_user_id text primary key,
  is_tester boolean not null default false,
  created_at timestamptz not null default now()
);

alter table feature_flags enable row level security;

-- The app only ever needs to READ its own flag to decide whether to
-- show the (still in-progress) login flow. No insert/update/delete
-- policy is created, so those stay denied for the anon key —
-- toggling a tester on/off is a manual row edit you make here in the
-- SQL editor (or the Table Editor UI), never something the app does.
create policy "anyone can read flags" on feature_flags for select using (true);
```

**Update (lockdown L4, complete):** the app no longer reads
`feature_flags` from the client at all — the `place-order` Edge
Function reads it server-side (service role) to decide `is_test` for
the verified LINE user. The policy above was dropped in
`supabase/sql/07_cutover.sql`; the table now has zero policies for any
role. A fresh setup should skip creating this policy.

To make someone a tester, you first need their LINE user ID — there's
no admin UI for this yet, so get it once manually (e.g. a temporary
`console.log(await liff.getProfile())` while testing on that person's
phone, or from LINE's own developer tools), then:

```sql
insert into feature_flags (line_user_id, is_tester) values ('U1234...', true);
```

**Before this does anything**, the LIFF app's channel needs the
`profile` scope enabled in the LINE Developers Console (Step 3 above
only turned on `chat_message.write`) — without it, `liff.getProfile()`
throws for everyone, tester or not.

### Members + test-order flagging (also part of the LIFF login rollout)

Same SQL editor, run alongside (or after) the `feature_flags` setup
above. This was originally run directly in the SQL editor ahead of
committing it here; the SQL below has since been checked column-by-
column against a real `information_schema.columns` / `pg_policies`
query against the live database (2026-09-06) — not hand-typed from
guesswork — so it's safe to treat as the actual current schema, not
just an approximation of it:

```sql
alter table orders add column user_id text;
alter table orders add column is_test boolean not null default false;

create table members (
  user_id text primary key,
  display_name text,
  picture_url text,
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);

alter table members enable row level security;

-- Same permissive shape as `orders` — a tester's own device writes
-- this row directly via the publishable key, no server in between.
create policy "allow all" on members for all using (true) with check (true);
```

**Update (lockdown L4, complete):** member rows are now written
exclusively by the `upsert-member` Edge Function, from the verified
LIFF ID token's claims — never from anything the client sends. The
"allow all" policy above was dropped in `supabase/sql/07_cutover.sql`;
`authenticated` (staff) keeps a `SELECT`-only policy for member search
in the 會員儲值 panel. A fresh setup should skip creating this policy.

Once this is in place: a tester's checkout (see above) stamps
`orders.user_id`/`is_test` and upserts a `members` row automatically —
nothing further to configure. `staff/index.html`'s dashboard keeps
`is_test = true` orders out of the three live columns and out of
auto-print, showing them instead in their own "🧪 測試訂單" section
so they're still checkable by hand.

### Closed days

Run `supabase/sql/10_closed_days.sql`, then deploy `shop-settings`,
`place-order` and `get-stamp-progress`, then the site. Staff then set
closed dates with 接單設定 on the staff page (same PIN as 會員儲值).

### Closing pickup times and the order limit

Run `supabase/sql/11_slot_controls.sql`, then deploy `shop-settings` and
`place-order` (keep JWT verification on), then the site. In 接單設定 staff
can then close or reopen one pickup time with a tap (no PIN), and change how
many orders each time takes (same PIN as 會員儲值). Once a limit is saved it
replaces `perSlot` in `menu.json`; to go back to `perSlot`, run
`update public.shop_settings set slot_cap = null;`.

### Cancelling and no-shows

Run `supabase/sql/09_close_order.sql`, then deploy `close-order` (keep JWT
verification on), `place-order`, `get-stamp-progress` and `member-orders`,
then the site. Staff then get 取消訂單 on every open order, and 未取餐 once a
ready order's pickup time has passed. Cancelling returns stored value and
asks for the staff PIN when it does; 未取餐 refunds nothing.

### Stored Value

**Status:** schema/functions, the staff top-up panel (`staff/index.html`'s
"會員儲值"), and customer checkout (see below) all exist now — this
section's own heading used to say "backend only — no staff/checkout UI
yet," which went stale as soon as the staff panel shipped and is fully
out of date after checkout wiring; corrected here rather than left
misleading for the next reader. Cancelling an open order refunds it (see
"Cancelling and no-shows" below).

Backend for a per-member stored-value balance: a `members.user_id`-keyed
account with an append-only transaction log, moved only through two
`security definer` Postgres functions (never a direct table write from
the app). Run this in the same SQL editor, after `members` above (both
tables reference it via foreign key):

```sql
create table public.stored_value_accounts (
  user_id text not null,
  balance integer not null default 0,
  updated_at timestamp with time zone not null default now(),
  constraint stored_value_accounts_pkey primary key (user_id),
  constraint stored_value_accounts_user_id_fkey foreign KEY (user_id) references members (user_id)
) TABLESPACE pg_default;

create table public.stored_value_transactions (
  id uuid not null default gen_random_uuid (),
  user_id text not null,
  amount integer not null,
  type text not null,
  order_id text null,
  staff_note text null,
  created_at timestamp with time zone not null default now(),
  constraint stored_value_transactions_pkey primary key (id),
  constraint stored_value_transactions_user_id_fkey foreign KEY (user_id) references stored_value_accounts (user_id),
  constraint stored_value_transactions_type_check check (
    (
      type = any (
        array['topup'::text, 'deduction'::text, 'refund'::text]
      )
    )
  )
) TABLESPACE pg_default;

-- RLS enabled with ZERO policies on both tables, deliberately — unlike
-- orders/members ("allow all") or feature_flags (read-only), nothing
-- here should be reachable via the anon/publishable key at all, not
-- even a read. Only the service-role key (used exclusively by the
-- three Stored Value Edge Functions below) can touch these tables;
-- service_role bypasses RLS entirely in Supabase, so it's unaffected
-- by the lack of policies here.
alter table stored_value_accounts enable row level security;
alter table stored_value_transactions enable row level security;

-- Deducts only if funds cover it; single statement, row-locked, so two
-- simultaneous spend attempts can't both succeed against the same balance.
create or replace function spend_stored_value(p_user_id text, p_amount int, p_order_id text)
returns int
language plpgsql
security definer
as $$
declare v_new_balance int;
begin
  update stored_value_accounts
    set balance = balance - p_amount, updated_at = now()
    where user_id = p_user_id and balance >= p_amount
    returning balance into v_new_balance;
  if v_new_balance is null then
    raise exception 'insufficient_funds';
  end if;
  insert into stored_value_transactions (user_id, amount, type, order_id)
    values (p_user_id, -p_amount, 'deduction', p_order_id);
  return v_new_balance;
end;
$$;

create or replace function topup_stored_value(p_user_id text, p_amount int, p_staff_note text)
returns int
language plpgsql
security definer
as $$
declare v_new_balance int;
begin
  insert into stored_value_accounts (user_id, balance)
    values (p_user_id, p_amount)
    on conflict (user_id) do update
      set balance = stored_value_accounts.balance + p_amount, updated_at = now()
    returning balance into v_new_balance;
  insert into stored_value_transactions (user_id, amount, type, staff_note)
    values (p_user_id, p_amount, 'topup', p_staff_note);
  return v_new_balance;
end;
$$;

revoke execute on function spend_stored_value from public, anon, authenticated;
revoke execute on function topup_stored_value from public, anon, authenticated;
-- service_role retains execute by default — only the Edge Functions can call these.
```

Four Edge Functions call this (source in `supabase/functions/`), each
verifying identity first via the shared `_shared/verifyLineToken.ts` /
`_shared/verifyStaffPin.ts` helpers (see the LINE integration section
above) before touching money:

- **`get-stored-value-balance`** — verifies the caller's LIFF ID token,
  reads their balance. No account row yet (never topped up) reads as
  balance 0, not an error.
- ~~**`spend-stored-value`**~~ — **deleted at lockdown L2/L4.** Spending
  stored value now happens as one step inside `place_order()` (the
  security-definer Postgres function behind checkout — see "Server-side
  identity verification" in CLAUDE.md), using the same balance-check
  logic this function used to run standalone. Nothing calls this Edge
  Function anymore; it and the `spend_stored_value()` Postgres function
  it called were both removed.
- **`topup-stored-value`** — verifies a staff PIN (`STAFF_PIN`, a
  Supabase Edge Function secret — distinct from the Cloudflare Worker
  secrets `STAFF_DASHBOARD_PIN`/`STAFF_DASHBOARD_SECRET` that gate
  `/staff/` itself; see Step 7. This line used to say "same as
  elsewhere," which stopped being true once the dashboard gate shipped
  with its own, deliberately different, PIN), calls
  `topup_stored_value()` for a `user_id`
  passed directly in the request. Selecting who to top up happens in
  `staff/index.html`'s "會員儲值" panel (member search by name), which also
  calls `get-stored-value-balance-staff` (same PIN gate) to show a
  balance before confirming the amount.
- **`get-stored-value-transactions`** — verifies the caller's LIFF ID
  token, reads that member's own `stored_value_transactions` rows
  (newest first, capped at 50) for the header balance widget's
  "儲值紀錄" (transaction history) modal in `app.js`. Read-only, no
  order itemization — just type (`topup`/`deduction`/`refund`), signed
  amount, and timestamp; order history's own sheet already covers what
  was bought.

#### Header balance display + transaction history

The customer app's header shows a member's Stored Value balance at a
glance, next to the existing 5-circle Weekday Stamp Card widget —
`#header-balance-widget` in `index.html`, fetched once at login via
`get-stored-value-balance` (`loadStoredValueBalance()` in `app.js`,
same call checkout's payment-method section already made) and shown
even at NT$0, unlike checkout's own balance-covers-the-total-gated
option below. Tapping it opens a "儲值紀錄" modal listing that
member's own top-ups and deductions via `get-stored-value-transactions`
(see above) — this, not the balance itself, is what the member-menu's
"儲值紀錄" entry also opens. Nothing was orphaned when this replaced
the member-menu's old "集點進度" entry: that entry only ever opened the
same shared member-benefits card (`#benefits-card`) that
`#header-stamp-widget`'s own click handler still opens today, so no
new home was needed for any explanatory text.

#### Checkout payment method

One more column, added after the schema above (same SQL editor):

```sql
alter table orders add column payment_method text not null
  default 'cash_on_pickup'
  check (payment_method in ('cash_on_pickup', 'stored_value'));
```

At checkout (`app.js`), a logged-in visitor is offered a payment
choice — 現場付款 stays selected by default even when stored value
covers the total (deliberate: stored value is opt-in, never assumed).
**Update (lockdown L3):** when the balance doesn't cover the total, the
儲值支付 option is now shown *disabled* with the balance
("儲值支付（餘額 NT$40，不足）") rather than hidden outright, so a member
can see why it's unavailable; it re-enables live as the cart total
changes. Guests still never see the option at all. No partial-spend UI
either way, same no-partial-split decision as elsewhere in this app.

**Update (lockdown L2/L4):** submitting no longer calls
`spend-stored-value` directly — the whole checkout (pricing, the slot
reservation, the stored-value spend if chosen, the stamp-card
redemption if requested, and the order insert) is one call to the
`place-order` Edge Function, which does all of it atomically inside
`place_order()`. A spend failure (`insufficient_funds`, most likely
from a race with a concurrent order elsewhere) rolls back everything
else from that attempt too — nothing is ever partially applied — and
shows a clear message, letting the visitor retry with cash. The
request also carries a `client_order_id` (one uuid per checkout,
reused on retry), so a retry after a dropped network response can't
double-charge. The printed customer label's payment line (see
`print.js`) reflects whichever method the order actually used.

### Favourites

```sql
create table if not exists favorites (
  user_id text not null,
  item_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, item_id)
);
alter table favorites enable row level security;
create policy "Allow all" on favorites for all using (true) with check (true);
```

Deliberately the same permissive "allow all" shape already used for
`orders`/`members`, not the hardened zero-policy + Edge Function
pattern used for Stored Value — favouriting isn't money, and a client
can already write `orders.user_id` for anyone via the anon key today,
that was true when this was first set up. **Update (lockdown L2b/L4,
now complete):** the app no longer writes this table directly — it
goes through the `member-favorites` Edge Function (actions
`list`/`add`/`remove`), which takes the member's id from the verified
LIFF ID token and checks added item ids against `menu.json`. The
"Allow all" policy above was dropped at the L4 cutover
(`supabase/sql/07_cutover.sql`) — `favorites` now has zero RLS
policies at all, reachable only via that Edge Function's service-role
client. A fresh setup should skip creating that policy entirely.

Member-only: a star toggle (☆/★) appears on every item card (browse
list, search results, popular row) only while logged in, optimistically
flipped in the UI on tap and then inserted/deleted in `favorites` to
match. A "我的最愛" row (same item-card component, positioned next to
熱門) shows the member's favourited items whenever they have any; with
zero favourites it shows "常買推薦" instead — the top 3–5 `item_id`s by
occurrence across that member's own past orders (computed client-side
from the existing `orders` table, no new table for this) — and if they
have no past orders either, the row is hidden entirely rather than
showing empty.

### Weekday Stamp Card

Replaces the old "reward points" concept entirely — spend NT$85+ on
each of Monday–Thursday (calendar day, **Asia/Taipei**, not UTC — see
`_shared/taipeiWeek.ts`) and Friday unlocks one free drink from 飲品,
capped at NT$35 (a pricier drink like 拿鐵/美式咖啡 just costs the
difference). One redemption per member per week.

**Off by default.** Staff turn it on for the whole shop with **集點活動**
on the staff page (staff PIN needed). While off, customers see nothing
about stamps and orders are priced normally; past orders keep the
discounts they had. Only orders placed after switching on count, so for a
full first week, switch it on before Monday's first order. Switching off
and on again starts the count over.

Setup, in this order: run `supabase/sql/08_shop_settings.sql`, deploy the
`shop-settings`, `get-stamp-progress` and `place-order` functions, then
deploy the site. `shop-settings` uses the same `STAFF_PIN` secret as the
top-up panel.

```sql
create table if not exists stamp_redemptions (
  user_id text not null,
  week_start date not null, -- the Monday of the week, Asia/Taipei
  order_id uuid not null,
  redeemed_at timestamptz not null default now(),
  primary key (user_id, week_start)
);
alter table stamp_redemptions enable row level security;
-- zero policies: default-deny, same posture as stored_value_accounts /
-- stored_value_transactions, because this gates a monetary discount.
-- The primary key on (user_id, week_start) is also the double-claim
-- guard: a second redemption insert for the same week fails atomically,
-- same pattern as spend_stored_value()'s balance check.
```

Besides `shop-settings` (the switch), two Edge Functions, both verifying the caller's LIFF ID token (same
`_shared/verifyLineToken.ts` as Stored Value's customer-facing
functions — no staff PIN involved, this is entirely customer-initiated)
and sharing one `_shared/stampProgress.ts` helper so "is this week
unlocked/redeemed" can only ever be computed one way, not two
functions quietly drifting out of sync with each other:

- **`get-stamp-progress`** — for each of Mon/Tue/Wed/Thu (this week,
  Asia/Taipei), sums that member's order totals for the day and
  compares to NT$85; checks `stamp_redemptions` for this week. Returns
  `{ days: [mon,tue,wed,thu], unlocked, redeemed, weekStart }`.
- ~~**`redeem-stamp-drink`**~~ — **deleted at lockdown L2/L4.**
  Redemption now happens as one step inside `place_order()`: it
  re-derives unlocked/redeemed/is-it-Friday itself (the `place-order`
  Edge Function computes progress via the same shared helper before
  calling it) rather than trusting anything the client claims, and the
  insert into `stamp_redemptions` happens in the same transaction as
  the order itself — the `(user_id, week_start)` primary key still
  rejects a concurrent double-redeem atomically, surfaced as the same
  `already_redeemed` error.

At checkout (`app.js`), a logged-in member's stamp progress is fetched
once at page load (not re-checked per checkout-sheet open the way
Stored Value's balance is — a day's qualifying spend/this week's
redemption don't meaningfully change mid-session; it's also re-fetched
if the Asia/Taipei date changes or the page becomes visible again after
being backgrounded, so a page left open overnight doesn't show stale
circles). If it's Friday and this week is unlocked and not yet
redeemed, a banner appears in checkout; picking a drink is just adding
it to the cart like any other item, no special picker. **Update
(lockdown L2/L4):** submitting sends `redeem_stamp: true` as part of
the single `place-order` request (see the Checkout payment method
section above) rather than calling `redeem-stamp-drink` separately —
`place_order()` redeems and discounts the total
(`min(drink price, 35)`, the most expensive 飲品 line if more than one
qualifies) atomically with everything else, or not at all. A failure
(most likely a concurrent redemption elsewhere) doesn't block
checkout — it falls back to charging full price for the rest of that
attempt. The discount now prints/shows as its own "集點折抵" line
(receipt, LINE chat message, and order-history sheet all show it) —
item lines are still at full price, with the discount broken out
separately rather than distributed across items.

The 5-circle progress widget (member benefits card — see
`buildStampCardRow()`/`refreshStampWidgetUI()`) replaces the old
"累積點數" placeholder caption. Reaching it while logged in is via a new
"集點進度" entry in the member-menu popover (tap the header badge) —
the card itself (`#benefits-card`) was previously only ever opened
pre-login as a sign-up pitch; this reuses it rather than building a
second dialog, hiding its login button when already signed in.

## Step 7 — Set up the staff phone or tablet

1. On the phone or tablet (printing needs Android), open **Chrome** and go to your site's URL +
   `/staff/` (e.g. `https://yourshop-order.<subdomain>.workers.dev/staff/`)
   — this is a Cloudflare Workers-with-static-assets deployment
   (`wrangler deploy`, see `wrangler.jsonc`), and `/staff/` is PIN-gated
   by `worker.js` (`assets.run_worker_first` scopes it to `/staff/*`
   only — everything else is still served as a plain static asset).
   Enter the staff PIN when prompted. `STAFF_DASHBOARD_PIN` and
   `STAFF_DASHBOARD_SECRET` must be set first via `wrangler secret put`
   (or Cloudflare dashboard → Workers & Pages → this Worker →
   Settings → Variables and Secrets). See CLAUDE.md's "Deployment:
   Cloudflare Workers (not Pages)" section for why `.assetsignore`
   exists alongside `wrangler.jsonc` — don't delete it
2. Add it to the home screen (Chrome menu → "Add to Home screen") so it
   opens like an app
3. Tap **開始接單** so the browser allows sound, then **測試提示音** to
   check the volume. Do this each time the page says sound is blocked.
   Keep the page open with the screen on: a locked phone can't alert.
   If the page says it can't keep the screen on, set the phone's
   auto-lock to Never
4. **No printer?** Skip to step 8 — 收據列印 is off by default and the order
   cards show everything the tickets would. **With a printer**, carry on
5. Switch **收據列印** to 開 (once per device). Only orders placed after
   this print automatically; use 列印 on a card for earlier ones
6. Plug the USB thermal printer into the tablet (use a USB-OTG
   adapter/cable if the tablet only has USB-C)
7. Tap **連接印表機** — Chrome will show a device
   picker; select the printer. This permission is remembered, so you
   only need to do this once (until the printer is unplugged and a
   different port/cable is used)
8. New orders appear in **待處理** automatically (checks every 5
   seconds), earliest pickup first. **開始製作** moves one to 製作中,
   **完成** to 可取餐, **已取餐** clears it. Orders for a later day wait
   in **預約訂單** until their day. A new order chimes every 15 seconds
   until **知道了** or **開始製作**
9. A red **連線中斷，可能漏單** means no update for 30 seconds: check
   the network, new orders may be waiting

### If Chinese text prints as garbled characters

Root cause and fix confirmed on real hardware (2026-09-07) — it's
**not** a printer codepage-switch command. `FS ( C` (select UTF-8
mode) was tried on the real printer and made no difference at all —
identical bytes either way. This printer decodes raw bytes through
its own built-in GB18030-ish table by default rather than UTF-8, so
`print.js`'s `textToBytes()` now pre-encodes every Chinese/fullwidth/
punctuation character used anywhere in the app to GB18030 bytes
before sending (`GB18030_TABLE`). Confirmed correct on a real
Xprinter XP-Q200, including a full site-wide character sweep and a
real customer order.

If a *different* printer model still garbles Chinese text after this
fix, it likely defaults to a different codepage — check its manual
and let me know the model so `print.js` can be adjusted for it.

## Pickup time slots

Checkout now reserves a real 15-minute slot rather than showing a
probabilistic estimate — the customer picks one, the app checks it in
atomically, and the confirmation/receipt shows the actual committed
time. Schema (`orders.pickup_slot`, `pickup_slots`,
`reserve_pickup_slot()`) already exists; not repeated here since
README.md's usual role is documenting SQL you still need to run
yourself, and this was set up directly.

Slot start times are 6:00–8:45 Asia/Taipei in 15-minute steps (12/day,
`SLOT_LENGTH_MINUTES`/`PICKUP_WINDOW_START_HOUR`/`PICKUP_WINDOW_END_HOUR`
in `app.js`), capped at `perSlot` in `menu.json` (6) orders each, or the
limit staff saved in 接單設定. Times staff closed are shown as 暫停接單. The
picker offers today's remaining slots (earliest = now + 30min, rounded
up to the next 15-minute mark) if any are left before the window
closes and staff haven't closed them all, otherwise tomorrow's full list — see `getAvailablePickupSlots()`.
Submitting calls `reserve_pickup_slot()` first, before anything else in
the order sequence (stamp redemption, stored-value spend, the insert
itself) — a slot that fills between selection and submit shows a clear
message and refreshes the picker rather than silently failing or
blocking checkout.

**`estimateWaitMinutes()`/`getQueueCount()`/`AVG_MINUTES_PER_ITEM`/
`QUEUE_BUFFER_MINUTES` (`supabase-config.js`) are no longer called from
anywhere** — checkout used to show their queue-based estimate here
before real reserved slots existed. Left in place rather than deleted,
in case they're wanted again in some form; safe to remove once you've
seen slot booking land.

## Daily order numbers

Real orders get a plain, daily-resetting sequential number (`007`)
instead of the earlier random letter+number code (`A482`) — much
easier for staff to sort/find by. Schema (`daily_order_counters`,
`next_daily_order_number()`) already exists; not repeated here since
README.md's usual role is documenting SQL you still need to run
yourself, and this was set up directly (same pattern as the pickup
slots schema above).

Bucketed by placement time (Asia/Taipei calendar day when the order
is submitted), not by pickup time — a late-night order for tomorrow's
early pickup slot still gets today's next number, not tomorrow's #1.
Test-mode orders (`is_test = true`) keep the old random letter+number
id instead of touching the counter — both so real customer numbers
stay gap-free, and so a test order is visually distinguishable from a
real one at a glance.

## Later upgrades (optional, still mostly free)

- **Online payment** → integrate LINE Pay
- **Push notification to customer when ready** → needs the Messaging
  API on a small server function (e.g. a Vercel function), still free
  tier at this volume
- **Daily sales summary** → a simple query against the `orders` table,
  could even be a page you check each night