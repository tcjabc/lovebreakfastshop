// ============================================================
// STAFF DASHBOARD LOGIC
// ============================================================

const POLL_INTERVAL_MS = 5000; // check for new/updated orders every 5s

// ============================================================
// STAFF ACCOUNT (Supabase Auth)
//
// The dashboard signs in as the one Supabase Auth staff user, so its
// database requests carry the `authenticated` role (see
// supabase/sql/05_staff_policies.sql) instead of the public anon key.
// The Worker PIN gate on /staff/* (worker.js) stays the front door;
// this is the second layer.
//
// Its OWN client with its OWN auth storage key: the customer app runs
// on the same origin and uses supabase-config.js's default client, so
// sharing the default key would hand the staff session to any customer
// page opened in this browser. With a separate key the customer app
// never sees it.
//
// supabase-js persists the session in localStorage under this key and
// refreshes the access token automatically, so staff sign in once per
// device.
// ============================================================
const STAFF_AUTH_STORAGE_KEY = "lb-staff-auth";
const staffClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { storageKey: STAFF_AUTH_STORAGE_KEY, persistSession: true, autoRefreshToken: true },
});

let pollTimer = null;

function showLogin(message) {
  stopPolling();
  clearOrderColumns(); // don't leave order data on screen once signed out
  releaseWakeLock();
  document.getElementById("staff-dashboard").hidden = true;
  const msgEl = document.getElementById("staff-login-message");
  msgEl.textContent = message || "";
  msgEl.hidden = !message;
  document.getElementById("staff-login-error").hidden = true;
  document.getElementById("staff-login").hidden = false;
  document.getElementById("staff-login-email").focus();
}

function showDashboard() {
  document.getElementById("staff-login").hidden = true;
  document.getElementById("staff-dashboard").hidden = false;
  requestWakeLock();
}

function startPolling() {
  stopPolling();
  lastPollOkAt = Date.now(); // the 30s "no successful poll" clock starts now
  pollTimer = setInterval(refresh, POLL_INTERVAL_MS);
  refresh();
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function clearOrderColumns() {
  ["col-pending", "col-preparing", "col-ready", "col-later", "col-test"].forEach((id) => {
    document.getElementById(id).replaceChildren();
  });
  document.getElementById("later-orders-section").hidden = true;
  document.getElementById("test-orders-section").hidden = true;
  latestOrders = null;
  lastRenderKey = null;
  renderNewOrderBanner();
}

// Checked before every poll and every write. RLS denials are SILENT
// (a signed-out SELECT just returns no rows; an UPDATE matches 0 rows),
// so without this an expired session would look like an empty queue.
// getSession() refreshes an expired access token itself; if that fails
// the session comes back null. Returns true if it's safe to proceed.
//
// OFFLINE IS NOT SIGNED OUT: with an expired token and no network the
// refresh fails with a retryable error, and supabase-js KEEPS the stored
// session. Showing the sign-in screen then would stop polling for good on
// a phone that merely lost signal, so that case just returns false (a
// failed poll — the 連線中斷 banner covers it) and the next poll retries.
function isOfflineAuthError(error) {
  return Boolean(error) && error.name === "AuthRetryableFetchError";
}

async function ensureStaffSession() {
  const { data, error } = await staffClient.auth.getSession();
  if (isOfflineAuthError(error)) {
    console.warn("[StaffAuth] can't refresh the session right now (offline?) — will retry", error);
    return false;
  }
  if (error || !data.session) {
    if (error) console.error("[StaffAuth] session check failed", error);
    showLogin("登入已失效，請重新登入。");
    return false;
  }
  return true;
}

function loginErrorMessage(error) {
  const code = error && (error.code || "");
  const msg = ((error && error.message) || "").toLowerCase();
  if (code === "invalid_credentials" || msg.includes("invalid login credentials")) return "電子郵件或密碼錯誤";
  if (code === "email_not_confirmed") return "此帳號尚未完成驗證";
  if (code === "over_request_rate_limit" || error.status === 429) return "嘗試次數過多，請稍後再試";
  if (msg.includes("fetch") || msg.includes("network")) return "無法連線，請檢查網路後再試";
  return "登入失敗，請稍後再試";
}

async function handleStaffLogin(e) {
  e.preventDefault();
  const email = document.getElementById("staff-login-email").value.trim();
  const passwordEl = document.getElementById("staff-login-password");
  const errorEl = document.getElementById("staff-login-error");
  const submitBtn = document.getElementById("staff-login-submit");
  errorEl.hidden = true;

  if (!email || !passwordEl.value) {
    errorEl.textContent = "請輸入電子郵件和密碼";
    errorEl.hidden = false;
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = "登入中…";
  try {
    const { error } = await staffClient.auth.signInWithPassword({ email, password: passwordEl.value });
    if (error) {
      console.error("[StaffAuth] sign-in failed", error);
      errorEl.textContent = loginErrorMessage(error);
      errorEl.hidden = false;
      return;
    }
    passwordEl.value = "";
    showDashboard();
    startPolling();
  } catch (err) {
    console.error("[StaffAuth] sign-in threw", err);
    errorEl.textContent = loginErrorMessage(err);
    errorEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "登入";
  }
}

async function handleStaffSignOut() {
  if (!confirm("確定要登出嗎？登出後需重新輸入帳號密碼。")) return;
  // scope "local": sign out THIS device only. The shop has one shared
  // staff account, so the default ("global") would also sign out every
  // other tablet using it.
  const { error } = await staffClient.auth.signOut({ scope: "local" });
  if (error) console.error("[StaffAuth] sign-out failed", error);
  showLogin("已登出。");
}

// Shop info and pickup rules from /menu.json (orders carry their own item
// names/prices). null until loadShopInfo()
// resolves, or if it failed; the order queue works either way.
let SHOP_INFO = null;
let PICKUP_RULES = null; // menu.json's rules.pickup, for 接單設定
// Receipt header when shopInfo didn't load — a literal, not read from
// menu.json, precisely because it's only used when that fetch failed.
// Every character is in print.js's GB18030_TABLE.
const RECEIPT_FALLBACK_SHOP_NAME = "樂福早餐店";

async function loadShopInfo() {
  const nameEl = document.getElementById("staff-shop-name");
  try {
    const res = await fetch("/menu.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`menu.json HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.shopInfo) throw new Error("menu.json has no shopInfo");
    SHOP_INFO = data.shopInfo;
    PICKUP_RULES = (data.rules && data.rules.pickup) || null;
    nameEl.textContent = SHOP_INFO.name;
  } catch (err) {
    console.error("[Menu] failed to load menu.json", err);
    nameEl.textContent = "菜單載入失敗，請重新整理";
  }
}

// ============================================================
// PER-DEVICE SETTINGS (localStorage — never the database)
//
//   lb-staff-print  { on, since }  收據列印. Default OFF: a phone with no
//                   printer. `since` is the created_at of the newest order
//                   that existed at switch-on; only later orders auto-print.
//   lb-staff-alert  { on }         新訂單提示. Default ON.
//   lb-staff-seen   { seen, unacked, chimeOwed, lastChimeAt } — see NEW-ORDER ALERT.
// ============================================================
const PRINT_SETTING_KEY = "lb-staff-print";
const ALERT_SETTING_KEY = "lb-staff-alert";
const SEEN_ORDERS_KEY = "lb-staff-seen";

function loadSetting(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function saveSetting(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.error(`[Settings] could not save ${key}`, err);
  }
}

function renderSwitch(id, on) {
  const btn = document.getElementById(id);
  btn.setAttribute("aria-checked", String(on));
  btn.querySelector(".switch-state").textContent = on ? "開" : "關";
}

// ------------------------------------------------------------
// 收據列印 開/關
//
// OFF means this device never touches printing at all: no auto-print, no
// print buttons/banners/⚠️, no orders.printed writes — and print.js is not
// even loaded, because it reaches for navigator.usb as soon as it runs.
// ------------------------------------------------------------
const savedPrint = loadSetting(PRINT_SETTING_KEY);
let printingOn = Boolean(savedPrint && savedPrint.on === true && Number.isFinite(Date.parse(savedPrint.since)));
let printSince = printingOn ? savedPrint.since : null;
let printingStopRequested = false; // switched off while a job is running: finish that job, start no more

// The <script> tags (with their ?v=) live in #print-scripts, an inert
// <template> in index.html. Loads them once, in order; a failure can be
// retried by the next print.
let printScriptsPromise = null;
function loadPrintScripts() {
  if (window.ThermalPrinter) return Promise.resolve();
  if (!printScriptsPromise) {
    const sources = [...document.getElementById("print-scripts").content.querySelectorAll("script")].map((el) =>
      el.getAttribute("src")
    );
    printScriptsPromise = (async () => {
      for (const src of sources) {
        await new Promise((resolve) => {
          const el = document.createElement("script");
          el.src = src;
          el.onload = resolve;
          el.onerror = resolve; // receipt-logo.js is optional; a missing print.js is caught below
          document.body.appendChild(el);
        });
      }
      if (!window.ThermalPrinter) throw new Error("print.js failed to load");
    })();
    printScriptsPromise.catch(() => {
      printScriptsPromise = null;
    });
  }
  return printScriptsPromise;
}

function renderPrintSetting() {
  renderSwitch("print-switch", printingOn);
  document.getElementById("connect-printer-btn").hidden = !printingOn;
  document.getElementById("test-label-btn").hidden = !printingOn;
  document.getElementById("autoprint-paused-banner").hidden = !(printingOn && autoPrintPaused);
  document.getElementById("autoprint-halted-banner").hidden = !(printingOn && autoPrintHalted);
  if (!printingOn) {
    closePreview();
    document.getElementById("print-backlog-hint").hidden = true;
  }
}

// The cut-off is the newest existing order's own created_at (server
// clock), not this device's clock, which may be minutes off.
async function switchPrintingOn() {
  if (!(await ensureStaffSession())) throw new Error("no session");
  const { data, error } = await staffClient
    .from("orders")
    .select("created_at")
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  await loadPrintScripts();
  printSince = data.length > 0 ? data[0].created_at : new Date(0).toISOString();
  printingOn = true;
  saveSetting(PRINT_SETTING_KEY, { on: true, since: printSince });
}

async function switchPrintingOff() {
  printingStopRequested = true;
  try {
    // A job already at the printer finishes (and is marked printed) first.
    while (printJobsRunning() || autoPrintRunning) await new Promise((resolve) => setTimeout(resolve, 200));
    printingOn = false;
    printSince = null;
    autoPrintCandidates = [];
    autoPrintPaused = false;
    printFailed.clear();
    saveSetting(PRINT_SETTING_KEY, { on: false });
  } finally {
    printingStopRequested = false;
  }
}

async function handlePrintSwitch() {
  const btn = document.getElementById("print-switch");
  btn.disabled = true;
  try {
    if (printingOn) await switchPrintingOff();
    else await switchPrintingOn();
  } catch (err) {
    console.error("[Print] could not change the 收據列印 switch", err);
    alert("無法開啟收據列印，請檢查網路後再試。");
  } finally {
    btn.disabled = false;
    renderPrintSetting();
    refresh();
  }
}

// Auto-print bookkeeping — both in-memory only (session-scoped, not
// persisted). Whether an order has actually been printed lives in
// Supabase (orders.printed) precisely so *that* survives a reload;
// these two only need to survive within one page session:
//   - printingInFlight: guards against a slow print still running
//     when the next poll tick fires, before its printed=true update
//     has landed in Supabase.
//   - printFailed: orders whose auto-print failed; the queue is paused
//     (see pauseAutoPrint()) until 重新開始自動列印 clears this set and
//     retries them. The manual Print button isn't gated by it.
const printingInFlight = new Set();
const printFailed = new Set();
// Set once marking an order printed fails. Auto-print then stops for the
// rest of this page session: the physical print already happened, and
// with printed still false the next poll would print it again, forever.
let autoPrintHalted = false;

// ------------------------------------------------------------
// Self-update after a deploy (same idea as app.js). The dashboard runs
// for days on the shop tablet, often installed as its own app, so it
// polls /version.json — the Worker's deploy id, which changes on every
// `wrangler deploy` (see worker.js) — every 5 minutes and whenever the
// page becomes visible again, and reloads when it changes. Only at a
// safe moment: between polls (refreshesInFlight === 0), with no print
// job running (activePrintJobs / printingInFlight) and the auto-print
// queue idle, the 會員儲值 panel
// closed, and — on the sign-in screen — nothing typed in yet. The
// reload keeps the staff Supabase session (localStorage, "lb-staff-auth")
// and the Worker's PIN cookie (staff_session, 12h), so staff don't have
// to sign in or re-enter the PIN.
// ------------------------------------------------------------
const APP_UPDATE_CHECK_MS = 5 * 60 * 1000;
let appVersionBaseline = null;
let appUpdatePending = false;
// Print jobs in progress (manual 列印, auto-print and 測試列印 all count),
// with their start time. print.js times out any single USB send after
// 20s, so a job always ends — but if one ever doesn't, the self-update
// must not wait forever: a job older than PRINT_JOB_STUCK_MS is logged
// and dropped from this list.
const PRINT_JOB_STUCK_MS = 2 * 60 * 1000;
const activePrintJobs = new Map(); // jobId -> { label, startedAt }
let nextPrintJobId = 1;

function beginPrintJob(label) {
  const id = nextPrintJobId++;
  activePrintJobs.set(id, { label, startedAt: Date.now() });
  return id;
}

function endPrintJob(id) {
  activePrintJobs.delete(id);
}

function printJobsRunning() {
  const now = Date.now();
  for (const [id, job] of activePrintJobs) {
    if (now - job.startedAt > PRINT_JOB_STUCK_MS) {
      console.error(`[Print] job "${job.label}" stuck for ${Math.round((now - job.startedAt) / 1000)}s — clearing it so updates aren't blocked`);
      activePrintJobs.delete(id);
    }
  }
  if (activePrintJobs.size === 0 && printingInFlight.size > 0 && !autoPrintRunning) printingInFlight.clear(); // orphaned marker
  return activePrintJobs.size > 0;
}

async function fetchAppVersion() {
  try {
    const res = await fetch("/version.json", { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data.version === "string" && data.version ? data.version : null;
  } catch {
    return null;
  }
}

async function checkForAppUpdate() {
  if (appUpdatePending) return maybeReloadForUpdate();
  const version = await fetchAppVersion();
  if (!version) return;
  if (appVersionBaseline === null) {
    appVersionBaseline = version;
    return;
  }
  if (version !== appVersionBaseline) {
    console.log(`[Update] new deploy ${version} (loaded under ${appVersionBaseline}) — will reload when safe`);
    appUpdatePending = true;
    maybeReloadForUpdate();
  }
}

function isSafeToReloadForUpdate() {
  if (refreshesInFlight > 0 || printJobsRunning() || autoPrintRunning) return false;
  if (alertsOn && Object.keys(unackedOrders).length > 0) return false; // a reload can re-lock audio mid-alert
  if (!document.getElementById("sv-panel").hidden) return false; // a top-up may be half-typed
  if (!document.getElementById("stamp-panel").hidden) return false;
  if (!document.getElementById("close-order-panel").hidden) return false;
  if (!document.getElementById("days-panel").hidden) return false;
  if (!document.getElementById("staff-login").hidden) {
    const typed = document.getElementById("staff-login-email").value || document.getElementById("staff-login-password").value;
    if (typed) return false;
  }
  return true;
}

function maybeReloadForUpdate() {
  if (!appUpdatePending || !isSafeToReloadForUpdate()) return;
  location.reload();
}

// null on error (as opposed to [] = genuinely no open orders), so a
// failed fetch never wipes the columns and looks like an empty queue.
// Times out: a request left hanging by a phone changing networks must
// not hold up a deploy self-update (refreshesInFlight) forever.
const FETCH_TIMEOUT_MS = 15 * 1000;
async function fetchOrders() {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  const { data, error } = await staffClient
    .from("orders")
    .select("*")
    .in("status", ["pending", "preparing", "ready"])
    .order("created_at", { ascending: true })
    .abortSignal(abort.signal);
  clearTimeout(timer);

  if (error) {
    console.error("Fetch orders failed", error);
    return null;
  }
  return data;
}

// ---- Taipei time (same fixed +8h trick as print.js's formatPickupTime();
// the phone's own time zone is never used) ----
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

function toTaipei(time) {
  return new Date(new Date(time).getTime() + TAIPEI_OFFSET_MS); // read with getUTC*()
}

function taipeiDayNumber(time) {
  return Math.floor((new Date(time).getTime() + TAIPEI_OFFSET_MS) / 86400000);
}

function formatTime(isoString) {
  const d = toTaipei(isoString);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function formatDate(isoString) {
  const d = toTaipei(isoString);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${WEEKDAY_LABELS[d.getUTCDay()]})`;
}

// "07:15" today, "12/28 (一) 07:15" on any other day.
function formatDayTime(isoString) {
  const time = formatTime(isoString);
  return taipeiDayNumber(isoString) === taipeiDayNumber(Date.now()) ? time : `${formatDate(isoString)} ${time}`;
}

function isLaterDay(order) {
  return Boolean(order.pickup_slot) && taipeiDayNumber(order.pickup_slot) > taipeiDayNumber(Date.now());
}

// Earliest pickup first, then oldest order; no slot last. Used by the
// columns and by the auto-print queue.
function comparePickup(a, b) {
  const slotA = a.pickup_slot ? Date.parse(a.pickup_slot) : Infinity;
  const slotB = b.pickup_slot ? Date.parse(b.pickup_slot) : Infinity;
  if (slotA !== slotB) return slotA - slotB;
  return Date.parse(a.created_at) - Date.parse(b.created_at);
}

// The card IS the kitchen ticket when nothing is printed, so it carries
// everything both printed documents do. textContent only: names and notes
// are customer-typed.
function buildCard(order) {
  const template = document.getElementById("order-card-template");
  const card = template.content.firstElementChild.cloneNode(true);
  const setOrRemove = (selector, text) => {
    const el = card.querySelector(selector);
    if (text) el.textContent = text;
    else el.remove();
  };

  card.querySelector(".order-pickup").textContent = order.pickup_slot ? formatDayTime(order.pickup_slot) : "未指定時間";
  card.querySelector(".order-id").textContent = `#${order.short_id}`;

  if (printingOn && printFailed.has(order.id)) {
    const warn = document.createElement("span");
    warn.className = "print-warning";
    warn.title = "自動列印失敗，請按「列印」重試";
    warn.textContent = "⚠️";
    card.querySelector(".order-id").after(warn);
  }

  const itemsEl = card.querySelector(".order-items");
  order.items.forEach((item) => {
    const line = document.createElement("div");
    line.className = "order-item";
    line.textContent = `${orderLineName(item)} x${item.qty}`;
    itemsEl.appendChild(line);
    if (item.modifiers) {
      const mods = document.createElement("div");
      mods.className = "order-modifiers";
      appendModifiers(mods, item.modifiers);
      itemsEl.appendChild(mods);
    }
  });

  setOrRemove(".order-note", order.note && `備註：${order.note}`);
  setOrRemove(".order-member", order.member_name);
  const noShows = noShowCounts[order.user_id];
  setOrRemove(".order-no-show", noShows ? `未取餐紀錄：${noShows} 次` : "");
  // Same wording as the printed label — see buildCustomerLabelModel() in print.js.
  card.querySelector(".order-payment").textContent = order.payment_method === "stored_value" ? "已用儲值支付" : "現場付款";
  setOrRemove(".order-discount", order.stamp_discount ? `集點折抵 -NT$${order.stamp_discount}` : "");
  card.querySelector(".order-total").textContent = `總計 NT$${order.total}`;
  card.querySelector(".order-time").textContent = `下單 ${formatDayTime(order.created_at)}`;

  const actions = card.querySelector(".order-actions");
  const addAction = (label, className, onClick) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `action-btn ${className}`;
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    actions.appendChild(btn);
  };

  if (printingOn) {
    addAction("🖨️ 列印", "print-btn", () => handlePrint(order));
    addAction("👁️ 預覽", "print-btn", () => handlePreview(order));
  }

  if (order.status === "pending") {
    addAction("開始製作", "primary-btn", () => {
      acknowledgeOrders([order.id]);
      updateStatus(order, "preparing");
    });
  } else if (order.status === "preparing") {
    addAction("完成", "primary-btn", () => updateStatus(order, "ready"));
  } else if (order.status === "ready") {
    addAction("已取餐", "primary-btn", () => updateStatus(order, "completed"));
  }

  addAction("取消訂單", "close-btn", () => openClosePanel(order, "cancelled"));
  if (canMarkNoShow(order)) addAction("未取餐", "close-btn", () => openClosePanel(order, "no_show"));

  return card;
}

// Updates one order and asks for the row back. An UPDATE that RLS
// doesn't allow isn't an error — it just matches 0 rows — so "no row
// came back" is treated as a failure too; a permissions problem must
// never look like success. Returns true only if the row really changed.
// `fromStatus`: only change it if it still has this status, so a tap on an
// out-of-date card can't undo what another device just did.
async function updateOrderRow(orderId, changes, fromStatus = null) {
  let query = staffClient.from("orders").update(changes).eq("id", orderId);
  if (fromStatus) query = query.eq("status", fromStatus);
  const { data, error } = await query.select("id");
  if (error) {
    console.error("[Orders] update failed", changes, error);
    return false;
  }
  if (!data || data.length === 0) {
    console.error("[Orders] update matched 0 rows (no permission, or the order changed or no longer exists)", orderId, changes);
    return false;
  }
  return true;
}

async function updateStatus(order, newStatus) {
  if (!(await ensureStaffSession())) {
    // Signed out already shows the sign-in screen; offline must say so.
    if (!document.getElementById("staff-dashboard").hidden) alert("無法連線，訂單狀態沒有變更。請檢查網路後再試。");
    return;
  }
  const ok = await updateOrderRow(order.id, { status: newStatus }, order.status);
  if (!ok) {
    alert("更新失敗：訂單狀態沒有變更。可能已在其他裝置更新或取消，請查看最新狀態。若仍無法更新，請重新整理頁面。");
    refresh();
    return;
  }
  refresh();
}

// ============================================================
// 取消訂單 / 未取餐 — through the close-order Edge Function, never a direct
// table write: cancelling can move money. It checks this device's staff
// sign-in, and the PIN too when stored value will be refunded. Asking
// twice is safe (one refund), so a lost connection just says try again.
// ============================================================
const NO_SHOW_REFRESH_MS = 60 * 1000;
let noShowCounts = {}; // { user_id: times }, members with an open order only
let noShowLoadedFor = "";
let noShowLoadedAt = 0;
let closeTarget = null; // { order, status } while the panel is open

function canMarkNoShow(order) {
  return order.status === "ready" && (!order.pickup_slot || Date.parse(order.pickup_slot) <= Date.now());
}

// Guests have no id, so they can't be counted. Test orders never count.
async function loadNoShowCounts(orders) {
  const ids = [...new Set(orders.map((o) => o.user_id).filter(Boolean))].sort();
  const key = ids.join();
  if (ids.length === 0 || (key === noShowLoadedFor && Date.now() - noShowLoadedAt < NO_SHOW_REFRESH_MS)) return;
  noShowLoadedFor = key;
  noShowLoadedAt = Date.now();
  const { data, error } = await staffClient
    .from("orders")
    .select("user_id")
    .eq("status", "no_show")
    .eq("is_test", false)
    .in("user_id", ids);
  if (error) {
    console.error("[NoShow] count failed", error); // keep the last known counts
    return;
  }
  const counts = {};
  data.forEach((row) => (counts[row.user_id] = (counts[row.user_id] || 0) + 1));
  noShowCounts = counts;
  if (pollTimer && latestOrders) renderOrders(latestOrders, latestTestOrders);
}

function openClosePanel(order, status) {
  closeTarget = { order, status };
  const cancelling = status === "cancelled";
  const storedValue = order.payment_method === "stored_value";
  const lines = [];
  if (cancelling) {
    if (storedValue) lines.push(`NT$${order.total} 會退回會員儲值。`);
    lines.push("顧客不會收到通知，請自行聯絡。");
  } else {
    if (storedValue) lines.push("已付的儲值不會退回。");
    lines.push(order.user_id ? "會列入這位會員的未取餐紀錄。" : "訪客訂單無法累計未取餐次數。");
  }
  lines.push("確認後無法復原。");

  document.getElementById("close-order-title").textContent = `${cancelling ? "取消訂單" : "未取餐"} #${order.short_id}？`;
  document.getElementById("close-order-text").textContent = lines.join("\n");
  document.getElementById("close-order-submit").textContent = cancelling ? "確認取消訂單" : "確認未取餐";
  document.getElementById("close-order-pin-row").hidden = !(cancelling && storedValue);
  document.getElementById("close-order-pin").value = "";
  document.getElementById("close-order-error").hidden = true;
  document.getElementById("close-order-backdrop").hidden = false;
  document.getElementById("close-order-panel").hidden = false;
}

function dismissClosePanel() {
  if (document.getElementById("close-order-submit").disabled) return; // wait for the answer
  closeTarget = null;
  document.getElementById("close-order-pin").value = "";
  document.getElementById("close-order-backdrop").hidden = true;
  document.getElementById("close-order-panel").hidden = true;
  maybeReloadForUpdate();
}

async function submitCloseOrder() {
  const errorEl = document.getElementById("close-order-error");
  const showError = (kind, message) => {
    errorEl.className = `sv-error ${kind}`;
    errorEl.textContent = message;
    errorEl.hidden = false;
  };
  const btn = document.getElementById("close-order-submit");
  if (btn.disabled || !closeTarget) return;
  errorEl.hidden = true;

  const { order, status } = closeTarget;
  const payload = { order_id: order.id, status };
  if (!document.getElementById("close-order-pin-row").hidden) {
    payload.pin = document.getElementById("close-order-pin").value.trim();
    if (!payload.pin) return showError("generic", "請輸入PIN碼");
  }

  btn.disabled = true;
  let result;
  try {
    if (await ensureStaffSession()) {
      const { data } = await staffClient.auth.getSession();
      result = await callStoredValueFunction("close-order", payload, data.session.access_token);
    } else {
      result = { ok: false, code: "network" };
    }
  } catch (err) {
    console.error("[CloseOrder] failed", err);
    result = { ok: false, code: "network" };
  } finally {
    btn.disabled = false;
  }

  if (result.ok) {
    acknowledgeOrders([order.id]);
    noShowLoadedAt = 0;
    dismissClosePanel();
    refresh();
    if (result.refunded > 0) alert(`#${order.short_id} 已取消，NT$${result.refunded} 已退回。會員目前餘額 NT$${result.balance}。`);
  } else if (result.code === "invalid_pin") {
    showError("pin", "PIN碼錯誤");
  } else if (result.code === "not_staff") {
    showError("generic", "⚠️ 登入已失效，請登出後重新登入");
  } else if (result.code === "too_early") {
    showError("generic", "⚠️ 訂單尚未完成，或取餐時間還沒到");
  } else if (result.code === "already_closed" || result.code === "order_not_found") {
    showError("generic", "⚠️ 這筆訂單已經結束，請關閉後查看最新狀態");
    refresh();
  } else {
    showError("generic", "⚠️ 無法確認是否完成，請再按一次。不會重複退款。");
  }
}

// Shape ThermalPrinter.printOrder()/buildReceiptPreview() both expect
// — shared so the preview can never drift from what actually prints.
function receiptDataFor(order) {
  return {
    shopName: SHOP_INFO ? SHOP_INFO.name : RECEIPT_FALLBACK_SHOP_NAME,
    shortId: order.short_id,
    items: order.items,
    total: order.total,
    note: order.note,
    time: formatTime(order.created_at),
    paymentMethod: order.payment_method,
    stampDiscount: order.stamp_discount,
    pickupSlot: order.pickup_slot,
    memberName: order.member_name,
    stampSnapshot: stampsEnabled ? order.stamp_snapshot : null, // 集點活動 off (or unknown) → no circles; a real 集點折抵 line still prints
    balanceSnapshot: order.balance_snapshot,
  };
}

// Returns whether printed=true actually landed (see updateOrderRow()).
async function markPrinted(order) {
  return updateOrderRow(order.id, { printed: true });
}

// The physical print happened but printed=true didn't stick. Left alone,
// the next poll would see printed=false and print it again every 5s — so
// stop auto-print entirely (until reload), say so on screen, and alert
// once. Manual 列印 still works.
function haltAutoPrint(order) {
  printFailed.add(order.id); // this order also shows the ⚠️ icon
  if (autoPrintHalted) return;
  autoPrintHalted = true;
  renderPrintSetting();
  alert(
    `訂單 #${order.short_id} 已列印，但無法標記為「已列印」（可能是登入已失效或沒有權限）。\n` +
      "為避免重複列印，自動列印已暫停。請重新整理頁面，若仍發生請重新登入。"
  );
}

// Shared by the manual Print button and the auto-print sweep below —
// the only difference is whether a failure shows a blocking alert()
// (fine for a direct button click; would be disruptive popping up
// unprompted from a background poll tick, where the on-card warning
// icon is the right amount of visible instead). Returns whether the
// print actually succeeded, so callers can react (mark printed, flag
// the warning icon) without duplicating the try/catch.
//
// ThermalPrinter.printOrder() sends both the kitchen ticket and the
// customer label (in that order) before resolving, and throws if
// either transferOut fails — so markPrinted() below only ever fires
// once both documents have gone out successfully, not after just one.
async function handlePrint(order, { silent = false } = {}) {
  if (!printingOn || printingStopRequested) return false;
  const jobId = beginPrintJob(`order #${order.short_id}`); // a deploy self-update must never interrupt a print
  try {
    await loadPrintScripts();
    await ThermalPrinter.printOrder(receiptDataFor(order));
    if (!(await markPrinted(order))) {
      haltAutoPrint(order); // alerts even when silent — this one needs a human
      return false;
    }
    printFailed.delete(order.id);
    return true;
  } catch (err) {
    console.error(err);
    if (!silent) {
      alert("列印失敗，請確認印表機已連接");
    }
    return false;
  } finally {
    endPrintJob(jobId);
    maybeReloadForUpdate();
  }
}

// ------------------------------------------------------------
// Auto-print QUEUE — one order at a time, in pickup order.
//
// refresh() hands every poll's live orders to autoPrintPendingOrders(),
// which only refreshes the candidate list and makes sure ONE queue
// runner is going. The runner prints the next waiting order, waits for
// it to finish (print.js also serialises every printer job behind one
// lock), marks it printed, then takes the next — so 4 waiting orders
// print back to back, and an order that arrives mid-queue (picked up by
// a later poll) is simply printed after them.
//
// Order: earliest pickup slot first, then oldest order first (orders
// without a slot last).
//
// A FAILED PRINT PAUSES the queue — it does not skip ahead. A print
// failure is almost always the printer itself (off, out of paper, USB
// cable, lost permission), so carrying on would just fail every
// remaining order the same way, one after another. Instead: the order
// gets its ⚠️, the red paused banner explains, and 重新開始自動列印
// (after fixing the printer / tapping 連接印表機) retries it and carries
// on. A failed *printed=true* write is the separate, stronger
// haltAutoPrint() below (needs a reload: permissions/session problem).
// ------------------------------------------------------------
let autoPrintCandidates = [];           // latest poll's unprinted pending live orders
let autoPrintRunning = false;
let autoPrintPaused = false;
const printedThisSession = new Set();   // printed + marked, but the poll may not reflect it yet

// Only orders placed after 收據列印 was switched on. Older ones still
// waiting are counted in a hint instead, so nobody assumes they printed.
function autoPrintPendingOrders(orders) {
  if (!printingOn) return;
  const unprinted = orders.filter((o) => o.status === "pending" && !o.printed && !printedThisSession.has(o.id));
  const isNew = (o) => Date.parse(o.created_at) > Date.parse(printSince);
  autoPrintCandidates = unprinted.filter(isNew).sort(comparePickup);

  const backlog = unprinted.length - autoPrintCandidates.length;
  const hint = document.getElementById("print-backlog-hint");
  hint.textContent = `有 ${backlog} 筆開啟列印前的訂單不會自動列印，需要時請按訂單上的「列印」。`;
  hint.hidden = backlog === 0;

  if (!autoPrintRunning) runAutoPrintQueue();
}

function nextAutoPrintOrder() {
  return autoPrintCandidates.find(
    (o) => !printedThisSession.has(o.id) && !printFailed.has(o.id) && !printingInFlight.has(o.id)
  );
}

async function runAutoPrintQueue() {
  if (autoPrintRunning) return;
  autoPrintRunning = true;
  try {
    for (;;) {
      if (!printingOn || printingStopRequested || autoPrintHalted || autoPrintPaused) break;
      const order = nextAutoPrintOrder();
      if (!order) break;

      printingInFlight.add(order.id);
      console.log(`[AutoPrint] printing #${order.short_id} (${autoPrintCandidates.length} unprinted in the last poll)`);
      const ok = await handlePrint(order, { silent: true });
      printingInFlight.delete(order.id);

      if (ok) {
        printedThisSession.add(order.id);
        console.log(`[AutoPrint] #${order.short_id} printed and marked printed=true`);
      } else if (!autoPrintHalted) {
        // handlePrint() returned false because the PRINT failed (a failed
        // printed=true write halts instead — see haltAutoPrint()).
        printFailed.add(order.id);
        pauseAutoPrint(order);
      }
      refresh(); // show the ✓/⚠️ right away instead of waiting for the next poll tick
    }
  } finally {
    autoPrintRunning = false;
    maybeReloadForUpdate(); // a deploy waiting for the queue to drain can apply now
  }
}

function pauseAutoPrint(order) {
  autoPrintPaused = true;
  document.getElementById("autoprint-paused-order").textContent = `#${order.short_id}`;
  renderPrintSetting();
  console.error(`[AutoPrint] #${order.short_id} failed to print — auto-print paused until 重新開始自動列印`);
}

// 重新開始自動列印: retry the failed order(s) and carry on with the queue.
function resumeAutoPrint() {
  autoPrintPaused = false;
  printFailed.clear();
  renderPrintSetting();
  refresh(); // re-reads the queue; the runner starts from the oldest unprinted order
}

// Renders the exact same {text, align, bold, size} lines print.js
// would send to the printer, as plain HTML — lets spacing/alignment
// changes in print.js be checked on screen without a physical test
// print. Two documents now print per order (kitchen ticket, customer
// label); the preview shows both, in the same order they'll print, so
// it can't drift from what printOrder() actually sends.
function renderPreviewDoc(container, title, lines, { withLogo = false } = {}) {
  const heading = document.createElement("div");
  heading.className = "receipt-preview-doc-title";
  heading.textContent = title;
  container.appendChild(heading);

  if (withLogo) renderLogoPreview(container);

  lines.forEach((line) => {
    const div = document.createElement("div");
    div.className = "receipt-preview-line";
    if (line.align === "center") div.classList.add("center");
    if (line.bold) div.classList.add("bold");
    if (line.size === "large") div.classList.add("large");
    div.textContent = line.text;
    container.appendChild(div);
  });
}

// The customer label's raster logo, drawn dot-for-dot from the same
// bitmap print.js sends (ThermalPrinter.getReceiptLogo()), at its real
// share of the 576-dot line. Nothing is drawn if the logo is
// unavailable — exactly like the printed label.
function renderLogoPreview(container) {
  const logo = ThermalPrinter.getReceiptLogo();
  if (!logo) return;
  const canvas = document.createElement("canvas");
  canvas.width = logo.width;
  canvas.height = logo.height;
  canvas.className = "receipt-preview-logo";
  canvas.style.width = `${(logo.width / ThermalPrinter.PRINT_WIDTH_DOTS) * 100}%`;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(logo.width, logo.height);
  for (let y = 0; y < logo.height; y++) {
    for (let x = 0; x < logo.width; x++) {
      const black = logo.rows[y * logo.bytesPerRow + (x >> 3)] & (0x80 >> (x & 7));
      const i = (y * logo.width + x) * 4;
      const v = black ? 0 : 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  container.appendChild(canvas);
}

async function handlePreview(order) {
  try {
    await loadPrintScripts();
  } catch (err) {
    console.error(err);
    alert("無法載入收據預覽，請檢查網路後再試");
    return;
  }
  showReceiptPreview(receiptDataFor(order), { kitchenTicket: true });
}

function showReceiptPreview(data, { kitchenTicket }) {
  const body = document.getElementById("receipt-preview-body");
  body.style.width = `${ThermalPrinter.CHARS_PER_LINE}ch`;
  body.innerHTML = "";
  if (kitchenTicket) renderPreviewDoc(body, "🍳 廚房單", ThermalPrinter.buildKitchenTicketPreview(data));
  renderPreviewDoc(body, "🧾 顧客收據", ThermalPrinter.buildCustomerLabelPreview(data), { withLogo: true });

  document.getElementById("receipt-preview-backdrop").hidden = false;
  document.getElementById("receipt-preview").hidden = false;
}

// ---- 🧾 測試列印: one sample customer label (with the logo) ----
// No order is created and nothing is marked printed. Every Chinese
// character below is one print.js's GB18030_TABLE already covers
// (checked), so the test shows real printer output, not fallback bytes.
function sampleLabelData() {
  return {
    shopName: SHOP_INFO ? SHOP_INFO.name : RECEIPT_FALLBACK_SHOP_NAME,
    shortId: "000",
    items: [
      { category: "漢堡", name: "生菜肉排蛋", modifiers: "+加起司", qty: 1, subtotal: 80 },
      { category: "點心", name: "脆薯", modifiers: "", qty: 2, subtotal: 60 },
    ],
    total: 140,
    note: "測試列印，非訂單",
    time: formatTime(new Date().toISOString()),
    paymentMethod: "cash_on_pickup",
    stampDiscount: 0,
    pickupSlot: null,
    memberName: null,
    stampSnapshot: null,
    balanceSnapshot: null,
  };
}

async function handleTestLabel() {
  if (!printingOn || printingStopRequested) return;
  const data = sampleLabelData();
  const btn = document.getElementById("test-label-btn");
  btn.disabled = true;
  const jobId = beginPrintJob("test label");
  try {
    await loadPrintScripts();
    showReceiptPreview(data, { kitchenTicket: false }); // show what's being printed
    await ThermalPrinter.printTestLabel(data);
  } catch (err) {
    console.error("[TestLabel] print failed", err);
    alert("測試列印失敗，請確認印表機已連接");
  } finally {
    btn.disabled = false;
    endPrintJob(jobId);
    maybeReloadForUpdate();
  }
}

function closePreview() {
  document.getElementById("receipt-preview-backdrop").hidden = true;
  document.getElementById("receipt-preview").hidden = true;
}

// A poll tick. Wrapped so the deploy self-update (maybeReloadForUpdate())
// only ever happens BETWEEN polls: refreshesInFlight counts overlapping
// calls (updateStatus()/auto-print also call refresh() directly).
let refreshesInFlight = 0;
async function refresh() {
  refreshesInFlight++;
  try {
    await refreshOnce();
  } finally {
    refreshesInFlight--;
    maybeReloadForUpdate();
  }
}

let refreshSeq = 0;
let lastAppliedSeq = 0;
let latestTestOrders = [];
let latestOrders = null;  // live orders from the last good poll; null until there is one
let lastRenderKey = null; // skips re-rendering when nothing changed, so a poll can't swallow a tap

async function refreshOnce() {
  const seq = ++refreshSeq;
  if (!(await ensureStaffSession())) return; // signed out → sign-in screen, polling stopped; offline → next poll retries
  const orders = await fetchOrders();
  if (orders === null) return; // fetch failed — keep the last good render rather than showing an empty queue
  if (!pollTimer) return; // signed out while this was loading
  lastPollOkAt = Date.now();
  renderConnectionBanner();
  if (seq < lastAppliedSeq) return; // a slow, older answer must not overwrite a newer one
  lastAppliedSeq = seq;

  // Test orders (is_test = true — decided server-side by place-order
  // from feature_flags for the verified LINE user) never mix into the live
  // kitchen queue, its alerts or its auto-print sweep; they render in their
  // own section below instead. Split once here rather than filtering in
  // the DB query so both views come from the same poll tick and can't
  // drift out of sync with each other.
  latestOrders = orders.filter((o) => !o.is_test);
  latestTestOrders = orders.filter((o) => o.is_test);

  trackNewOrders(latestOrders);
  renderOrders(latestOrders, latestTestOrders);
  loadNoShowCounts(orders); // not awaited: the queue never waits for it
  autoPrintPendingOrders(latestOrders); // test orders are never auto-printed
  if (!document.getElementById("days-panel").hidden) loadSlotCounts(); // only updates the numbers on the buttons
}

function renderOrders(liveOrders, testOrders) {
  // Today's date is part of the key: at Taipei midnight 預約訂單 move into
  // the live columns even though no order changed.
  // 未取餐 appears when a pickup time passes, also without an order changing.
  const overdue = [...liveOrders, ...testOrders].filter(canMarkNoShow).map((o) => o.id);
  const key = JSON.stringify([taipeiDayNumber(Date.now()), printingOn, [...printFailed], liveOrders, testOrders, overdue, noShowCounts]);
  if (key === lastRenderKey) return;
  lastRenderKey = key;

  const fill = (id, list) =>
    document.getElementById(id).replaceChildren(...list.sort(comparePickup).map(buildCard));

  const todayOrders = liveOrders.filter((o) => !isLaterDay(o));
  ["pending", "preparing", "ready"].forEach((status) => {
    fill(`col-${status}`, todayOrders.filter((o) => o.status === status));
  });

  // Only take up screen space when there's actually something to
  // check — see the [hidden]-vs-CSS-display note in CLAUDE.md before
  // giving either <details> section an unconditional `display` anywhere.
  const laterOrders = liveOrders.filter(isLaterDay);
  fill("col-later", laterOrders);
  document.getElementById("later-orders-count").textContent = laterOrders.length;
  document.getElementById("later-orders-section").hidden = laterOrders.length === 0;

  fill("col-test", testOrders);
  document.getElementById("test-orders-section").hidden = testOrders.length === 0;
}

// ============================================================
// NEW-ORDER ALERT — chime + 新訂單 banner
//
// An order is NEW if its id isn't in the saved `seen` list. Seen ids are
// saved the moment an order is noticed, so a reload never announces it
// twice, and an order that arrived while the page was closed or reloading
// is still announced. A device with no saved list yet (first load) treats
// everything already open as seen.
//
// `unackedOrders` ({ id: "today" | "later" }) are announced but not yet
// dealt with: "today" rings every 15s until 知道了 / 開始製作 (or the order
// leaves 待處理 on any device); "later" (預約訂單) chimes once and only
// stays on the banner. It is saved too, so a reload carries on with the
// same 15s rhythm instead of silently dropping an unanswered alert. The
// today/later choice is fixed at arrival — nothing starts ringing at midnight.
//
// If the browser blocks sound, chimeOwed stays true and the chime plays as
// soon as audio is unlocked.
// ============================================================
const CHIME_REPEAT_MS = 15 * 1000;
const MAX_SEEN_IDS = 500;

const savedAlert = loadSetting(ALERT_SETTING_KEY);
let alertsOn = !(savedAlert && savedAlert.on === false);

const savedSeen = loadSetting(SEEN_ORDERS_KEY);
let seenOrders = savedSeen && Array.isArray(savedSeen.seen) ? new Set(savedSeen.seen) : null; // null = first load
let unackedOrders = (seenOrders && savedSeen.unacked) || {};
let chimeOwed = Boolean(seenOrders && savedSeen.chimeOwed);
let lastChimeAt = (seenOrders && Number(savedSeen.lastChimeAt)) || 0;

function saveAlertState() {
  saveSetting(SEEN_ORDERS_KEY, { seen: [...(seenOrders || [])], unacked: unackedOrders, chimeOwed, lastChimeAt });
}

function trackNewOrders(liveOrders) {
  const before = JSON.stringify(unackedOrders);
  const firstLoad = seenOrders === null;
  if (firstLoad) seenOrders = new Set();

  const fresh = liveOrders.filter((o) => !seenOrders.has(o.id));
  fresh.forEach((o) => seenOrders.add(o.id));

  const announce = firstLoad || !alertsOn ? [] : fresh.filter((o) => o.status === "pending");
  announce.forEach((o) => {
    unackedOrders[o.id] = isLaterDay(o) ? "later" : "today";
  });
  if (announce.length > 0) chimeOwed = true;

  // Started, finished or cancelled — here or on another device.
  const pendingIds = new Set(liveOrders.filter((o) => o.status === "pending").map((o) => o.id));
  Object.keys(unackedOrders).forEach((id) => {
    if (!pendingIds.has(id)) delete unackedOrders[id];
  });
  if (Object.keys(unackedOrders).length === 0) chimeOwed = false;

  if (seenOrders.size > MAX_SEEN_IDS) {
    const openIds = new Set(liveOrders.map((o) => o.id));
    for (const id of seenOrders) {
      if (seenOrders.size <= MAX_SEEN_IDS) break;
      if (!openIds.has(id)) seenOrders.delete(id);
    }
  }

  if (firstLoad || fresh.length > 0 || before !== JSON.stringify(unackedOrders)) saveAlertState();
  renderNewOrderBanner();
  tickAlerts();
}

function acknowledgeOrders(ids) {
  ids.forEach((id) => delete unackedOrders[id]);
  if (Object.keys(unackedOrders).length === 0) chimeOwed = false;
  saveAlertState();
  renderNewOrderBanner();
}

function renderNewOrderBanner() {
  const orders = (latestOrders || []).filter((o) => unackedOrders[o.id]).sort(comparePickup);
  document.getElementById("new-order-banner").hidden = !alertsOn || orders.length === 0;
  // Names three at most, so a busy morning can't fill a phone screen.
  const names = orders
    .slice(0, 3)
    .map((o) => `#${o.short_id}${o.pickup_slot ? `（${formatDayTime(o.pickup_slot)} 取餐）` : ""}`)
    .join("、");
  document.getElementById("new-order-list").textContent = orders.length > 3 ? `${names} 等 ${orders.length} 筆` : names;
}

// Runs every second and right after each poll.
function tickAlerts() {
  if (!alertsOn || !latestOrders) return;
  const ringing = Object.values(unackedOrders).includes("today");
  const sinceLast = Date.now() - lastChimeAt;
  const repeatDue = ringing && (sinceLast >= CHIME_REPEAT_MS || sinceLast < 0);
  if (!(chimeOwed || repeatDue) || !playChime()) return;
  chimeOwed = false;
  lastChimeAt = Date.now();
  saveAlertState();
}

// ---- Sound (Web Audio, no file to load). Browsers keep it suspended
// until someone taps the page, and iOS can take it away again after a call
// or app switch — so its real state is shown on screen, never assumed. ----
const AudioContextClass = window.AudioContext || window.webkitAudioContext;
let audioContext = null;
let audioUnlockFailed = false;

function audioReady() {
  return Boolean(audioContext) && audioContext.state === "running";
}

// Must be called from a tap to be sure of working. Resolves to audioReady().
async function unlockAudio() {
  try {
    if (!audioContext && AudioContextClass) {
      audioContext = new AudioContextClass();
      audioContext.addEventListener("statechange", () => {
        if (audioReady()) audioUnlockFailed = false;
        renderAudioBanner();
        tickAlerts();
      });
    }
    if (audioContext && !audioReady()) {
      // A blocked resume() can stay pending forever, hence the race.
      await Promise.race([audioContext.resume(), new Promise((resolve) => setTimeout(resolve, 1000))]);
    }
  } catch (err) {
    console.error("[Alert] could not start audio", err);
  }
  renderAudioBanner();
  return audioReady();
}

// Two rising three-note phrases, about 1.3s. Returns false if blocked.
function playChime() {
  if (!audioReady()) return false;
  const start = audioContext.currentTime + 0.02;
  [784, 988, 1319, 784, 988, 1319].forEach((frequency, i) => {
    const at = start + i * 0.16 + (i >= 3 ? 0.2 : 0);
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    osc.type = "triangle";
    osc.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.9, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
    osc.connect(gain).connect(audioContext.destination);
    osc.start(at);
    osc.stop(at + 0.32);
  });
  return true;
}

function renderAudioBanner() {
  document.getElementById("audio-banner").hidden = !alertsOn || audioReady();
  document.getElementById("audio-banner-text").textContent = audioUnlockFailed
    ? "提示音無法播放，新訂單不會發出聲音。請再按一次，或重新整理頁面。"
    : "提示音被瀏覽器擋住，新訂單不會發出聲音。";
}

async function handleStartTaking() {
  requestWakeLock();
  audioUnlockFailed = !(await unlockAudio());
  renderAudioBanner();
  tickAlerts();
}

async function handleTestChime() {
  if (await unlockAudio()) {
    playChime();
  } else {
    audioUnlockFailed = true;
    renderAudioBanner();
    alert("提示音無法播放，請重新整理頁面後再試。");
  }
}

function handleAlertSwitch() {
  alertsOn = !alertsOn;
  saveSetting(ALERT_SETTING_KEY, { on: alertsOn });
  if (!alertsOn) acknowledgeOrders(Object.keys(unackedOrders));
  renderSwitch("alert-switch", alertsOn);
  renderNewOrderBanner();
  renderAudioBanner();
}

// ============================================================
// PHONE: keep the screen on, notice a dead connection
// ============================================================
const CONNECTION_LOST_MS = 30 * 1000;
let lastPollOkAt = Date.now();
let wakeLock = null;
let wakeLockPending = false;

function renderConnectionBanner() {
  document.getElementById("connection-banner").hidden = !(pollTimer && Date.now() - lastPollOkAt > CONNECTION_LOST_MS);
}

// The browser drops the lock whenever the page is hidden, so this is
// called again on visibilitychange. If it's refused or unsupported, a hint
// tells staff to turn off auto-lock instead.
async function requestWakeLock() {
  if (wakeLock || wakeLockPending || document.visibilityState !== "visible") return;
  if (document.getElementById("staff-dashboard").hidden) return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
    if (document.getElementById("staff-dashboard").hidden) releaseWakeLock(); // signed out meanwhile
  } catch (err) {
    console.warn("[WakeLock] not available", err);
  } finally {
    wakeLockPending = false;
    document.getElementById("wake-lock-hint").hidden = Boolean(wakeLock) || document.visibilityState !== "visible";
  }
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

document.getElementById("print-switch").addEventListener("click", handlePrintSwitch);
document.getElementById("alert-switch").addEventListener("click", handleAlertSwitch);
document.getElementById("test-chime-btn").addEventListener("click", handleTestChime);
document.getElementById("audio-start-btn").addEventListener("click", handleStartTaking);
document.getElementById("new-order-ack-btn").addEventListener("click", () => acknowledgeOrders(Object.keys(unackedOrders)));
document.addEventListener("click", () => {
  if (alertsOn && !audioReady()) unlockAudio(); // any tap will do, e.g. after iOS interrupted the audio
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !pollTimer) return;
  refresh();
  requestWakeLock();
  if (alertsOn) unlockAudio();
});
window.addEventListener("online", () => {
  if (pollTimer) refresh();
});
setInterval(() => {
  renderConnectionBanner();
  if (pollTimer) tickAlerts();
}, 1000);

renderSwitch("alert-switch", alertsOn);
renderPrintSetting();
renderAudioBanner();
if (alertsOn) unlockAudio(); // succeeds without a tap only where the browser allows it; otherwise the banner stays

document.getElementById("test-label-btn").addEventListener("click", handleTestLabel);
document.getElementById("autoprint-resume-btn").addEventListener("click", resumeAutoPrint);
document.getElementById("receipt-preview-close").addEventListener("click", closePreview);
document.getElementById("receipt-preview-backdrop").addEventListener("click", closePreview);

document.getElementById("connect-printer-btn").addEventListener("click", async () => {
  if (!printingOn) return;
  try {
    await loadPrintScripts();
    await ThermalPrinter.connectPrinter();
    document.getElementById("connect-printer-btn").textContent = "✓ 印表機已連接";
  } catch (err) {
    console.error(err);
    alert("找不到印表機，請確認已用 USB 連接");
  }
});

// ============================================================
// 會員儲值 (Stored Value) — staff-only search → confirm → top-up flow.
// Search reads `members` directly via the signed-in staffClient
// (authenticated SELECT policy, see 05_staff_policies.sql). Balance lookups and
// the actual top-up both go through PIN-gated Edge Functions
// (get-stored-value-balance-staff / topup-stored-value) — staff have
// no LINE identity of their own to verify, unlike the customer-facing
// balance/spend functions, which verify a LIFF ID token instead.
// ============================================================

const EDGE_FUNCTIONS_BASE = `${SUPABASE_URL}/functions/v1`;

let currentSvMember = null; // the member row selected in the search results, or null
let svSearchDebounce = null;

// Uniformly returns { ok, code?, error?, ... } whether the Edge
// Function itself responded (any status — its JSON body is always
// this shape, see supabase/functions/*/index.ts) or the request never
// completed at all (offline, DNS, malformed response body). Callers
// branch on `.code` the same way regardless of which case it was —
// only the "network" code is synthesized here rather than coming from
// the function itself.
async function callStoredValueFunction(name, payload, token = SUPABASE_ANON_KEY) {
  try {
    const res = await fetch(`${EDGE_FUNCTIONS_BASE}/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    try {
      return await res.json();
    } catch {
      return { ok: false, code: "network", error: "伺服器回應格式錯誤" };
    }
  } catch (err) {
    console.error(`[StoredValue] ${name} request failed`, err);
    return { ok: false, code: "network", error: "網路連線失敗" };
  }
}

function showSvError(kind, message) {
  const el = document.getElementById("sv-error");
  el.className = `sv-error ${kind}`; // "pin" or "generic" — see staff-style.css for how these read differently
  el.textContent = message;
  el.hidden = false;
}

function hideSvError() {
  document.getElementById("sv-error").hidden = true;
}

// Switches the panel between its three sub-views and keeps the header
// (title text, back button) in sync — the only place either changes,
// so a view and its header can't drift apart.
function showSvView(view) {
  document.getElementById("sv-search-view").hidden = view !== "search";
  document.getElementById("sv-confirm-view").hidden = view !== "confirm";
  document.getElementById("sv-success-view").hidden = view !== "success";

  const back = document.getElementById("sv-back");
  const close = document.getElementById("sv-close");
  const title = document.getElementById("sv-panel-title");

  if (view === "search") {
    title.textContent = "會員儲值";
    back.classList.add("sv-back-inactive");
    close.hidden = false;
  } else if (view === "confirm") {
    title.textContent = "確認儲值對象";
    back.classList.remove("sv-back-inactive");
    close.hidden = false;
  } else {
    title.textContent = "儲值成功";
    back.classList.add("sv-back-inactive");
    close.hidden = true; // success only closes via 完成 — one path back to a reset state, not two
  }
}

function resetStoredValueState() {
  currentSvMember = null;
  document.getElementById("sv-search-input").value = "";
  document.getElementById("sv-results").innerHTML = "";
  document.getElementById("sv-pin-input").value = "";
  document.getElementById("sv-amount-input").value = "";
  document.getElementById("sv-balance-row").textContent = "輸入PIN碼即可查詢餘額";
  hideSvError();
  showSvView("search");
}

function openStoredValuePanel() {
  resetStoredValueState(); // always open on a clean slate, never whatever a previous use left behind
  document.getElementById("sv-backdrop").hidden = false;
  document.getElementById("sv-panel").hidden = false;
  document.getElementById("sv-search-input").focus();
}

// The one path back to closed, from ✕, the backdrop, or 完成 alike —
// always resets state, so nothing about a finished or abandoned
// attempt (search text, selected member, amount, PIN) lingers into
// the next time staff opens this panel.
function closeStoredValuePanel() {
  document.getElementById("sv-backdrop").hidden = true;
  document.getElementById("sv-panel").hidden = true;
  resetStoredValueState();
  maybeReloadForUpdate(); // a deploy waiting for the top-up panel to close can apply now
}

function formatLastSeen(isoString) {
  if (!isoString) return "尚無使用紀錄";
  const d = new Date(isoString);
  return `最近使用：${d.toLocaleString("zh-TW", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}

function renderSvResults(members) {
  const resultsEl = document.getElementById("sv-results");
  resultsEl.innerHTML = "";

  if (!members || members.length === 0) {
    const note = document.createElement("div");
    note.className = "sv-empty-note";
    note.textContent = "找不到符合的會員";
    resultsEl.appendChild(note);
    return;
  }

  members.forEach((member) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "sv-result-row";

    if (member.picture_url) {
      const img = document.createElement("img");
      img.className = "sv-result-photo";
      img.src = member.picture_url;
      img.alt = "";
      row.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "sv-avatar-placeholder";
      row.appendChild(placeholder);
    }

    const info = document.createElement("div");
    info.className = "sv-result-info";

    const name = document.createElement("div");
    name.className = "sv-result-name";
    name.textContent = member.display_name || "（未命名會員）";
    info.appendChild(name);

    const lastSeen = document.createElement("div");
    lastSeen.className = "sv-result-last-seen";
    lastSeen.textContent = formatLastSeen(member.last_seen_at);
    info.appendChild(lastSeen);

    row.appendChild(info);
    row.addEventListener("click", () => selectMember(member));
    resultsEl.appendChild(row);
  });
}

async function searchMembers(query) {
  if (!(await ensureStaffSession())) return;
  const { data, error } = await staffClient
    .from("members")
    .select("user_id,display_name,picture_url,last_seen_at")
    .ilike("display_name", `%${query}%`)
    .order("last_seen_at", { ascending: false })
    .limit(20);

  if (error) {
    console.error("[StoredValue] member search failed", error);
    const resultsEl = document.getElementById("sv-results");
    resultsEl.innerHTML = "";
    const note = document.createElement("div");
    note.className = "sv-empty-note";
    note.textContent = "搜尋失敗，請稍後再試";
    resultsEl.appendChild(note);
    return;
  }

  renderSvResults(data);
}

// Photo + name shown prominently is the safety net against crediting
// the wrong person when multiple search results come back — see the
// panel's aria-label / the comment above the markup in staff/index.html.
function selectMember(member) {
  currentSvMember = member;
  document.getElementById("sv-pin-input").value = "";
  document.getElementById("sv-amount-input").value = "";
  document.getElementById("sv-balance-row").textContent = "輸入PIN碼即可查詢餘額";
  hideSvError();

  const photo = document.getElementById("sv-member-photo");
  const placeholder = document.getElementById("sv-member-photo-placeholder");
  if (member.picture_url) {
    photo.src = member.picture_url;
    photo.hidden = false;
    placeholder.hidden = true;
  } else {
    photo.hidden = true;
    placeholder.hidden = false;
  }
  document.getElementById("sv-member-name").textContent = member.display_name || "（未命名會員）";

  showSvView("confirm");
  document.getElementById("sv-pin-input").focus();
}

// Fired on PIN blur/Enter rather than every keystroke — this is a
// balance *lookup*, no reason to hit the function on every character
// typed. Reuses whatever PIN ends up in the field for the eventual
// 確認儲值 submit too, so staff only ever type it once.
async function fetchStaffBalance() {
  if (!currentSvMember) return;
  const pin = document.getElementById("sv-pin-input").value.trim();
  const balanceRow = document.getElementById("sv-balance-row");
  if (!pin) {
    balanceRow.textContent = "輸入PIN碼即可查詢餘額";
    return;
  }

  balanceRow.textContent = "查詢中…";
  const result = await callStoredValueFunction("get-stored-value-balance-staff", {
    pin,
    user_id: currentSvMember.user_id,
  });

  if (result.ok) {
    balanceRow.textContent = `目前餘額：NT$${result.balance}`;
  } else if (result.code === "invalid_pin") {
    balanceRow.textContent = "PIN碼錯誤，無法查詢餘額";
  } else {
    balanceRow.textContent = "餘額查詢失敗，請稍後再試";
  }
}

// Wrong PIN and a genuine network/unexpected failure are deliberately
// shown as visually distinct states (see .sv-error.pin vs
// .sv-error.generic in staff-style.css) — a PIN typo shouldn't read as
// "something's broken," and a real failure shouldn't read as "you
// mistyped it," so staff know which one to actually act on.
async function submitTopup() {
  if (!currentSvMember) return;

  const pin = document.getElementById("sv-pin-input").value.trim();
  const rawAmount = document.getElementById("sv-amount-input").value.trim();
  const amount = Number(rawAmount);

  hideSvError();

  if (!pin) {
    showSvError("generic", "請輸入PIN碼");
    return;
  }
  if (!rawAmount || !Number.isInteger(amount) || amount <= 0) {
    showSvError("generic", "請輸入正確的儲值金額");
    return;
  }

  const submitBtn = document.getElementById("sv-submit");
  submitBtn.disabled = true;
  submitBtn.textContent = "處理中…";

  const result = await callStoredValueFunction("topup-stored-value", {
    pin,
    user_id: currentSvMember.user_id,
    amount,
  });

  submitBtn.disabled = false;
  submitBtn.textContent = "確認儲值";

  if (result.ok) {
    document.getElementById(
      "sv-success-message"
    ).textContent = `${currentSvMember.display_name} 儲值成功，新餘額為 NT$${result.balance}`;
    showSvView("success");
    return;
  }

  if (result.code === "invalid_pin") {
    showSvError("pin", "PIN碼錯誤");
  } else {
    showSvError("generic", "⚠️ 發生錯誤，請稍後再試");
  }
}

// ============================================================
// 集點活動 開/關 — SHOP-WIDE (saved in shop_settings through the
// shop-settings Edge Function), unlike the per-device switches. Changing
// it takes the staff PIN; the panel says what will happen first.
//
// null = not known yet (or never readable). Receipts then leave the stamp
// circles out, same as OFF. A failed re-read keeps the last known state.
// ============================================================
const STAMP_SETTING_REFRESH_MS = 60 * 1000;
let stampsEnabled = null;
let stampTarget = null; // what the open panel will set: true / false

function applyStampSetting(result) {
  if (result.ok && typeof result.stamps_enabled === "boolean") stampsEnabled = result.stamps_enabled;
  const stateEl = document.getElementById("stamp-switch-state");
  stateEl.textContent = stampsEnabled === null ? "無法讀取" : stampsEnabled ? "開" : "關";
  stateEl.classList.toggle("on", stampsEnabled === true);
  return Boolean(result.ok);
}

async function loadStampSetting() {
  const result = await callShopSettings({});
  applyClosedDays(result);
  return applyStampSetting(result);
}

async function openStampPanel() {
  const btn = document.getElementById("stamp-switch");
  btn.disabled = true;
  const fresh = await loadStampSetting(); // another device may have changed it
  btn.disabled = false;
  if (!fresh) {
    alert("無法讀取集點活動設定，請檢查網路後再試。");
    return;
  }
  stampTarget = !stampsEnabled;
  document.getElementById("stamp-panel-title").textContent = stampTarget ? "開啟集點活動？" : "關閉集點活動？";
  document.getElementById("stamp-panel-text").textContent = stampTarget
    ? "全店立即生效，顧客會看到集點進度。\n只計算開啟後的訂單，本週開啟前的消費不算。"
    : "全店立即生效，顧客看不到集點，也不能兌換免費飲品。\n再次開啟時會重新計算，本週已集的點數不會保留。";
  document.getElementById("stamp-submit").textContent = stampTarget ? "確認開啟" : "確認關閉";
  document.getElementById("stamp-pin-input").value = "";
  document.getElementById("stamp-error").hidden = true;
  document.getElementById("stamp-backdrop").hidden = false;
  document.getElementById("stamp-panel").hidden = false;
  document.getElementById("stamp-pin-input").focus();
}

function closeStampPanel() {
  document.getElementById("stamp-pin-input").value = "";
  document.getElementById("stamp-backdrop").hidden = true;
  document.getElementById("stamp-panel").hidden = true;
  maybeReloadForUpdate();
}

async function submitStampSetting() {
  const errorEl = document.getElementById("stamp-error");
  const showError = (kind, message) => {
    errorEl.className = `sv-error ${kind}`;
    errorEl.textContent = message;
    errorEl.hidden = false;
  };
  errorEl.hidden = true;
  const pin = document.getElementById("stamp-pin-input").value.trim();
  if (!pin) return showError("generic", "請輸入PIN碼");

  const btn = document.getElementById("stamp-submit");
  if (btn.disabled) return;
  btn.disabled = true;
  const result = await callShopSettings({ pin, stamps_enabled: stampTarget });
  btn.disabled = false;
  if (result.ok) {
    applyStampSetting(result);
    applyClosedDays(result);
    closeStampPanel();
  } else if (result.code === "invalid_pin") {
    showError("pin", "PIN碼錯誤");
  } else {
    showError("generic", "⚠️ 無法確認是否已變更，請關閉後查看目前狀態再試");
  }
}

// ============================================================
// 休息日 — SHOP-WIDE closed dates (closed_days, through shop-settings).
// Customers can't pick them and place-order refuses them. Existing orders
// stay; the panel says how many there are. Dates are Taipei "YYYY-MM-DD".
// ============================================================
const DAYS_AHEAD_LIMIT = 366; // same as shop-settings' MAX_DAYS_AHEAD
let closedDays = null; // saved dates from today on; null = not known yet
let daysDraft = null; // Set of closed dates while the panel is open
let daysSaved = null; // what daysDraft started from
let daysMonth = null; // { year, month } on screen, month 0–11
let daysOrderCounts = {}; // date → open real orders to collect that day

function dayKey(dayNumber) {
  return new Date(dayNumber * 86400000).toISOString().slice(0, 10);
}

function todayKey(offset = 0) {
  return dayKey(taipeiDayNumber(Date.now()) + offset);
}

// "2027-01-03" → "1/3 (日)"
function formatDayKey(key) {
  const d = new Date(`${key}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${WEEKDAY_LABELS[d.getUTCDay()]})`;
}

// Takes in the closed days, closed pickup times and order limit from any
// shop-settings answer. A failed read keeps what was last known.
function applyClosedDays(result) {
  if (result.ok && Array.isArray(result.closed_days)) closedDays = result.closed_days;
  applySlotSettings(result);
  renderOrderingState();
  return Boolean(result.ok && Array.isArray(result.closed_days));
}

// The 接單設定 button on the main page.
function renderOrderingState() {
  const stateEl = document.getElementById("days-switch-state");
  const today = Boolean(closedDays && closedDays.includes(todayKey()));
  const tomorrow = Boolean(closedDays && closedDays.includes(todayKey(1)));
  const closedToday = today ? 0 : slotsForDay(0).filter((ms) => ms > Date.now() && isSlotClosed(ms)).length;
  const parts = [];
  if (today && tomorrow) parts.push("今明休息");
  else if (today) parts.push("今天休息");
  if (closedToday) parts.push(`今天關閉 ${closedToday} 個時段`);
  if (tomorrow && !today) parts.push("明天休息");
  stateEl.textContent = closedDays === null ? "無法讀取" : parts.join("，") || "正常接單";
  stateEl.classList.toggle("on", parts.length > 0);
}

async function openDaysPanel() {
  const btn = document.getElementById("days-switch");
  btn.disabled = true;
  const [result, orders] = await Promise.all([
    callShopSettings({}),
    fetchOrders(),
    loadSlotCounts(),
    PICKUP_RULES ? null : loadShopInfo(), // menu.json didn't load at page load
  ]);
  btn.disabled = false;
  applyStampSetting(result);
  if (!applyClosedDays(result)) {
    alert("無法讀取接單設定，請檢查網路後再試。");
    return;
  }
  daysOrderCounts = {};
  for (const order of orders || []) {
    if (order.is_test || !order.pickup_slot) continue;
    const key = dayKey(taipeiDayNumber(order.pickup_slot));
    daysOrderCounts[key] = (daysOrderCounts[key] || 0) + 1;
  }
  daysSaved = new Set(closedDays);
  daysDraft = new Set(closedDays);
  const now = toTaipei(Date.now());
  daysMonth = { year: now.getUTCFullYear(), month: now.getUTCMonth() };
  document.getElementById("days-pin").value = "";
  document.getElementById("days-error").hidden = true;
  slotsDay = slotsForDay(0).some((ms) => ms > Date.now()) ? 0 : 1; // tomorrow once today's times are over
  document.getElementById("slots-error").hidden = true;
  resetSlotCapDraft();
  renderSlots();
  renderDaysPanel();
  document.getElementById("days-backdrop").hidden = false;
  document.getElementById("days-panel").hidden = false;
}

// Unsaved changes. Dates that have passed since the panel opened are left out.
function daysChanges() {
  const today = todayKey();
  return {
    close: [...daysDraft].filter((d) => d >= today && !daysSaved.has(d)).sort(),
    open: [...daysSaved].filter((d) => d >= today && !daysDraft.has(d)).sort(),
  };
}

function toggleDay(key) {
  if (daysSaving) return;
  if (daysDraft.has(key)) daysDraft.delete(key);
  else daysDraft.add(key);
  document.getElementById("days-error").hidden = true;
  renderDaysPanel();
}

function renderDaysPanel() {
  const today = todayKey();
  const last = todayKey(DAYS_AHEAD_LIMIT);

  for (const [id, key, name] of [["days-today", today, "今天"], ["days-tomorrow", todayKey(1), "明天"]]) {
    document.getElementById(id).textContent = daysDraft.has(key) ? `${name}恢復接單` : `${name}不接單`;
  }

  const { year, month } = daysMonth;
  const monthKey = (y, m) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  document.getElementById("days-month-title").textContent = `${year}年${month + 1}月`;
  document.getElementById("days-prev").disabled = monthKey(year, month) <= today.slice(0, 7);
  document.getElementById("days-next").disabled = monthKey(year, month) >= last.slice(0, 7);

  const grid = document.getElementById("days-grid");
  const focused = document.activeElement && document.activeElement.dataset.day; // the buttons are rebuilt below
  grid.innerHTML = "";
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(Date.UTC(year, month, day));
    const key = date.toISOString().slice(0, 10);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `day-btn${key === today ? " today" : ""}`;
    btn.dataset.day = key;
    btn.textContent = day;
    if (day === 1) btn.style.gridColumnStart = date.getUTCDay() + 1;
    btn.disabled = key < today || key > last;
    btn.setAttribute("aria-label", formatDayKey(key));
    btn.setAttribute("aria-pressed", String(daysDraft.has(key)));
    btn.addEventListener("click", () => toggleDay(key));
    grid.appendChild(btn);
    if (key === focused) btn.focus({ preventScroll: true });
  }

  const { close, open } = daysChanges();
  const lines = [];
  if (close.length) lines.push(`新增休息：${close.map(formatDayKey).join("、")}`);
  if (open.length) lines.push(`恢復接單：${open.map(formatDayKey).join("、")}`);
  for (const key of [...daysDraft].sort()) {
    if (key >= today && daysOrderCounts[key]) {
      lines.push(`⚠️ ${formatDayKey(key)} 已有 ${daysOrderCounts[key]} 筆訂單，不會自動取消，請自行處理。`);
    }
  }
  if (!lines.length) {
    const upcoming = [...daysSaved].filter((d) => d >= today).sort();
    lines.push(upcoming.length ? `已設定休息：${upcoming.map(formatDayKey).join("、")}` : "目前沒有設定休息日。");
  }
  document.getElementById("days-summary").textContent = lines.join("\n");
  document.getElementById("days-submit").disabled = !close.length && !open.length;
}

function hideDaysPanel() {
  document.getElementById("days-pin").value = "";
  resetSlotCapDraft();
  document.getElementById("days-backdrop").hidden = true;
  document.getElementById("days-panel").hidden = true;
  maybeReloadForUpdate();
}

function dismissDaysPanel() {
  const { close, open } = daysChanges();
  if ((close.length || open.length || slotCapDraft !== null) && !confirm("變更尚未儲存，確定要離開嗎？")) return;
  hideDaysPanel();
}

let daysSaving = false;
async function submitDays() {
  const errorEl = document.getElementById("days-error");
  const showError = (kind, message) => {
    errorEl.className = `sv-error ${kind}`;
    errorEl.textContent = message;
    errorEl.hidden = false;
  };
  if (daysSaving) return;
  errorEl.hidden = true;
  const { close, open } = daysChanges();
  if (!close.length && !open.length) return;
  const pin = document.getElementById("days-pin").value.trim();
  if (!pin) return showError("generic", "請輸入PIN碼");

  daysSaving = true;
  const btn = document.getElementById("days-submit");
  btn.disabled = true;
  const result = await callShopSettings({ pin, close_days: close, open_days: open });
  daysSaving = false;
  btn.disabled = false;
  if (result.ok) {
    applyClosedDays(result);
    hideDaysPanel();
  } else if (result.code === "invalid_pin") {
    showError("pin", "PIN碼錯誤");
  } else {
    showError("generic", "⚠️ 無法確認是否已儲存，請再按一次儲存"); // repeating it is safe
  }
}

function moveDaysMonth(step) {
  const d = new Date(Date.UTC(daysMonth.year, daysMonth.month + step, 1));
  daysMonth = { year: d.getUTCFullYear(), month: d.getUTCMonth() };
  renderDaysPanel();
}

// ============================================================
// 取餐時段 — SHOP-WIDE. One tap closes a pickup time or reopens it, saved
// at once with the staff sign-in (no PIN: it's for a rush). And the order
// limit per pickup time, for every day, which does take the PIN.
//
// Times are epoch ms here. A tap shows at once from slotSaving; a read that
// started before a tap or a save must not undo it, so every shop-settings
// call remembers slotEpoch and its slots and limit are ignored if that has
// moved on.
// ============================================================
const SLOT_CAP_MAX = 30; // same as shop-settings' MAX_SLOT_CAP
let closedSlots = null; // Set of closed times; null = not known yet
let slotCap; // saved limit; null = menu.json's perSlot; undefined = not known yet
let slotCounts = null; // time → places used; null = not known yet
let slotEpoch = 0;
const slotSaving = new Map(); // time → true (closing) / false (reopening)
let slotsDay = 0; // 0 = 今天, 1 = 明天
let slotCapDraft = null; // unsaved limit
let slotCapSaving = false;

async function callShopSettings(payload, token) {
  const epoch = slotEpoch;
  const result = await callStoredValueFunction("shop-settings", payload, token);
  return { ...result, slotsStale: epoch !== slotEpoch };
}

function applySlotSettings(result) {
  if (!result.ok || result.slotsStale) return;
  if (Array.isArray(result.closed_slots)) closedSlots = new Set(result.closed_slots.map((iso) => Date.parse(iso)));
  if (result.slot_cap !== undefined) slotCap = result.slot_cap;
  if (!document.getElementById("days-panel").hidden) renderSlots();
}

function isSlotClosed(ms) {
  return slotSaving.has(ms) ? slotSaving.get(ms) : Boolean(closedSlots && closedSlots.has(ms));
}

function currentSlotCap() {
  return slotCap ?? (PICKUP_RULES ? PICKUP_RULES.perSlot : null);
}

// Every pickup time of today (0) or tomorrow (1), on menu.json's grid.
function slotsForDay(offset) {
  if (!PICKUP_RULES) return [];
  const minutes = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
  };
  const midnight = (taipeiDayNumber(Date.now()) + offset) * 86400000 - TAIPEI_OFFSET_MS;
  const slots = [];
  for (let m = minutes(PICKUP_RULES.open); m < minutes(PICKUP_RULES.close); m += PICKUP_RULES.slotMinutes) {
    slots.push(midnight + m * 60000);
  }
  return slots;
}

// Places used per pickup time, test orders included. pickup_slots is the
// public count the customer page shows 已滿 from, read the same way. A
// failed read keeps the last numbers.
async function loadSlotCounts() {
  const from = (taipeiDayNumber(Date.now()) * 86400000) - TAIPEI_OFFSET_MS;
  const iso = (ms) => encodeURIComponent(new Date(ms).toISOString());
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/pickup_slots?select=slot,taken&slot=gte.${iso(from)}&slot=lt.${iso(from + 2 * 86400000)}`,
      { headers: { apikey: SUPABASE_ANON_KEY }, cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    slotCounts = new Map((await res.json()).map((row) => [Date.parse(row.slot), row.taken]));
  } catch (err) {
    console.error("[Slots] could not read the order counts", err);
  }
  if (!document.getElementById("days-panel").hidden) renderSlots();
}

// Updates the buttons in place and only builds them when the list of times
// changes, so a refresh can't swallow a tap.
function renderSlots() {
  const now = Date.now();
  const slots = closedSlots ? slotsForDay(slotsDay) : [];
  const cap = currentSlotCap();
  document.getElementById("slots-today").setAttribute("aria-pressed", String(slotsDay === 0));
  document.getElementById("slots-tomorrow").setAttribute("aria-pressed", String(slotsDay === 1));

  const grid = document.getElementById("slots-grid");
  if (grid.dataset.slots !== slots.join()) {
    grid.dataset.slots = slots.join();
    grid.replaceChildren(
      ...slots.map((ms) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "slot-btn";
        btn.dataset.slot = ms;
        btn.innerHTML = '<span class="slot-time"></span><span class="slot-count"></span>';
        btn.querySelector(".slot-time").textContent = formatTime(ms);
        btn.addEventListener("click", () => toggleSlot(ms));
        return btn;
      })
    );
  }

  let ordersInClosed = 0;
  for (const btn of grid.children) {
    const ms = Number(btn.dataset.slot);
    const past = ms <= now;
    const saving = slotSaving.has(ms);
    const closed = isSlotClosed(ms) && !past;
    const count = slotCounts ? slotCounts.get(ms) || 0 : null;
    if (closed) ordersInClosed += count || 0;
    btn.disabled = past;
    btn.setAttribute("aria-pressed", String(closed));
    btn.setAttribute("aria-busy", String(saving));
    btn.querySelector(".slot-count").textContent = saving
      ? "儲存中…"
      : closed
        ? `已關閉${count ? `・${count} 筆` : ""}`
        : `${count ?? "–"}/${cap ?? "–"}${!past && count !== null && cap !== null && count >= cap ? " 已滿" : ""}`;
  }

  const lines = [];
  if (!closedSlots) lines.push("⚠️ 目前無法讀取取餐時段，請關閉後再試。");
  else if (!slots.length) lines.push("⚠️ 菜單載入失敗，無法顯示取餐時段。");
  if (closedDays && closedDays.includes(todayKey(slotsDay))) {
    lines.push(`${slotsDay ? "明天" : "今天"}是休息日，所有時段都不接單。`);
  }
  if (ordersInClosed) lines.push(`⚠️ 已關閉的時段有 ${ordersInClosed} 筆訂單，不會自動取消。`);
  const summary = document.getElementById("slots-summary");
  summary.textContent = lines.join("\n");
  summary.hidden = !lines.length;
  renderSlotCap();
}

async function toggleSlot(ms) {
  if (slotSaving.has(ms) || ms <= Date.now()) return;
  const close = !isSlotClosed(ms);
  const errorEl = document.getElementById("slots-error");
  errorEl.hidden = true;
  slotSaving.set(ms, close);
  slotEpoch++;
  renderSlots();

  let result = { ok: false, code: "network" };
  let saved = false;
  try {
    if (await ensureStaffSession()) {
      const { data } = await staffClient.auth.getSession();
      const change = { [close ? "close_slots" : "open_slots"]: [new Date(ms).toISOString()] };
      result = await withTimeout(callShopSettings(change, data.session.access_token));
    }
    saved = result.ok;
    // No clear answer: it may have been saved all the same, so look.
    if (!saved && (result.code === "network" || result.code === "db_error")) {
      const now = await withTimeout(callShopSettings({}));
      saved = Boolean(now.ok && now.closed_slots && now.closed_slots.some((iso) => Date.parse(iso) === ms) === close);
    }
  } catch (err) {
    console.error("[Slots] could not save", err);
  }

  slotSaving.delete(ms);
  slotEpoch++;
  if (saved && closedSlots) {
    if (close) closedSlots.add(ms);
    else closedSlots.delete(ms);
  }
  if (!saved) {
    errorEl.textContent =
      result.code === "not_staff"
        ? "⚠️ 登入已失效，請登出後重新登入"
        : `⚠️ ${formatTime(ms)} 未能${close ? "關閉" : "恢復接單"}，請檢查網路後再點一次`;
    errorEl.hidden = false;
    errorEl.scrollIntoView({ block: "nearest" });
  }
  renderSlots();
  renderOrderingState();
}

function withTimeout(promise) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, code: "network" }), FETCH_TIMEOUT_MS)),
  ]);
}

function showSlotsDay(offset) {
  slotsDay = offset;
  document.getElementById("slots-error").hidden = true;
  renderSlots();
}

function resetSlotCapDraft() {
  slotCapDraft = null;
  document.getElementById("slot-cap-pin").value = "";
  document.getElementById("slot-cap-message").hidden = true;
}

function renderSlotCap() {
  const cap = slotCapDraft ?? currentSlotCap();
  document.getElementById("slot-cap-value").textContent = cap ?? "–";
  document.getElementById("slot-cap-minus").disabled = slotCapSaving || cap === null || cap <= 1;
  document.getElementById("slot-cap-plus").disabled = slotCapSaving || cap === null || cap >= SLOT_CAP_MAX;
  document.getElementById("slot-cap-submit").disabled = slotCapSaving;
  document.getElementById("slot-cap-save").hidden = slotCapDraft === null;
}

function showSlotCapMessage(kind, message) {
  const el = document.getElementById("slot-cap-message");
  el.className = `sv-error ${kind}`;
  el.textContent = message;
  el.hidden = false;
}

function stepSlotCap(step) {
  const next = (slotCapDraft ?? currentSlotCap()) + step;
  slotCapDraft = next === currentSlotCap() ? null : next;
  document.getElementById("slot-cap-message").hidden = true;
  renderSlotCap();
}

async function submitSlotCap() {
  if (slotCapSaving || slotCapDraft === null) return;
  const pin = document.getElementById("slot-cap-pin").value.trim();
  if (!pin) return showSlotCapMessage("generic", "請輸入PIN碼");

  document.getElementById("slot-cap-message").hidden = true;
  slotCapSaving = true;
  document.getElementById("slot-cap-submit").textContent = "儲存中…";
  slotEpoch++;
  renderSlotCap();
  const result = await withTimeout(callShopSettings({ pin, slot_cap: slotCapDraft }));
  slotCapSaving = false;
  document.getElementById("slot-cap-submit").textContent = "儲存上限";
  slotEpoch++;
  if (result.ok) {
    slotCap = result.slot_cap;
    resetSlotCapDraft();
    showSlotCapMessage("saved", `已儲存：每個時段最多 ${slotCap} 筆`);
  } else if (result.code === "invalid_pin") {
    showSlotCapMessage("pin", "PIN碼錯誤");
  } else {
    showSlotCapMessage("generic", "⚠️ 無法確認是否已儲存，請再按一次儲存"); // repeating it is safe
  }
  renderSlots();
}

document.getElementById("slots-today").addEventListener("click", () => showSlotsDay(0));
document.getElementById("slots-tomorrow").addEventListener("click", () => showSlotsDay(1));
document.getElementById("slot-cap-minus").addEventListener("click", () => stepSlotCap(-1));
document.getElementById("slot-cap-plus").addEventListener("click", () => stepSlotCap(1));
document.getElementById("slot-cap-submit").addEventListener("click", submitSlotCap);
document.getElementById("slot-cap-pin").addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitSlotCap();
});

document.getElementById("days-switch").addEventListener("click", openDaysPanel);
document.getElementById("days-close").addEventListener("click", dismissDaysPanel);
document.getElementById("days-backdrop").addEventListener("click", dismissDaysPanel);
document.getElementById("days-today").addEventListener("click", () => toggleDay(todayKey()));
document.getElementById("days-tomorrow").addEventListener("click", () => toggleDay(todayKey(1)));
document.getElementById("days-prev").addEventListener("click", () => moveDaysMonth(-1));
document.getElementById("days-next").addEventListener("click", () => moveDaysMonth(1));
document.getElementById("days-submit").addEventListener("click", submitDays);
document.getElementById("days-pin").addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitDays();
});

document.getElementById("close-order-dismiss").addEventListener("click", dismissClosePanel);
document.getElementById("close-order-backdrop").addEventListener("click", dismissClosePanel);
document.getElementById("close-order-submit").addEventListener("click", submitCloseOrder);
document.getElementById("close-order-pin").addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitCloseOrder();
});

document.getElementById("stamp-switch").addEventListener("click", openStampPanel);
document.getElementById("stamp-close").addEventListener("click", closeStampPanel);
document.getElementById("stamp-backdrop").addEventListener("click", closeStampPanel);
document.getElementById("stamp-submit").addEventListener("click", submitStampSetting);
document.getElementById("stamp-pin-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitStampSetting();
});
setInterval(() => {
  if (pollTimer) loadStampSetting();
}, STAMP_SETTING_REFRESH_MS);

document.getElementById("stored-value-btn").addEventListener("click", openStoredValuePanel);
document.getElementById("sv-close").addEventListener("click", closeStoredValuePanel);
document.getElementById("sv-backdrop").addEventListener("click", closeStoredValuePanel);
document.getElementById("sv-back").addEventListener("click", () => showSvView("search"));
document.getElementById("sv-done").addEventListener("click", closeStoredValuePanel);
document.getElementById("sv-submit").addEventListener("click", submitTopup);

document.getElementById("sv-pin-input").addEventListener("blur", fetchStaffBalance);
document.getElementById("sv-pin-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    fetchStaffBalance();
  }
});

document.getElementById("sv-search-input").addEventListener("input", (e) => {
  clearTimeout(svSearchDebounce);
  const query = e.target.value.trim();
  if (!query) {
    document.getElementById("sv-results").innerHTML = "";
    return;
  }
  svSearchDebounce = setTimeout(() => searchMembers(query), 300);
});

document.getElementById("staff-login-form").addEventListener("submit", handleStaffLogin);
document.getElementById("staff-signout-btn").addEventListener("click", handleStaffSignOut);

// A session that disappears in the background (refresh token revoked,
// signed out in another tab of this browser) goes straight back to the
// sign-in screen instead of waiting for the next poll to notice.
staffClient.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_OUT" && !document.getElementById("staff-dashboard").hidden) {
    showLogin("登入已失效，請重新登入。");
  }
});

// Shop info first, so the first auto-print sweep already has the shop
// name for the receipt header (loadShopInfo() never rejects). Then: a
// stored, still-valid session → dashboard + polling; none → sign-in.
// Polling only ever starts once signed in.
loadShopInfo().then(async () => {
  // Known before the first auto-print if possible, but never hold up the queue for it.
  await Promise.race([loadStampSetting(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (printingOn) await loadPrintScripts().catch((err) => console.error("[Print]", err)); // retried by the next print
  const { data, error } = await staffClient.auth.getSession();
  if (data.session || isOfflineAuthError(error)) {
    showDashboard();
    startPolling();
  } else {
    showLogin();
  }
  // Deploy self-update: baseline now, then every 5 min and on becoming
  // visible. While polling, a pending update is applied at the end of
  // the next poll tick (see refresh()); on the sign-in screen, right away.
  checkForAppUpdate();
  setInterval(checkForAppUpdate, APP_UPDATE_CHECK_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForAppUpdate();
  });
});
