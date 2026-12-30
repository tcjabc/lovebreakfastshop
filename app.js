// ============================================================
// APP LOGIC
// Replace LIFF_ID below with the ID you get from the LINE
// Developers Console (see README.md for the steps).
// ============================================================

const LIFF_ID = "2011450491-x1jvqSz3";

// cart is keyed by a "line id", not a plain item id — an item ordered
// twice with two different customizations needs two separate lines
// (different price, different note to the kitchen), while a plain
// item with no options keeps line id === item id, exactly like
// before. See lineId() below.
// { [lineId]: { itemId, qty, selection } }
// selection is null for an item with no options, otherwise
// { thickness: "thin"|"thick"|null,
//   groups: { [groupId]: optionId | [optionIds] },
//   addons: [addonIds] }
// — option/add-on IDS from menu.json, never array indexes, so reordering
// options in menu.json can't silently change what a cart line means.
const cart = {};

// ------------------------------------------------------------
// Menu data — fetched from /menu.json (the single source of truth for
// items, prices, options and pricing/pickup rules; see its own _notes)
// by loadMenu() in init(), before anything renders. Nothing below may
// touch these until loadMenu() has resolved.
// ------------------------------------------------------------
let MENU = [];
let modifierGroups = {};
let SHOP_INFO = null;
let MENU_RULES = null;
let MENU_VERSION = null;

async function loadMenu() {
  const res = await fetch("/menu.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(`menu.json HTTP ${res.status}`);
  const data = await res.json();
  if (!data || !Array.isArray(data.menu) || !data.modifierGroups || !data.shopInfo || !data.rules) {
    throw new Error("menu.json is missing required fields");
  }
  MENU = data.menu;
  modifierGroups = data.modifierGroups;
  SHOP_INFO = data.shopInfo;
  MENU_RULES = data.rules;
  MENU_VERSION = data.version;
  applyPickupRules(data.rules.pickup);
}

function showMenuLoadError() {
  document.getElementById("shop-name").textContent = "";
  document.getElementById("search-input").closest(".search-bar").hidden = true;
  const empty = document.getElementById("empty-state");
  empty.querySelector("p").textContent = "菜單載入失敗";
  empty.querySelector(".empty-sub").textContent = "請檢查網路連線後重新整理頁面";
  empty.hidden = false;
}

// Holds the item + in-progress selection while the options sheet is
// open. Not part of `cart` until "Add to cart" is pressed.
let activeOptionsItem = null;
let currentSelection = null;
let currentOptionsQty = 1;

// Outside LINE, loginWithLine()'s liff.login() is a real page redirect
// (LINE's OAuth page, then back) — a full reload, which would
// otherwise silently wipe the in-memory `cart` above and the note
// field along with it. persistCartForLoginRedirect() (called only from
// that outside-LINE branch — see loginWithLine()) saves both here;
// restoreCartAfterLoginRedirect() (called once from init(), before the
// first render) restores and immediately clears the entry, so it can
// never leak into an unrelated later session on the same device.
// Doesn't run/matter for the inside-LINE synchronous-login path at
// all, since that path never redirects and so never calls the persist
// half of this in the first place.
const LOGIN_REDIRECT_CART_KEY = "loginRedirectCart";
// Bump whenever the stored cart's shape changes. A stored cart with any
// other (or no) version is discarded on restore, never migrated —
// version 2 is the switch from option/add-on array indexes to ids.
const CART_FORMAT_VERSION = 2;

function persistCartForLoginRedirect() {
  try {
    sessionStorage.setItem(
      LOGIN_REDIRECT_CART_KEY,
      JSON.stringify({ v: CART_FORMAT_VERSION, cart, note: document.getElementById("order-note").value })
    );
  } catch (err) {
    console.error("[Login] failed to persist cart before redirect", err);
  }
}

function restoreCartAfterLoginRedirect() {
  let raw;
  try {
    raw = sessionStorage.getItem(LOGIN_REDIRECT_CART_KEY);
  } catch (err) {
    console.error("[Login] failed to read persisted cart", err);
    return;
  }
  if (!raw) return;

  // Clear first, before attempting to parse/apply — a malformed entry
  // shouldn't be able to leave itself stuck here forever.
  try {
    sessionStorage.removeItem(LOGIN_REDIRECT_CART_KEY);
  } catch (err) {
    console.error("[Login] failed to clear persisted cart", err);
  }

  try {
    const saved = JSON.parse(raw);
    if (!saved || saved.v !== CART_FORMAT_VERSION) {
      console.warn("[Login] discarding persisted cart with old/missing format version", saved && saved.v);
      return;
    }
    // Keep only lines that still make sense against the menu.json just
    // loaded (it may have changed between leaving for LINE's login page
    // and coming back) — anything else would price as NaN or throw.
    Object.entries(saved.cart || {}).forEach(([id, line]) => {
      const item = line && findItem(line.itemId);
      if (item && Number.isInteger(line.qty) && line.qty > 0 && isValidSelection(item, line.selection)) {
        cart[id] = line;
      } else {
        console.warn("[Login] dropping persisted cart line no longer valid for this menu", id);
      }
    });
    if (saved.note) document.getElementById("order-note").value = saved.note;
  } catch (err) {
    console.error("[Login] failed to restore persisted cart", err);
  }
}

function findItem(id) {
  for (const cat of MENU) {
    const found = cat.items.find((i) => i.id === id);
    if (found) return found;
  }
  return null;
}

function itemHasOptions(item) {
  return !!(
    (item.modifierGroups && item.modifierGroups.length) ||
    (item.addons && item.addons.length) ||
    item.priceThin != null ||
    item.priceThick != null
  );
}

// ------------------------------------------------------------
// Pricing / description helpers — the single source of truth for
// "what does this line cost" and "what did the customer pick",
// shared by the cart bar, checkout sheet, order message, and the
// order record saved to Supabase.
// ------------------------------------------------------------

function lineBasePrice(item, selection) {
  if (item.priceThin != null || item.priceThick != null) {
    return selection && selection.thickness === "thick" ? item.priceThick : item.priceThin;
  }
  return item.price;
}

// Option/add-on lookups by id. Throw on an unknown id rather than
// silently pricing it as 0 — every selection built by the options sheet
// or restored from sessionStorage (isValidSelection()) only ever holds
// ids that exist in the loaded menu.json.
function groupOption(group, optionId) {
  const option = group.options.find((o) => o.id === optionId);
  if (!option) throw new Error(`unknown option id "${optionId}"`);
  return option;
}

// A single group's picked option — its first option (the default) when
// nothing was picked, same as the options sheet preselects. A required
// group has no default: null until the customer picks.
function singlePick(group, picked) {
  if (group.required && picked == null) return null;
  return groupOption(group, picked != null ? picked : group.options[0].id);
}

// A multi group's picked options, duplicates dropped (first occurrence
// wins, so the order ticked is kept — describeSelection() lists them in
// that order, same as before ids replaced indexes).
function multiPicks(group, picked) {
  return [...new Set(picked || [])].map((id) => groupOption(group, id));
}

// The item's add-ons that are selected, in menu.json order (not tick
// order), each counted once however many times its id appears.
function selectedAddons(item, selection) {
  const ids = new Set(selection.addons || []);
  return (item.addons || []).filter((addon) => ids.has(addon.id));
}

function lineUnitPrice(item, selection) {
  let total = lineBasePrice(item, selection);
  if (!selection) return total;

  (item.modifierGroups || []).forEach((groupId) => {
    const group = modifierGroups[groupId];
    const picked = selection.groups[groupId];
    if (group.type === "multi") {
      multiPicks(group, picked).forEach((option) => (total += option.price));
    } else {
      const option = singlePick(group, picked);
      if (option) total += option.price;
    }
  });

  selectedAddons(item, selection).forEach((addon) => (total += addon.price));

  return total;
}

// The first required group with nothing picked yet, or null.
function missingRequiredGroup(item, selection) {
  const groups = (selection && selection.groups) || {};
  return (item.modifierGroups || []).find((groupId) => modifierGroups[groupId].required && groups[groupId] == null) || null;
}

// Whether a selection (e.g. one restored from sessionStorage) only
// refers to thickness/options/add-ons this item actually offers in the
// current menu.json.
function isValidSelection(item, selection) {
  // place-order refuses any selection on an item without options.
  if (selection == null || !itemHasOptions(item)) return selection == null && !itemHasOptions(item);
  if (typeof selection !== "object") return false;

  const hasThickness = item.priceThick != null;
  if (hasThickness ? !["thin", "thick"].includes(selection.thickness) : selection.thickness != null) return false;

  const itemGroups = item.modifierGroups || [];
  const groups = selection.groups || {};
  if (Object.keys(groups).some((groupId) => !itemGroups.includes(groupId))) return false;
  const groupsOk = itemGroups.every((groupId) => {
    const group = modifierGroups[groupId];
    const picked = groups[groupId];
    const known = (id) => group.options.some((o) => o.id === id);
    if (group.type === "multi") return picked == null || (Array.isArray(picked) && picked.every(known));
    return picked == null || known(picked);
  });
  if (!groupsOk || missingRequiredGroup(item, selection)) return false;

  const addonIds = (item.addons || []).map((a) => a.id);
  return Array.isArray(selection.addons || []) && (selection.addons || []).every((id) => addonIds.includes(id));
}

// Human-readable summary of a selection, e.g. "厚片、+起司、+荷包蛋" —
// used in the cart sheet, the LINE chat message, and the order saved
// to Supabase so staff can see exactly what to make.
function describeSelection(item, selection) {
  if (!selection) return "";
  const parts = [];

  if (item.priceThick != null) {
    parts.push(selection.thickness === "thick" ? "厚片" : "吐司");
  }

  (item.modifierGroups || []).forEach((groupId) => {
    const group = modifierGroups[groupId];
    const picked = selection.groups[groupId];
    if (group.type === "multi") {
      multiPicks(group, picked).forEach((option) => parts.push(`+${option.label}`));
    } else {
      const option = singlePick(group, picked);
      // A required choice is always named. Otherwise only call it out when
      // it's not the plain first option — "抓餅" is worth showing, "原味" isn't.
      if (option && (group.required || option !== group.options[0])) parts.push(option.label);
    }
  });

  selectedAddons(item, selection).forEach((addon) => parts.push(`+${addon.label}`));

  return parts.join("、");
}

// Deterministic id for a (item, selection) pair so re-adding the same
// exact customization merges into the same cart line instead of
// creating a duplicate. Multi-group and add-on ids are de-duplicated
// and sorted, so tick order doesn't create separate lines.
function lineId(itemId, selection) {
  if (!selection) return itemId;
  const groups = {};
  Object.keys(selection.groups || {})
    .sort()
    .forEach((groupId) => {
      const v = selection.groups[groupId];
      groups[groupId] = Array.isArray(v) ? [...new Set(v)].sort() : v;
    });
  const addons = [...new Set(selection.addons || [])].sort();
  return `${itemId}::${JSON.stringify({ t: selection.thickness || null, g: groups, a: addons })}`;
}

// ------------------------------------------------------------
// Menu rendering
// ------------------------------------------------------------

// menu.json's optional "tags" on an item: "veg" and "popular".
function hasTag(item, tag) {
  return (item.tags || []).includes(tag);
}

function tagBadgesHtml(item) {
  return (
    (hasTag(item, "veg") ? `<span class="item-badge">蛋奶素</span>` : "") +
    (hasTag(item, "popular") ? `<span class="item-badge popular-badge">熱門</span>` : "")
  );
}

// Wires the +/− (or customize) handlers for one item's stepper —
// shared by every place an item can be rendered (browse list, search
// results, popular row), since the same item can appear in more than
// one of those at once.
function wireStepper(stepper, item, hasOptions) {
  if (hasOptions) {
    stepper.classList.remove("zero"); // no qty/decrement to hide — always just the + button
    stepper.querySelector(".add-btn").addEventListener("click", () => openOptionsSheet(item));
  } else {
    stepper.querySelector(".add-btn").addEventListener("click", () => changeQty(item.id, 1));
    stepper.querySelector(".decrement").addEventListener("click", () => changeQty(item.id, -1));
  }
}

// Stepper markup for one item, seeded from its current cart quantity
// (only meaningful for plain items — customized items always render
// at 0/hidden since they never show an inline qty, see renderMenu
// docs above). Needed because #menu-list gets rebuilt from scratch
// on every search/browse toggle, not just on cart changes, so a
// hardcoded "0" would silently drop out of sync with the real cart.
function stepperHtml(item, hasOptions) {
  const currentQty = hasOptions ? 0 : (cart[item.id] && cart[item.id].qty) || 0;
  return `
    <div class="stepper${currentQty === 0 ? " zero" : ""}" data-item-id="${item.id}">
      ${hasOptions ? "" : `<button class="decrement" aria-label="minus">−</button><span class="qty">${currentQty}</span>`}
      <button class="add-btn" aria-label="${hasOptions ? "customize" : "plus"}">＋</button>
    </div>
  `;
}

// Favourite-star markup for one item — member-only, [hidden] whenever
// currentMember.userId is falsy (mirrors how syncMemberState() decides
// logged-in-or-not elsewhere), filled/outline reflecting currentFavorites
// at render time. Shared by buildItemRow/buildPopularCard the same way
// stepperHtml() is, and wired the same way too (wireFavStar() below,
// called alongside wireStepper()).
function favStarHtml(item) {
  const isFav = currentFavorites.has(item.id);
  return `<button class="fav-star${isFav ? " active" : ""}" data-item-id="${item.id}" aria-label="我的最愛"${favoritesUsable() ? "" : " hidden"}>${isFav ? "★" : "☆"}</button>`;
}

function wireFavStar(container, item) {
  const star = container.querySelector(".fav-star");
  star.addEventListener("click", (e) => {
    e.stopPropagation(); // don't let a tap on the star also trigger whatever the card itself might do
    toggleFavorite(item.id);
  });
}

// Builds one full-width item row — used for both the accordion's
// category content and the flat search-results list, which passes the
// category to show because names repeat.
function buildItemRow(item, category = null) {
  const hasOptions = itemHasOptions(item);
  const priceLabel = item.priceThin != null
    ? `NT$${item.priceThin}${item.priceThick != null ? "起" : ""}`
    : `NT$${item.price}`;

  const row = document.createElement("div");
  row.className = "menu-item";
  row.innerHTML = `
    <div class="item-info">
      ${category ? `<div class="item-category">${category}</div>` : ""}
      <div class="item-name">${item.name}${tagBadgesHtml(item)}</div>
      <div class="item-name-en">${item.nameEn}</div>
      <div class="item-price">${priceLabel}</div>
      ${hasOptions ? `<div class="item-customize-hint">可客製化</div>` : ""}
    </div>
    ${favStarHtml(item)}
    ${stepperHtml(item, hasOptions)}
  `;
  wireStepper(row.querySelector(".stepper"), item, hasOptions);
  wireFavStar(row, item);
  return row;
}

// Builds one compact card for the horizontally-scrolling 熱門商品 row —
// same text/button components as buildItemRow, different container.
// Also reused as-is for #member-picks-row (我的最愛/常買推薦) — see
// renderMemberPicksRow() below. Shows the category because names like
// 生菜肉排 repeat across categories.
function buildPopularCard(item) {
  const hasOptions = itemHasOptions(item);
  const priceLabel = item.priceThin != null
    ? `NT$${item.priceThin}${item.priceThick != null ? "起" : ""}`
    : `NT$${item.price}`;

  const card = document.createElement("div");
  card.className = "popular-card";
  card.innerHTML = `
    <div class="popular-card-header">
      <div class="item-name">
        <div class="item-category">${findItemCategory(item.id)}</div>
        ${item.name}${tagBadgesHtml(item)}
      </div>
      ${favStarHtml(item)}
    </div>
    <div class="item-price">${priceLabel}</div>
    ${stepperHtml(item, hasOptions)}
  `;
  wireStepper(card.querySelector(".stepper"), item, hasOptions);
  wireFavStar(card, item);
  return card;
}

// True once renderPopularRow() has run and found at least one item —
// used to keep the row hidden in browse mode too when nothing in
// menu.json is tagged "popular".
let hasPopularItems = false;

function renderPopularRow() {
  const wrap = document.getElementById("popular-row-wrap");
  const row = document.getElementById("popular-row");
  row.innerHTML = "";

  // Only the first of each category: every popular item would be too many.
  const popularItems = MENU.map((category) => category.items.find((item) => hasTag(item, "popular"))).filter(Boolean);

  hasPopularItems = popularItems.length > 0;
  wrap.hidden = !hasPopularItems;
  popularItems.forEach((item) => row.appendChild(buildPopularCard(item)));
}

// Which category index is currently expanded (null = all collapsed).
let openCategoryIndex = null;

// Vertical accordion — one header row per category (name + item
// count + chevron), single-open-at-a-time, all collapsed by default.
function renderBrowseList() {
  const list = document.getElementById("menu-list");
  list.innerHTML = "";
  openCategoryIndex = null;

  MENU.forEach((category, catIndex) => {
    const section = document.createElement("div");
    section.className = "category-section";

    const header = document.createElement("button");
    header.className = "category-header";
    header.type = "button";
    header.innerHTML = `
      <span>${category.category} (${category.items.length})</span>
      <svg class="category-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    `;

    const content = document.createElement("div");
    content.className = "category-content";
    content.hidden = true;
    category.items.forEach((item) => content.appendChild(buildItemRow(item)));

    header.addEventListener("click", () => {
      const wasOpen = openCategoryIndex === catIndex;
      document.querySelectorAll(".category-header.open").forEach((h) => h.classList.remove("open"));
      document.querySelectorAll(".category-content").forEach((c) => (c.hidden = true));
      if (wasOpen) {
        openCategoryIndex = null;
      } else {
        header.classList.add("open");
        content.hidden = false;
        openCategoryIndex = catIndex;
      }
    });

    section.appendChild(header);
    section.appendChild(content);
    list.appendChild(section);
  });
}

// Flat, ungrouped list of every item whose name matches the query
// (case-insensitive substring).
function renderSearchResults(query) {
  const list = document.getElementById("menu-list");
  list.innerHTML = "";
  const q = query.trim().toLowerCase();

  const matches = [];
  MENU.forEach((category) => {
    category.items.forEach((item) => {
      if (item.name.toLowerCase().includes(q)) matches.push([item, category.category]);
    });
  });

  if (matches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "search-empty";
    empty.textContent = "找不到符合的餐點";
    list.appendChild(empty);
    return;
  }

  matches.forEach(([item, category]) => list.appendChild(buildItemRow(item, category)));
}

function wireSearchInput() {
  const input = document.getElementById("search-input");
  const popularWrap = document.getElementById("popular-row-wrap");

  input.addEventListener("input", () => {
    const query = input.value;
    if (query.trim() === "") {
      popularWrap.hidden = !hasPopularItems;
      renderBrowseList();
    } else {
      popularWrap.hidden = true;
      renderSearchResults(query);
    }
  });
}

function renderMenu() {
  document.getElementById("shop-name").textContent = SHOP_INFO.name;
  document.getElementById("shop-note").textContent = SHOP_INFO.pickupNote;

  document.getElementById("search-input").value = "";
  renderPopularRow();
  renderBrowseList();
}

// Plain (no-options) items only — items with options are added via
// the options sheet's "Add to cart" instead (see confirmAddOptions).
// Updates every rendered instance of this item (it may appear in the
// popular row, the open accordion section, and/or search results at
// the same time), keyed by data-item-id rather than a single id.
function changeQty(id, delta) {
  if (delta > 0 && blockedOutsideLine()) return;
  const current = (cart[id] && cart[id].qty) || 0;
  const next = Math.max(0, current + delta);
  if (next === 0) delete cart[id];
  else cart[id] = { itemId: id, qty: next, selection: null };

  document.querySelectorAll(`.stepper[data-item-id="${id}"]`).forEach((stepper) => {
    stepper.querySelector(".qty").textContent = next;
    stepper.classList.toggle("zero", next === 0);
  });

  updateCartBar();
}

function cartTotal() {
  return Object.values(cart).reduce((sum, line) => {
    const item = findItem(line.itemId);
    return sum + lineUnitPrice(item, line.selection) * line.qty;
  }, 0);
}

function cartCount() {
  return Object.values(cart).reduce((sum, line) => sum + line.qty, 0);
}

function updateCartBar() {
  const bar = document.getElementById("cart-bar");
  const count = cartCount();
  if (count === 0) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  document.getElementById("cart-count").textContent = `${count} 件`;
  document.getElementById("cart-total").textContent = `NT$${cartTotal()}`;
}

// ------------------------------------------------------------
// Item customization sheet (checkboxes for multi groups, radio
// buttons for single groups) — reuses the same sheet/backdrop and
// button styling as the checkout sheet.
// ------------------------------------------------------------

function buildOptionGroup({ title, name, type, options, isSelected, onSelect, required = false }) {
  const wrap = document.createElement("div");
  wrap.className = "option-group";
  // 熱/冰 are two large coloured buttons instead of the usual rows.
  const isTemperature = options.every((opt) => TEMPERATURES[opt.label]);

  const heading = document.createElement("div");
  heading.className = "option-group-title";
  heading.textContent = title;
  wrap.appendChild(heading);

  if (required) {
    const badge = document.createElement("span");
    badge.className = "option-required-badge";
    badge.textContent = "必選";
    heading.appendChild(badge);
    wrap.setAttribute("role", "radiogroup");
    wrap.setAttribute("aria-label", title);
    wrap.setAttribute("aria-required", "true");
  }

  const rows = isTemperature ? document.createElement("div") : wrap;
  if (isTemperature) {
    rows.className = "temp-options";
    wrap.appendChild(rows);
  }

  options.forEach((opt) => {
    const row = document.createElement("label");
    row.className = isTemperature ? `temp-option temp-option-${TEMPERATURES[opt.label]}` : "option-row";

    const input = document.createElement("input");
    input.type = type === "multi" ? "checkbox" : "radio";
    input.name = name;
    input.value = opt.value;
    input.checked = isSelected(opt.value);
    input.addEventListener("change", () => {
      onSelect(opt.value);
      renderOptionsContent(); // re-render so checked state / subtotal stay in sync
      // The re-render replaced the focused input; put a keyboard user back on it.
      const again = document.querySelector(`#options-content input[name="${name}"][value="${opt.value}"]`);
      if (again) again.focus({ preventScroll: true });
    });

    const span = document.createElement("span");
    span.textContent = opt.label;

    row.appendChild(input);
    row.appendChild(span);
    rows.appendChild(row);
  });

  return wrap;
}

function renderOptionsContent() {
  const item = activeOptionsItem;
  const container = document.getElementById("options-content");
  container.innerHTML = "";

  if (item.priceThick != null) {
    container.appendChild(
      buildOptionGroup({
        title: "厚度選擇",
        name: "opt-thickness",
        type: "single",
        options: [
          { label: `吐司 (NT$${item.priceThin})`, value: "thin" },
          { label: `厚片 (NT$${item.priceThick})`, value: "thick" },
        ],
        isSelected: (v) => currentSelection.thickness === v,
        onSelect: (v) => (currentSelection.thickness = v),
      })
    );
  }

  (item.modifierGroups || []).forEach((groupId) => {
    const group = modifierGroups[groupId];
    container.appendChild(
      buildOptionGroup({
        title: group.label,
        name: `opt-group-${groupId}`,
        type: group.type,
        required: Boolean(group.required),
        options: group.options.map((o) => ({
          label: o.price ? `${o.label} (+NT$${o.price})` : o.label,
          value: o.id,
        })),
        isSelected: (id) => {
          const picked = currentSelection.groups[groupId];
          return group.type === "multi" ? picked.includes(id) : picked === id;
        },
        onSelect: (id) => {
          if (group.type === "multi") {
            const set = new Set(currentSelection.groups[groupId]);
            set.has(id) ? set.delete(id) : set.add(id);
            currentSelection.groups[groupId] = [...set];
          } else {
            currentSelection.groups[groupId] = id;
          }
        },
      })
    );
  });

  if (item.addons && item.addons.length) {
    container.appendChild(
      buildOptionGroup({
        title: "加點",
        name: "opt-addons",
        type: "multi",
        options: item.addons.map((a) => ({ label: `${a.label} (+NT$${a.price})`, value: a.id })),
        isSelected: (id) => currentSelection.addons.includes(id),
        onSelect: (id) => {
          const set = new Set(currentSelection.addons);
          set.has(id) ? set.delete(id) : set.add(id);
          currentSelection.addons = [...set];
        },
      })
    );
  }

  updateOptionsSubtotal();
}

function updateOptionsQtyDisplay() {
  document.getElementById("options-qty").textContent = currentOptionsQty;
  document.getElementById("options-qty-decrement").disabled = currentOptionsQty <= 1;
}

function updateOptionsSubtotal() {
  const unit = lineUnitPrice(activeOptionsItem, currentSelection);
  document.getElementById("options-subtotal").textContent = `NT$${unit * currentOptionsQty}`;
  updateOptionsQtyDisplay();
  // aria-disabled, not disabled: a tap still has to say what's missing.
  const missing = missingRequiredGroup(activeOptionsItem, currentSelection);
  document.getElementById("options-add").setAttribute("aria-disabled", String(Boolean(missing)));
}

// Scrolls to the required group still unpicked and says what to pick. The
// message goes away with the next re-render, i.e. on picking.
function showRequiredPrompt(groupId) {
  const input = document.querySelector(`#options-content input[name="opt-group-${groupId}"]`);
  const wrap = input.closest(".option-group");
  let message = wrap.querySelector(".option-required-message");
  if (!message) {
    message = document.createElement("p");
    message.className = "option-required-message";
    message.setAttribute("role", "alert");
    wrap.appendChild(message);
  }
  message.textContent = modifierGroups[groupId].prompt;
  wrap.scrollIntoView({ block: "center", behavior: "smooth" });
}

function openOptionsSheet(item) {
  if (blockedOutsideLine()) return;
  activeOptionsItem = item;
  currentOptionsQty = 1;
  currentSelection = {
    thickness: item.priceThick != null ? "thin" : null,
    groups: {},
    addons: [],
  };
  (item.modifierGroups || []).forEach((groupId) => {
    const group = modifierGroups[groupId];
    currentSelection.groups[groupId] = group.type === "multi" ? [] : group.required ? null : group.options[0].id;
  });

  document.getElementById("options-title").textContent = item.name;
  renderOptionsContent();
  document.getElementById("options-backdrop").hidden = false;
  document.getElementById("options-sheet").hidden = false;
}

function closeOptionsSheet() {
  document.getElementById("options-backdrop").hidden = true;
  document.getElementById("options-sheet").hidden = true;
  activeOptionsItem = null;
  currentSelection = null;
  maybeReloadForUpdate();
}

function confirmAddOptions() {
  const item = activeOptionsItem;
  const selection = currentSelection;
  const missing = missingRequiredGroup(item, selection);
  if (missing) {
    showRequiredPrompt(missing);
    return;
  }
  const id = lineId(item.id, selection);
  const current = (cart[id] && cart[id].qty) || 0;
  cart[id] = { itemId: item.id, qty: current + currentOptionsQty, selection };
  closeOptionsSheet();
  updateCartBar();
}

// ------------------------------------------------------------
// Pickup time slots — 15-minute slots across the shop's 6:00-9:00AM
// Asia/Taipei window. Reservation itself is atomic and authoritative
// server-side (place-order → place_order() → reserve_pickup_slot(),
// race-safe via a single UPDATE) — everything here is just deciding what to show and
// pre-checking availability for display, never the real guarantee.
//
// Same "shift by the fixed +8h offset, read UTC fields as Taipei-local
// fields" trick as the Weekday Stamp Card's date math
// (supabase/functions/_shared/taipeiWeek.ts) — duplicated here rather
// than shared, since there's no module boundary between this browser
// script and that Deno runtime.
// ------------------------------------------------------------

// Set from menu.json's rules.pickup by applyPickupRules() (called from
// loadMenu()) — 15 / 6 / 06:00 / 09:00 / 30 as of this writing.
let SLOT_LENGTH_MINUTES = null;
let MAX_ORDERS_PER_SLOT = null; // unless staff set another limit (slotCap); display only (已滿), place-order enforces it
let PICKUP_WINDOW_START_MINUTES = null; // minutes after Taipei midnight, e.g. 06:00 → 360
let PICKUP_WINDOW_END_MINUTES = null; // exclusive, so at 09:00 the last slot starts 8:45
let PICKUP_MIN_LEAD_MINUTES = null;
// Fixed +8h, not derived from rules.pickup.timezone — Asia/Taipei has
// no DST, and menu.json's _notes say that field must stay Asia/Taipei.
const PICKUP_TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
// MUST equal SLOT_LEAD_GRACE_MINUTES in
// supabase/functions/_shared/pickupSlot.ts. The picker OFFERS slots at
// least minLeadMinutes ahead; the server still ACCEPTS an already-chosen
// slot until it's less than (minLeadMinutes - this) ahead, so the
// auto-refresh below only moves the customer off their slot once the
// server would actually reject it.
const PICKUP_LEAD_GRACE_MINUTES = 5;
const PICKUP_REFRESH_MS = 60 * 1000;

function parseClockMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

function applyPickupRules(pickup) {
  SLOT_LENGTH_MINUTES = pickup.slotMinutes;
  MAX_ORDERS_PER_SLOT = pickup.perSlot;
  PICKUP_WINDOW_START_MINUTES = parseClockMinutes(pickup.open);
  PICKUP_WINDOW_END_MINUTES = parseClockMinutes(pickup.close);
  PICKUP_MIN_LEAD_MINUTES = pickup.minLeadMinutes;
}
const PICKUP_TAIPEI_WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"]; // Date.getUTCDay() index, Taipei-shifted

// Current Taipei-local calendar date, as UTC-numbered fields (month is
// 0-11, matching Date.UTC()'s own convention, not the 1-12 used
// elsewhere in this file's isTaipeiFriday()-adjacent code).
function taipeiNowParts() {
  const shifted = new Date(Date.now() + PICKUP_TAIPEI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
  };
}

// The real UTC Date instant for a given Taipei calendar day + local
// hour/minute.
function taipeiDateTime(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month, day, hour, minute) - PICKUP_TAIPEI_OFFSET_MS);
}

function addTaipeiDays({ year, month, day }, days) {
  const shifted = new Date(Date.UTC(year, month, day) + days * 24 * 60 * 60 * 1000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() };
}

// All slot start times (as real Date instants) for one Taipei calendar
// day — 12 of them at the current constants (6:00 to 8:45).
function buildSlotsForDay(taipeiDay) {
  const slots = [];
  for (let m = PICKUP_WINDOW_START_MINUTES; m < PICKUP_WINDOW_END_MINUTES; m += SLOT_LENGTH_MINUTES) {
    slots.push(taipeiDateTime(taipeiDay.year, taipeiDay.month, taipeiDay.day, Math.floor(m / 60), m % 60));
  }
  return slots;
}

// The slot list to actually offer right now: today's remaining slots
// (earliest selectable = now + rules.pickup.minLeadMinutes, rounded UP
// to the next slot boundary) if any remain before the window's last slot, otherwise
// tomorrow's full list — never an empty picker. Whether "today" even
// has any remaining slots (window not yet reached, mid-window, or
// already closed for the day) all fall out of the same >= filter below
// rather than needing separate cases for each.
// Closed days (休息日) are skipped, and so is a day whose remaining times
// staff have all closed, so the list is empty when neither day can be
// ordered for. A day that is only full is still shown.
function getAvailablePickupSlots() {
  const canOrder = (slots) => slots.length > 0 && !isClosedDay(slots[0]) && !slots.every(isClosedSlot);
  const remainingToday = remainingSlotsToday();
  if (canOrder(remainingToday)) return remainingToday;
  const tomorrowSlots = buildSlotsForDay(addTaipeiDays(taipeiNowParts(), 1));
  return canOrder(tomorrowSlots) ? tomorrowSlots : [];
}

function remainingSlotsToday() {
  const todaySlots = buildSlotsForDay(taipeiNowParts());

  const earliestMs = Date.now() + PICKUP_MIN_LEAD_MINUTES * 60 * 1000;
  const shifted = new Date(earliestMs + PICKUP_TAIPEI_OFFSET_MS);
  const roundedMinutes = Math.ceil(shifted.getUTCMinutes() / SLOT_LENGTH_MINUTES) * SLOT_LENGTH_MINUTES;
  const earliestSlot = new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), shifted.getUTCHours(), roundedMinutes) -
      PICKUP_TAIPEI_OFFSET_MS
  );

  return todaySlots.filter((slot) => slot.getTime() >= earliestSlot.getTime());
}

// ---- 接單設定: closed days, closed pickup times, order limit ----
// From shop-settings; staff set them on the staff page. Nothing is closed
// until known, and a failed read keeps what was last known: ordering never
// waits for it, and place-order enforces all three anyway.
let closedDays = []; // Taipei dates "YYYY-MM-DD"
let closedSlots = []; // UTC ISO strings, like Date.toISOString()
let slotCap = null; // null = menu.json's perSlot

function isClosedDay(slotDate) {
  return closedDays.includes(taipeiDateKey(slotDate.getTime()));
}

function isClosedSlot(slotDate) {
  return closedSlots.includes(slotDate.toISOString());
}

function maxOrdersPerSlot() {
  return slotCap ?? MAX_ORDERS_PER_SLOT;
}

// Everything the settings decide, to notice a change.
function orderingSettingsKey() {
  return JSON.stringify([closedDays, closedSlots, slotCap]);
}

// Takes in whatever a shop-settings or place-order answer says about them.
function readOrderingSettings(result) {
  if (Array.isArray(result.closed_days)) closedDays = result.closed_days;
  if (Array.isArray(result.closed_slots)) closedSlots = result.closed_slots;
  if (result.slot_cap !== undefined) slotCap = result.slot_cap;
}

function setOrderingSettings(result) {
  const before = orderingSettingsKey();
  readOrderingSettings(result);
  if (orderingSettingsKey() === before) return;
  renderClosedNotice();
  // Mid-submit, the place-order response decides what the customer is told.
  if (!orderSubmitting) sheetOrderingSettingsChanged();
}

// The checkout sheet is open and the settings changed: move the customer to
// a time that's open, or close the sheet if there is none. The cart stays.
async function sheetOrderingSettingsChanged() {
  if (document.getElementById("checkout-sheet").hidden || awaitingOrderRetry()) return;
  if (getAvailablePickupSlots().length === 0) {
    closeSheet();
    alert(orderingPausedText());
    return;
  }
  await renderPickupSlotSection({ keepSelection: true });
}

// "12/30 (三)" for the Taipei date `offset` days from today.
function taipeiDayLabel(offset) {
  const { year, month, day } = addTaipeiDays(taipeiNowParts(), offset);
  return formatPickupSlotLabel(taipeiDateTime(year, month, day, 0, 0)).split(" ").slice(0, 2).join(" ");
}

// Only used when today is over or closed and tomorrow is closed (the day
// itself, or all of its pickup times). Orders open
// the day before the next open day, as always.
function orderingPausedText() {
  let next = 2;
  while (closedDays.includes(taipeiDateKey(Date.now() + next * 86400000))) next++;
  return `目前暫停接單。下次營業：${taipeiDayLabel(next)}，${taipeiDayLabel(next - 1)} 起可預訂。`;
}

// ---- Ordering only inside LINE ----
// liff.sendMessages() (the order card) only works in LINE's own browser,
// so outside it the menu can be read but nothing can be added. A reminder
// for customers, not a security check: place-order doesn't enforce it.
const LINE_ORDER_URL = `https://liff.line.me/${LIFF_ID}`;
const LINE_SHOP_URL = "https://line.me/R/ti/p/@018voczn";

function isInsideLine() {
  try {
    return liff.isInClient(); // works before liff.init()
  } catch (err) {
    return /\bLine\//.test(navigator.userAgent); // LINE's SDK didn't load
  }
}

function isDesktop() {
  try {
    return liff.getOS() === "web";
  } catch (err) {
    return !/iPhone|iPad|Android/.test(navigator.userAgent);
  }
}

// True (and the pop-up opens) when this page can't take an order.
function blockedOutsideLine() {
  if (isInsideLine()) return false;
  openLineOnlyDialog();
  return true;
}

function openLineOnlyDialog() {
  document.getElementById("line-only-backdrop").hidden = false;
  document.getElementById("line-only-dialog").hidden = false;
}

function closeLineOnlyDialog() {
  document.getElementById("line-only-backdrop").hidden = true;
  document.getElementById("line-only-dialog").hidden = true;
}

function setUpLineOnly() {
  const desktop = isDesktop();
  const open = document.getElementById("line-only-open");
  const shop = document.getElementById("line-only-shop");
  open.href = LINE_ORDER_URL;
  open.hidden = desktop; // LINE on a computer opens links in an ordinary browser
  shop.href = LINE_SHOP_URL;
  document.getElementById("line-only-text").textContent = desktop
    ? "電腦上無法點餐，請用手機上的LINE開啟點餐頁面。"
    : "請在LINE裡開啟點餐頁面，訂單明細才能傳到您的聊天室。";
  document.getElementById("line-only-notice").hidden = isInsideLine();
  document.getElementById("line-only-notice").addEventListener("click", openLineOnlyDialog);
  document.getElementById("line-only-close").addEventListener("click", closeLineOnlyDialog);
  document.getElementById("line-only-backdrop").addEventListener("click", closeLineOnlyDialog);
}

// The notice under the header, and the cart button's label.
function renderClosedNotice() {
  const paused = getAvailablePickupSlots().length === 0;
  const todayClosed = closedDays.includes(taipeiDateKey());
  const remainingToday = remainingSlotsToday();
  const todayPaused = remainingToday.length > 0 && remainingToday.every(isClosedSlot);
  const el = document.getElementById("closed-notice");
  el.textContent = paused
    ? orderingPausedText()
    : todayClosed || todayPaused
      ? `${todayClosed ? "今天休息" : "今天暫停接單"}，可預訂 ${taipeiDayLabel(1)} 取餐。`
      : "";
  el.hidden = !el.textContent;
  document.getElementById("cart-cta").textContent = paused ? "暫停接單" : "查看訂單";
}

// Whether the server (place-order's validatePickupSlot()) would still
// accept an already-chosen slot right now: strictly in the future, at
// least (minLeadMinutes - PICKUP_LEAD_GRACE_MINUTES) ahead, and on
// today's or tomorrow's Taipei date. Grid/window membership isn't
// re-checked — the slot came from buildSlotsForDay() in the first place.
function isChosenSlotStillAcceptable(slotDate) {
  const now = Date.now();
  const slotMs = slotDate.getTime();
  if (slotMs <= now || isClosedDay(slotDate) || isClosedSlot(slotDate)) return false;
  const leadMinutes = Math.max(0, PICKUP_MIN_LEAD_MINUTES - PICKUP_LEAD_GRACE_MINUTES);
  if (slotMs < now + leadMinutes * 60 * 1000) return false;
  const dayNumber = (ms) => Math.floor((ms + PICKUP_TAIPEI_OFFSET_MS) / 86400000);
  const dayDiff = dayNumber(slotMs) - dayNumber(now);
  return dayDiff >= 0 && dayDiff <= 1;
}

// "06:15" — Taipei wall-clock time only.
function formatPickupSlotTime(slotDate) {
  const shifted = new Date(slotDate.getTime() + PICKUP_TAIPEI_OFFSET_MS);
  return `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
}

// "9/8 (二) 06:00" — always includes the date, not just the time,
// since the offered list may be today's remainder or tomorrow's full
// list depending on when checkout is opened; the date is what makes
// that unambiguous either way.
function formatPickupSlotLabel(slotDate) {
  const shifted = new Date(slotDate.getTime() + PICKUP_TAIPEI_OFFSET_MS);
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const weekday = PICKUP_TAIPEI_WEEKDAY_LABELS[shifted.getUTCDay()];
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${month}/${day} (${weekday}) ${hour}:${minute}`;
}

// Current `taken` count for each candidate slot, keyed by its UTC
// epoch ms (not the raw string Supabase returns, which isn't
// guaranteed to match `.toISOString()`'s exact formatting) — a slot
// with no row yet reads as 0 taken, same as the RPC itself treats it.
// On a fetch failure, returns an empty Map (every slot reads as 0/
// available) rather than blocking the picker — this is purely a
// display pre-check; place-order's reservation is the real, atomic
// enforcement regardless of what got shown here.
async function getPickupSlotTakenCounts(slots) {
  const { data, error } = await supabaseClient
    .from("pickup_slots")
    .select("slot, taken")
    .in(
      "slot",
      slots.map((s) => s.toISOString())
    );

  if (error) {
    console.error("[Pickup] slot taken-count fetch failed", error);
    return new Map();
  }

  const takenByMs = new Map();
  (data || []).forEach((row) => takenByMs.set(new Date(row.slot).getTime(), row.taken));
  return takenByMs;
}

// Rebuilds #pickup-slot-select from scratch. Called on every
// openSheet() (fresh: first available slot selected), every
// PICKUP_REFRESH_MS while the sheet is open, and after a slot_full /
// slot_invalid rejection from place-order (both with keepSelection).
// Full and closed slots are shown, not hidden — disabled + labeled 已滿 or
// 暫停接單, so a returning customer sees why a time they remember is gone
// rather than it silently not being there. If no candidate can be chosen, the select
// ends up with no valid value at all, which submitOrder() checks for.
//
// keepSelection: keep the customer's current choice while the server
// would still accept it (isChosenSlotStillAcceptable() — it stays in
// the list even after it drops out of the normal offering, thanks to
// the grace window) and it isn't full or closed. Otherwise auto-select the
// next available slot after it (the earliest one if there's none later) and
// say so under the picker.
async function renderPickupSlotSection({ keepSelection = false } = {}) {
  const select = document.getElementById("pickup-slot-select");
  const previousIso = keepSelection ? select.value : "";
  const candidates = getAvailablePickupSlots();
  if (previousIso) {
    const previous = new Date(previousIso);
    if (!candidates.some((s) => s.getTime() === previous.getTime()) && isChosenSlotStillAcceptable(previous)) {
      candidates.unshift(previous); // still valid server-side — keep offering it
    }
  }
  const settingsBefore = orderingSettingsKey();
  const takenByMs = await getPickupSlotTakenCounts(candidates);
  if (orderingSettingsKey() !== settingsBefore) return renderPickupSlotSection({ keepSelection }); // changed meanwhile: start again

  select.innerHTML = "";
  let firstAvailableValue = null;
  let nextAvailableValue = null; // the first one after the customer's own choice
  let previousStillAvailable = false;
  candidates.forEach((slot) => {
    const iso = slot.toISOString();
    const taken = takenByMs.get(slot.getTime()) || 0;
    const closed = isClosedSlot(slot);
    const unavailable = closed || taken >= maxOrdersPerSlot();

    const option = document.createElement("option");
    option.value = iso;
    option.textContent = formatPickupSlotLabel(slot) + (closed ? "（暫停接單）" : unavailable ? "（已滿）" : "");
    option.disabled = unavailable;
    select.appendChild(option);

    if (!unavailable && firstAvailableValue === null) firstAvailableValue = iso;
    if (!unavailable && previousIso && nextAvailableValue === null && iso > previousIso) nextAvailableValue = iso;
    if (!unavailable && previousIso && new Date(previousIso).getTime() === slot.getTime()) previousStillAvailable = true;
  });

  const noteEl = document.getElementById("pickup-slot-note");
  if (previousStillAvailable) {
    select.value = new Date(previousIso).toISOString();
    return;
  }
  const newValue = nextAvailableValue || firstAvailableValue;
  if (newValue) select.value = newValue;
  if (previousIso && newValue) {
    const chosen = new Date(newValue);
    const sameDay =
      formatPickupSlotLabel(chosen).split(" ")[0] === formatPickupSlotLabel(new Date(previousIso)).split(" ")[0];
    // HH:MM normally; the full date label if it moved to another day,
    // so "06:00" can't be mistaken for today's 06:00.
    noteEl.textContent = `取餐時間已更新為 ${sameDay ? formatPickupSlotTime(chosen) : formatPickupSlotLabel(chosen)}`;
    noteEl.hidden = false;
  }
}

// Keeps the picker honest while the checkout sheet sits open — started
// by openSheet(), stopped by closeSheet(). Skips a tick while an order
// is being submitted (the submit handler refreshes itself if needed)
// or while a previous refresh is still in flight.
let pickupRefreshTimer = null;
let pickupRefreshInFlight = false;
let orderSubmitting = false;

// 重試 is showing: that order may already be placed, so the picker must keep
// its time for the retry. place-order decides if it's no longer possible.
function awaitingOrderRetry() {
  return !document.getElementById("order-network-error").hidden;
}

function startPickupSlotRefresh() {
  stopPickupSlotRefresh();
  pickupRefreshTimer = setInterval(async () => {
    if (pickupRefreshInFlight || orderSubmitting || awaitingOrderRetry()) return;
    pickupRefreshInFlight = true;
    loadStampSetting(); // also brings the closed days and times, and the limit
    try {
      await renderPickupSlotSection({ keepSelection: true });
    } finally {
      pickupRefreshInFlight = false;
    }
  }, PICKUP_REFRESH_MS);
}

function stopPickupSlotRefresh() {
  if (pickupRefreshTimer) clearInterval(pickupRefreshTimer);
  pickupRefreshTimer = null;
}

// ------------------------------------------------------------
// Checkout sheet
// ------------------------------------------------------------

// Shared caller for every Edge Function invoked from this page (Stored
// Value's balance check/spend, the Weekday Stamp Card's progress
// check/redemption). Mirrors staff.js's similarly-purposed helper (that
// one stays Stored-Value-specific, since staff.js has no stamp-card
// calls to make) — the two files are separate, no-build-step scripts
// with no shared module to put this in, so it's intentionally
// duplicated rather than reaching for a build step (see CLAUDE.md's
// Architecture section). Uniformly returns { ok, code?, error?, ... }
// whether the function itself responded (any status — its JSON body is
// always this shape, see supabase/functions/*/index.ts) or the request
// never completed at all (offline, CORS, malformed body) — callers
// branch on `.code` the same way regardless of which case it was.
async function callEdgeFunction(name, payload) {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify(payload),
    });
    try {
      return await res.json();
    } catch {
      return { ok: false, code: "network", error: "伺服器回應格式錯誤" };
    }
  } catch (err) {
    console.error(`[EdgeFunction] ${name} request failed`, err);
    return { ok: false, code: "network", error: "網路連線失敗" };
  }
}

// Called fresh every time the checkout sheet opens (openSheet(), right
// below) — cart total can differ between opens (items added/removed),
// and balance can change between visits, so this never trusts a
// previous render. Always resets to 現場付款 checked first, so a
// stored-value choice from a previous open can never silently carry
// over into a differently-priced cart. Guests skip the network call
// entirely (currentMember.userId is the fast-path guard) rather than
// paying the round-trip for a check that can never apply to them.
//
// Takes the amount actually due (post any Weekday Stamp Card discount,
// not necessarily the raw cart total — see openSheet()) so the balance
// check and displayed option both reflect what would really be
// charged, not the pre-discount cart total. (Display only — place-order
// re-checks the balance and records balance_snapshot itself.)
// The member's stored-value balance as fetched when the checkout sheet
// opened (loadSheetStoredValueBalance()), reused by every re-render of
// the payment section while the sheet stays open (cart edits, stamp
// changes) — no extra network call per ✕. null = guest, no balance, or
// the lookup failed.
let sheetStoredValueBalance = null;

async function loadSheetStoredValueBalance() {
  sheetStoredValueBalance = null;
  if (!currentMember.userId) return;
  const idToken = currentIdToken();
  if (!idToken) return;
  const result = await callEdgeFunction("get-stored-value-balance", { id_token: idToken });
  if (result.ok) sheetStoredValueBalance = result.balance;
}

// Synchronous: renders from sheetStoredValueBalance for the CURRENT
// amount due, so it updates as the cart total changes.
//   * hidden — guests, balance unavailable, balance 0 (get-stored-value-
//     balance reports "never topped up" as 0, so "no account" and "an
//     empty account" can't be told apart), or nothing to pay;
//   * enabled — balance covers the amount due;
//   * shown but DISABLED — balance too low: 儲值支付（餘額 NT$40，不足）.
// 現場付款 stays the default (openSheet() selects it); a chosen 儲值支付 is
// kept across re-renders unless it just became insufficient.
function renderPaymentMethodSection(amountDue) {
  const section = document.getElementById("payment-method-section");
  const cash = document.getElementById("payment-method-cash");
  const stored = document.getElementById("payment-method-stored-value");
  const text = document.getElementById("payment-method-stored-value-text");
  const balance = sheetStoredValueBalance;

  if (!currentMember.userId || balance == null || balance <= 0 || amountDue <= 0) {
    cash.checked = true;
    section.hidden = true;
    return;
  }

  const enough = balance >= amountDue;
  stored.disabled = !enough;
  if (!enough && stored.checked) cash.checked = true;
  text.textContent = enough ? `儲值支付（餘額 NT$${balance}）` : `儲值支付（餘額 NT$${balance}，不足）`;
  section.hidden = false;
}

// Items + stamp preview + total + payment choice — everything in the
// sheet that depends on the cart. Split out of openSheet() so removing
// a line (✕, or a line place-order rejected) re-renders these WITHOUT
// resetting the pickup slot the customer already chose. Closes the
// sheet if the cart just became empty.
// The stamp discount the sheet is showing right now (NT$). See
// sheetDiscountChanged().
let sheetStampDiscount = 0;

async function renderSheetCart() {
  if (Object.keys(cart).length === 0) {
    closeSheet();
    return;
  }
  const sheetItems = document.getElementById("sheet-items");
  sheetItems.innerHTML = "";
  Object.entries(cart).forEach(([id, line]) => {
    const item = findItem(line.itemId);
    const unit = lineUnitPrice(item, line.selection);
    const desc = describeSelection(item, line.selection);

    const row = document.createElement("div");
    row.className = "sheet-item-row";
    row.innerHTML = `
      <span>
        ${orderLineName({ name: item.name, category: findItemShortCategory(item.id) })} × ${line.qty}
        ${desc ? `<br><span class="sheet-item-mods"></span>` : ""}
      </span>
      <span class="sheet-item-right">
        NT$${unit * line.qty}
        <button class="sheet-item-remove" aria-label="remove">✕</button>
      </span>
    `;
    if (desc) appendModifiers(row.querySelector(".sheet-item-mods"), desc);
    row.querySelector(".sheet-item-remove").addEventListener("click", () => {
      delete cart[id];
      renderSheetCart();
      updateCartBar();
    });
    sheetItems.appendChild(row);
  });

  // Weekday Stamp Card preview — computeStampDiscount() is also what
  // decides whether submitOrder() asks place-order to redeem. The
  // server re-derives eligibility and the amount itself; the confirmed
  // numbers shown afterwards come from its response.
  const stampDiscount = computeStampDiscount();
  document.getElementById("stamp-banner").hidden = !stampRedemptionEligible();
  const discountRow = document.getElementById("stamp-discount-row");
  if (stampDiscount) {
    document.getElementById("stamp-discount-amount").textContent = `-NT$${stampDiscount.discount}`;
    discountRow.hidden = false;
  } else {
    discountRow.hidden = true;
  }

  sheetStampDiscount = stampDiscount ? stampDiscount.discount : 0;
  const amountDue = cartTotal() - sheetStampDiscount;
  document.getElementById("sheet-total").textContent = `NT$${amountDue}`;
  renderPaymentMethodSection(amountDue);
}

// The free-drink discount can appear or vanish while the sheet is open
// (集點活動 switched on/off, midnight, logging in at checkout). If it no
// longer matches what the customer is looking at, show the new total and
// say so. Returns true if it changed, so submitOrder() can stop: nobody
// is ever charged a total they didn't see.
async function sheetDiscountChanged() {
  if (document.getElementById("checkout-sheet").hidden) return false;
  const current = computeStampDiscount();
  if ((current ? current.discount : 0) === sheetStampDiscount) return false;
  await renderSheetCart();
  alert("集點優惠已變更，請確認金額及付款方式後再送出。");
  return true;
}

async function openSheet() {
  if (Object.keys(cart).length === 0) return;
  if (blockedOutsideLine()) return; // a cart restored after a login redirect
  renderClosedNotice();
  if (getAvailablePickupSlots().length === 0) {
    alert(orderingPausedText());
    loadStampSetting(); // staff may have reopened a day meanwhile
    return;
  }
  document.getElementById("payment-method-cash").checked = true; // 現場付款 is always the default on open
  document.getElementById("order-network-error").hidden = true;
  await loadSheetStoredValueBalance();
  await renderSheetCart();
  document.getElementById("pickup-slot-note").hidden = true;
  await renderPickupSlotSection();
  updateNoteCount();
  document.getElementById("sheet-backdrop").hidden = false;
  document.getElementById("checkout-sheet").hidden = false;
  startPickupSlotRefresh();
  loadStampSetting(); // not awaited: moves the customer to an open time if theirs was just closed
}

function closeSheet() {
  stopPickupSlotRefresh();
  document.getElementById("sheet-backdrop").hidden = true;
  document.getElementById("checkout-sheet").hidden = true;
  maybeReloadForUpdate(); // a deploy waiting for checkout to finish can apply now
}

// Live "n/100" under the note box. Counted in characters (code points),
// the same way place-order counts NOTE_MAX_CHARS.
const NOTE_MAX_CHARS = 100;
function updateNoteCount() {
  const length = [...document.getElementById("order-note").value].length;
  const countEl = document.getElementById("order-note-count");
  countEl.textContent = `${length}/${NOTE_MAX_CHARS}`;
  countEl.classList.toggle("over", length > NOTE_MAX_CHARS);
}

// Plain-text summary of a PLACED order, built from place-order's
// response (never from the cart) — the Flex message's altText, which
// LINE shows in notifications/chat previews and requires on every Flex
// message. `note` is what the customer typed (the response doesn't
// echo the cleaned note back).
function buildOrderMessage(saved, note) {
  const lines = [`📋 新訂單`, ``];
  saved.items.forEach((item) => {
    const name = orderLineName(item);
    const label = item.modifiers ? `${name}（${item.modifiers}）` : name;
    lines.push(`${label} x${item.qty} — NT$${item.subtotal}`);
  });
  if (saved.stamp_discount) lines.push(`集點折抵 -NT$${saved.stamp_discount}`);
  lines.push(``, `總計：NT$${saved.total}`);
  if (note) lines.push(``, `備註：${note}`);
  return lines.join("\n");
}

// Header of the card below: 樂福 + order number, with the logo on the
// right. LINE downloads the image itself, so it needs a full public HTTPS
// address; on a non-https page (local dev) the header is text only.
// Rounded corners, not a circle, which would crop the artwork.
const FLEX_LOGO_PATH = "/assets/icon-192.png?v=20260928";
function buildOrderFlexHeader(saved, withLogo) {
  const header = {
    type: "box",
    layout: "vertical",
    backgroundColor: "#e0132b",
    paddingAll: "16px",
    contents: [
      { type: "text", text: "樂福", weight: "bold", size: "xl", color: "#ffffff" },
      { type: "text", text: `訂單編號 #${saved.short_id}`, size: "sm", color: "#ffffff", margin: "sm" },
    ],
  };
  if (!withLogo || location.protocol !== "https:") return header;

  return {
    ...header,
    layout: "horizontal",
    alignItems: "center",
    spacing: "md",
    contents: [
      { type: "box", layout: "vertical", flex: 1, contents: header.contents },
      {
        type: "box",
        layout: "vertical",
        flex: 0,
        width: "48px",
        height: "48px",
        cornerRadius: "10px",
        contents: [
          { type: "image", url: location.origin + FLEX_LOGO_PATH, size: "full", aspectRatio: "1:1", aspectMode: "cover" },
        ],
      },
    ],
  };
}

// One item's text on the card. LINE colours part of a text only through
// spans, so a line without 熱/冰 stays plain text. Same red and blue as
// style.css's --color-hot / --color-cold.
const FLEX_TEMPERATURE_COLORS = { hot: "#b5300a", cold: "#1d5fa8" };
function flexItemText(item) {
  const name = orderLineName(item);
  if (!item.modifiers) return { text: `${name} x${item.qty}` };
  const parts = modifierParts(item.modifiers);
  if (!parts.some((part) => part.temperature)) return { text: `${name}（${item.modifiers}）x${item.qty}` };
  return {
    contents: [
      { type: "span", text: `${name}（` },
      ...parts.map(({ text, temperature }) =>
        temperature ? { type: "span", text, color: FLEX_TEMPERATURE_COLORS[temperature], weight: "bold" } : { type: "span", text }
      ),
      { type: "span", text: `）x${item.qty}` },
    ],
  };
}

// Flex Message "receipt card" sent into the LINE chat after a
// successful order — same Signature Red palette as style.css, hardcoded
// here since Flex Message JSON is sent to LINE's API, not rendered by
// our own CSS, so it can't reference the custom properties directly.
// Everything on it comes from `saved`, place-order's response: the
// server-priced items/total, stamp discount, payment method, stamp
// snapshot and balance — the same values staff see and print.
function buildOrderFlexMessage(saved, note, pickupTimeText, { withLogo = true } = {}) {
  const itemRows = saved.items.map((item) => ({
    type: "box",
    layout: "horizontal",
    contents: [
      {
        type: "text",
        ...flexItemText(item),
        size: "sm",
        color: "#2b211c",
        flex: 4,
        wrap: true,
      },
      { type: "text", text: `$${item.subtotal}`, size: "sm", color: "#2b211c", flex: 1, align: "end" },
    ],
  }));

  // Weekday Stamp Card discount, if the server applied one — without
  // this row the item lines wouldn't add up to the total below.
  const discountRows = saved.stamp_discount
    ? [
        {
          type: "box",
          layout: "horizontal",
          contents: [
            { type: "text", text: "集點折抵", size: "sm", color: "#2b211c", flex: 4 },
            { type: "text", text: `-$${saved.stamp_discount}`, size: "sm", color: "#2b211c", flex: 1, align: "end" },
          ],
        },
      ]
    : [];

  const bodyContents = [
    ...itemRows,
    ...discountRows,
    { type: "separator", margin: "md", color: "#fbdfda" },
    {
      type: "box",
      layout: "horizontal",
      margin: "md",
      contents: [
        { type: "text", text: "總計", weight: "bold", size: "md", color: "#e0132b" },
        { type: "text", text: `NT$${saved.total}`, weight: "bold", size: "md", color: "#e0132b", align: "end" },
      ],
    },
    // Payment status — unconditional (always one or the other), same
    // wording/logic as the printed receipt's buildCustomerLabelModel()
    // in print.js, so the chat card and the physical receipt can never
    // disagree about how an order was paid for.
    {
      type: "text",
      text: saved.payment_method === "stored_value" ? "已用儲值支付" : "現場付款",
      weight: "bold",
      size: "sm",
      color: "#e0132b",
      margin: "md",
    },
  ];

  // Member-only block — stamp progress + stored-value balance, both
  // omitted entirely for a guest order rather than showing empty/zero
  // placeholders. No stamp_snapshot means the order was placed while
  // 集點活動 was off: then only the balance shows. Reads straight off `saved` (place-order's response,
  // the same values written to the order row print.js's
  // receiptDataFor() reads) — one less way for the chat card and the
  // printed receipt to drift apart.
  const showStamps = Boolean(saved.member_name && saved.stamp_snapshot);
  if (showStamps) {
    const days = saved.stamp_snapshot.days || [false, false, false, false];
    const unlocked = Boolean(saved.stamp_snapshot.unlocked);
    const dayLabels = ["一", "二", "三", "四"];

    // Five small rounded chips (cornerRadius = half of width/height
    // makes a "box" render as a circle) — filled red for an earned
    // weekday, pale pink outline-ish for not-yet. Friday's chip is
    // visually distinct (gold, with a 🎁 once unlocked) since it's the
    // redemption day, not another day to earn — same idea as print.js
    // bracketing the Friday circle, just with color instead of ( ).
    const stampDots = days.map((filled, i) => ({
      type: "box",
      layout: "vertical",
      flex: 1,
      alignItems: "center",
      spacing: "xs",
      contents: [
        {
          type: "box",
          layout: "vertical",
          width: "18px",
          height: "18px",
          cornerRadius: "9px",
          backgroundColor: filled ? "#e0132b" : "#f5d9d3",
          contents: [],
        },
        { type: "text", text: dayLabels[i], size: "xxs", color: "#8a6f63", align: "center" },
      ],
    }));

    const fridayDot = {
      type: "box",
      layout: "vertical",
      flex: 1,
      alignItems: "center",
      spacing: "xs",
      contents: [
        {
          type: "box",
          layout: "vertical",
          width: "18px",
          height: "18px",
          cornerRadius: "9px",
          backgroundColor: unlocked ? "#f4b53f" : "#f5d9d3",
          justifyContent: "center",
          alignItems: "center",
          contents: unlocked ? [{ type: "text", text: "🎁", size: "xxs" }] : [],
        },
        { type: "text", text: "五", size: "xxs", color: "#8a6f63", align: "center" },
      ],
    };

    bodyContents.push(
      { type: "separator", margin: "md", color: "#fbdfda" },
      { type: "text", text: "本週集點進度", size: "xs", color: "#8a6f63", margin: "md" },
      {
        type: "box",
        layout: "horizontal",
        margin: "sm",
        spacing: "sm",
        contents: [...stampDots, fridayDot],
      }
    );
  }
  if (saved.member_name && saved.balance_snapshot != null) {
    if (!showStamps) bodyContents.push({ type: "separator", margin: "md", color: "#fbdfda" });
    bodyContents.push({
      type: "text",
      text: `儲值餘額 NT$${saved.balance_snapshot}`,
      size: "xs",
      color: "#8a6f63",
      margin: showStamps ? "sm" : "md",
    });
  }

  return {
    type: "flex",
    altText: buildOrderMessage(saved, note) + `\n訂單編號 #${saved.short_id}`,
    contents: {
      type: "bubble",
      header: buildOrderFlexHeader(saved, withLogo),
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#fbefe6",
        paddingAll: "16px",
        spacing: "sm",
        contents: bodyContents,
      },
      footer: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#fbefe6",
        paddingAll: "16px",
        // pickupTimeText is the slot place-order actually reserved
        // ("取餐時間：9/8 (二) 06:00"), built from saved.pickup_slot.
        contents: [{ type: "text", text: pickupTimeText, size: "xs", color: "#2b211c", wrap: true }],
      },
    },
  };
}

// Reveals the header's signed-in indicator (see .member-badge in
// style.css / index.html) — called once syncLoggedInProfile() below
// has a real profile. Tapping it opens #member-menu (see
// toggleMemberMenu() below) — 訂單紀錄/儲值紀錄/登出 today (order
// history, stamp progress via #header-stamp-widget, and Stored Value's
// own header readout all live outside this menu now — see those
// widgets' own comments).
function showMemberBadge(profile) {
  const avatar = document.getElementById("member-avatar");
  if (profile.pictureUrl) {
    avatar.src = profile.pictureUrl;
    avatar.hidden = false;
  } else {
    avatar.hidden = true; // not every LINE profile has a picture set
  }
  document.getElementById("member-name").textContent = profile.displayName || "";
  document.getElementById("member-badge").hidden = false;
  document.getElementById("member-pill").hidden = true;
  document.getElementById("header-stamp-widget").hidden = !stampsEnabled;
  document.getElementById("header-balance-widget").hidden = false;
}

// The header's other face for the same slot .member-badge occupies —
// shown instead of the badge for anyone not currently logged in.
// Tapping it opens the benefits card (see wireUpUI()). Same [hidden]-
// override idiom as .member-badge/.cart-bar/.confirm-screen in
// style.css — never give this an unconditional `display` without one.
function showMemberPill() {
  document.getElementById("member-pill").hidden = false;
  document.getElementById("member-badge").hidden = true;
  document.getElementById("header-stamp-widget").hidden = true;
  document.getElementById("header-balance-widget").hidden = true;
}

// ------------------------------------------------------------
// Member menu — small popover anchored to #member-badge (see
// .member-menu in style.css). A bare list shell, deliberately kept at
// 3 items (訂單紀錄/儲值紀錄/登出) — stamp progress and the Stored
// Value balance itself both live in the header instead (see
// #header-stamp-widget/#header-balance-widget), reached directly
// without opening this menu at all; 儲值紀錄 here opens the
// transaction-history detail behind the header balance readout, not a
// duplicate of it.
// ------------------------------------------------------------

function openMemberMenu() {
  document.getElementById("member-menu-backdrop").hidden = false;
  document.getElementById("member-menu").hidden = false;
  document.getElementById("member-badge").setAttribute("aria-expanded", "true");
}

function closeMemberMenu() {
  document.getElementById("member-menu-backdrop").hidden = true;
  document.getElementById("member-menu").hidden = true;
  document.getElementById("member-badge").setAttribute("aria-expanded", "false");
}

function toggleMemberMenu() {
  if (document.getElementById("member-menu").hidden) openMemberMenu();
  else closeMemberMenu();
}

// The only place liff.logout() is called. liff.logout() is a local SDK
// call (clears LIFF's own stored session, no network round trip, no
// redirect), so unlike loginWithLine() there's no async/navigate-away
// case to handle here — this resets local state and the header view
// synchronously, without a page reload, so an in-progress cart is
// untouched (same reasoning as persistCartForLoginRedirect() above,
// just with nothing to persist since nothing ever unloads). Does NOT
// reset guestCheckoutChosen — logging out mid-session doesn't retroactively
// mean checkout should start asking again this session.
function handleLogout() {
  closeMemberMenu();
  try {
    liff.logout();
  } catch (err) {
    console.error("[Login] liff.logout() failed", err);
  }
  currentMember = { userId: null, profile: null };
  currentFavorites = new Set();
  favoritesUnavailable = false;
  frequentlyBoughtItemIds = null;
  stampProgress = null;
  currentHeaderBalance = null;
  showMemberPill();
  hideReloginPrompt(); // was only ever about THIS session's token — a fresh login starts clean
  refreshFavoriteUI();
  renderMemberPicksRow();
  refreshStampWidgetUI();
  refreshBalanceWidgetUI();
}

// Current session's LINE identity (userId null = guest). Whether this
// member's orders count as test orders is decided server-side by
// place-order from feature_flags, not here.
let currentMember = { userId: null, profile: null };

// Favourites/order-history state for the current member — both reset
// to their logged-out defaults on logout (see handleLogout() below)
// and populated fresh on login (see loadMemberPicks()). currentFavorites
// holds item ids; frequentlyBoughtItemIds is null until computed (only
// happens when currentFavorites is empty — see loadMemberPicks()) so
// "not computed yet" and "computed, genuinely nothing" stay distinguishable.
let currentFavorites = new Set();
let frequentlyBoughtItemIds = null;

// Once true, submitOrder() stops asking an anonymous visitor to choose
// between LINE login and guest checkout for the rest of this page
// session — in-memory only, deliberately not persisted beyond it.
let guestCheckoutChosen = false;

// Shared by syncMemberState() (silent page-load check) and
// loginWithLine() (after an explicit tap logs someone in) — keeps
// "what happens once we have a real profile" in one place so the two
// call sites can't drift apart.
async function syncLoggedInProfile(profile) {
  console.log(`[Login] ${profile.displayName} (${profile.userId})`);
  currentMember = { userId: profile.userId, profile };
  await syncMemberRecord();
  showMemberBadge(profile);
  await loadMemberPicks();
  await loadStoredValueBalance();
  await loadStampProgress();
}

// Refreshes this member's `members` row (display name, picture,
// last_seen_at) via the upsert-member Edge Function, which takes every
// value from the LIFF ID token's VERIFIED claims — never from anything
// the client sends. Login must still complete if this fails (it's
// bookkeeping, not a gate), so failures are only logged.
async function syncMemberRecord() {
  const idToken = currentIdToken();
  if (!idToken) {
    console.warn("[Members] no LIFF ID token — skipping upsert-member");
    return;
  }
  const result = await callEdgeFunction("upsert-member", { id_token: idToken });
  if (!result.ok) console.error("[Members] upsert-member failed — continuing login", result);
}

// This member's order history + frequently-bought item ids, from the
// member-orders Edge Function (user id taken from the verified LIFF
// token server-side). Same { ok, code, ... } shape as every other
// callEdgeFunction() result.
async function fetchMemberOrders() {
  const idToken = currentIdToken();
  if (!idToken) return { ok: false, code: "auth_invalid", error: "No LIFF ID token" };
  return callEdgeFunction("member-orders", { id_token: idToken });
}

// ------------------------------------------------------------
// Favourites / 常買推薦 — member-only. currentFavorites drives the
// ☆/★ star on every item card (favStarHtml()/wireFavStar() above);
// #member-picks-row shows favourited items whenever there are any, or
// a frequently-bought fallback when there aren't (see
// renderMemberPicksRow()), same buildPopularCard() component as 熱門.
// ------------------------------------------------------------

// Called once right after login resolves (syncLoggedInProfile()) — not
// on every render, since favourites/order history only change via
// explicit actions (a star tap, placing an order) elsewhere in the
// same session, not spontaneously. Always resets frequentlyBoughtItemIds
// to null (re-fetched lazily by renderMemberPicksRow() only if/when it
// turns out to be needed) rather than deciding here whether it's
// needed — toggleFavorite() re-renders this same row without going
// through this function again, so that decision has to live in one
// place both call sites share, not be duplicated between them.
async function loadMemberPicks() {
  const result = await callMemberFavorites("list");
  if (result.ok) {
    currentFavorites = new Set(result.item_ids || []);
    favoritesUnavailable = false;
  } else {
    // Don't guess: with the real list unknown, hide the stars and the
    // 我的最愛/常買推薦 row for this session rather than show wrong ones.
    console.error("[Favorites] member-favorites list failed — hiding favourites this session", result);
    currentFavorites = new Set();
    favoritesUnavailable = true;
  }
  frequentlyBoughtItemIds = null;
  refreshFavoriteUI();
  await renderMemberPicksRow();
}

// Updates every already-rendered ☆/★ star to match currentFavorites/
// currentMember — needed because renderMenu()/renderPopularRow() may
// have already built cards (as a guest, or before login resolved)
// before loadMemberPicks() had anything to show; called again here
// rather than re-rendering the whole menu, which would blow away
// search text / open accordion state for no reason.
function refreshFavoriteUI() {
  document.querySelectorAll(".fav-star").forEach((star) => {
    const isFav = currentFavorites.has(star.dataset.itemId);
    star.hidden = !favoritesUsable();
    star.classList.toggle("active", isFav);
    star.textContent = isFav ? "★" : "☆";
  });
}

// Optimistic flip first, DB write second — reverted (with a re-render)
// if the write fails, so the UI never ends up claiming a state that
// didn't actually save.
async function toggleFavorite(itemId) {
  if (!favoritesUsable()) return; // defensive — the star is [hidden] for guests / when favourites didn't load
  const wasFavorited = currentFavorites.has(itemId);

  if (wasFavorited) currentFavorites.delete(itemId);
  else currentFavorites.add(itemId);
  refreshFavoriteUI();
  await renderMemberPicksRow(); // reflect the change in 我的最愛/常買推薦 immediately too

  const result = await callMemberFavorites(wasFavorited ? "remove" : "add", itemId);
  if (!result.ok) {
    console.error("[Favorites] toggle failed, reverting", result);
    if (wasFavorited) currentFavorites.add(itemId);
    else currentFavorites.delete(itemId);
    refreshFavoriteUI();
    await renderMemberPicksRow();
    alert(wasFavorited ? "無法移除我的最愛，請稍後再試" : "無法加入我的最愛，請稍後再試");
  }
}

// ---- member-favorites Edge Function ----
// The member's user id is taken server-side from the verified LIFF ID
// token — this never sends one. Same { ok, code, ... } result shape as
// every other callEdgeFunction() call.
async function callMemberFavorites(action, itemId) {
  const idToken = currentIdToken();
  if (!idToken) return { ok: false, code: "auth_invalid", error: "No LIFF ID token" };
  const payload = { id_token: idToken, action };
  if (itemId) payload.item_id = itemId;
  return callEdgeFunction("member-favorites", payload);
}

// Set when the favourites list couldn't be loaded at login; the stars
// and the 我的最愛/常買推薦 row stay hidden until the next login.
let favoritesUnavailable = false;

// Stars (and the picks row) only for a logged-in member whose
// favourites actually loaded. Guests never see them — or trigger calls.
function favoritesUsable() {
  return Boolean(currentMember.userId) && !favoritesUnavailable;
}

// Exactly one of 我的最愛 (any favourites exist) / 常買推薦 (zero
// favourites, some order history) / hidden (neither) at a time.
// currentFavorites is always trusted as already current (loadMemberPicks()/
// toggleFavorite() both keep it so); frequentlyBoughtItemIds is instead
// fetched lazily right here, the first time it's actually needed —
// unfavouriting someone's last item re-enters this same "zero
// favourites" branch without going through loadMemberPicks() again, so
// the fetch has to live here, not there, or that path would wrongly
// find frequentlyBoughtItemIds still null and hide the row instead of
// falling back to it. Once fetched, it's cached until the next login
// (see loadMemberPicks() resetting it to null) — re-favouriting
// something and unfavouriting it again this same session reuses the
// cached value rather than re-fetching.
async function renderMemberPicksRow() {
  const wrap = document.getElementById("member-picks-wrap");
  const titleEl = document.getElementById("member-picks-title");
  const row = document.getElementById("member-picks-row");

  if (!favoritesUsable()) {
    wrap.hidden = true;
    row.innerHTML = "";
    return;
  }

  if (currentFavorites.size === 0 && frequentlyBoughtItemIds === null) {
    // Any failure → [] → the row simply hides (nothing to suggest).
    const result = await fetchMemberOrders();
    if (!result.ok) console.error("[Favorites] member-orders failed — hiding 常買推薦", result);
    frequentlyBoughtItemIds = result.ok && Array.isArray(result.frequent_item_ids) ? result.frequent_item_ids : [];
  }

  const itemIds = currentFavorites.size > 0 ? [...currentFavorites] : frequentlyBoughtItemIds;
  const items = itemIds.map(findItem).filter(Boolean); // filter(Boolean): a favourited/ordered id no longer in MENU shouldn't render a broken card

  if (items.length === 0) {
    wrap.hidden = true;
    row.innerHTML = "";
    return;
  }

  titleEl.textContent = currentFavorites.size > 0 ? "我的最愛" : "常買推薦";
  row.innerHTML = "";
  items.forEach((item) => row.appendChild(buildPopularCard(item)));
  wrap.hidden = false;
}

// ------------------------------------------------------------
// Weekday Stamp Card — spend NT$85+ each of Mon-Thu, redeem one free
// drink (capped at rules.stamp.freeDrinkCap, NT$35) on Friday. All of the actual unlock/redeemed
// logic lives server-side (get-stamp-progress / place-order) —
// this section only ever displays what those returned and re-derives
// the client-side "is it Friday, is there a drink in the cart to
// redeem against" questions needed to decide what to show/send, never
// the security-relevant unlocked/redeemed decision itself.
// ------------------------------------------------------------

// Shop-wide 集點活動 switch (shop-settings Edge Function; staff change it
// on the staff page). Starts false and only turns true once the server
// says so, so nothing about stamps can flash up while loading, and a
// failed first read leaves them hidden. The server enforces it anyway.
let stampsEnabled = false;
let stampSettingReady = Promise.resolve();

// Reads the rest of shop-settings too (setOrderingSettings()). A failed read keeps the
// last known state.
async function loadStampSetting() {
  const result = await callEdgeFunction("shop-settings", {});
  if (result.ok) setOrderingSettings(result);
  if (result.ok && typeof result.stamps_enabled === "boolean") setStampsEnabled(result.stamps_enabled);
  else console.warn("[Stamp] could not read shop-settings — keeping", stampsEnabled, result);
}

function setStampsEnabled(enabled) {
  if (enabled === stampsEnabled) return;
  stampsEnabled = enabled;
  if (!enabled) stampProgress = null;
  document.getElementById("header-stamp-widget").hidden = !(enabled && currentMember.userId);
  renderAllBenefitRows();
  refreshStampWidgetUI();
  // Mid-submit, the place-order response decides what the customer is told.
  if (!orderSubmitting) sheetDiscountChanged();
}

// Result of the one get-stamp-progress call made at login (see
// loadStampProgress()) — { days:[mon,tue,wed,thu], unlocked, redeemed,
// weekStart } or null (guest, not yet loaded, or the call failed).
// Deliberately not re-fetched per checkout-sheet open, unlike Stored
// Value's balance — a day's qualifying-spend state and this week's
// redemption don't meaningfully change within one session the way a
// balance can.
let stampProgress = null;

// Today's day-of-week per Asia/Taipei, independent of the visitor's
// own device timezone — matches how the backend (get-stamp-progress /
// place-order, see _shared/taipeiWeek.ts) decides "is it
// Friday", so the client's banner/redemption attempt can't disagree
// with what the server will actually accept.
function isTaipeiFriday() {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", weekday: "short" }).format(new Date());
  return weekday === "Fri";
}

function findItemCategory(itemId) {
  for (const cat of MENU) {
    if (cat.items.some((i) => i.id === itemId)) return cat.category;
  }
  return null;
}

// The same short name place-order saves with the order.
function findItemShortCategory(itemId) {
  const cat = MENU.find((c) => c.items.some((i) => i.id === itemId));
  return cat ? cat.short || cat.category : null;
}

// The drink line (menu.json rules.stamp.drinkCategory, i.e. 飲品) the
// free-drink redemption would apply to, if any —
// picks the most expensive one when more than one is in the cart
// (maximizes the discount; nothing in the spec says to prefer
// otherwise). null if the cart has no drink at all.
function findDrinkForStampRedemption() {
  let best = null;
  Object.values(cart).forEach((line) => {
    if (findItemCategory(line.itemId) !== MENU_RULES.stamp.drinkCategory) return;
    const item = findItem(line.itemId);
    if (!item) return;
    const unitPrice = lineUnitPrice(item, line.selection);
    if (!best || unitPrice > best.unitPrice) {
      best = { itemId: line.itemId, unitPrice };
    }
  });
  return best;
}

// Whether this checkout COULD redeem the weekly free drink right now —
// purely a client-side UI decision (show the banner, attempt the
// request). place-order re-derives unlocked/redeemed/is-it-Friday
// itself from the database regardless — this is never trusted as the
// actual security check.
function stampRedemptionEligible() {
  return Boolean(
    stampsEnabled && currentMember.userId && stampProgress && stampProgress.unlocked && !stampProgress.redeemed && isTaipeiFriday() &&
      !stampRedemptionBlocked
  );
}

// Set when place-order refuses a redemption (not_friday / not_unlocked /
// already_redeemed / no_drink), for the rest of this page session — so
// the retry goes through at full price instead of asking again and
// looping on e.g. a device clock that disagrees with the server's
// Taipei date.
let stampRedemptionBlocked = false;

// Single source for "how much would the free-drink redemption take off
// this order right now" — called identically by openSheet()'s live
// preview and submitOrder()'s actual redemption, so the number shown
// at checkout can never drift from the number actually charged.
// Returns null whenever there's nothing to redeem (not eligible, or no
// drink in the cart to apply it to).
function computeStampDiscount() {
  if (!stampRedemptionEligible()) return null;
  const drink = findDrinkForStampRedemption();
  if (!drink) return null;
  return { itemId: drink.itemId, discount: Math.min(drink.unitPrice, MENU_RULES.stamp.freeDrinkCap) };
}

// Called once right after login resolves (syncLoggedInProfile()), and
// again later by refreshStampProgressIfMember() (a Taipei date change,
// or the page becoming visible again — see startBackgroundChecks()).
// Every call site already knows we're a logged-in member, so a failed/
// unreachable call here is always "couldn't get a fresh answer right
// now", never "not a member" — it KEEPS the last successfully-loaded
// stampProgress rather than wiping it to null, so a transient hiccup
// (e.g. liff.getIDToken() briefly failing right after the page resumes
// from being backgrounded) can't reset the header's 5-circle widget
// back to blank/all-dashed after it already showed real progress. Only
// the very first call this session, before anything has ever loaded
// successfully, can still leave stampProgress null — exactly the state
// stampRedemptionEligible() already treats like "not unlocked", so a
// fetch hiccup on that very first load still just means no banner
// shown, never a false unlock.
async function loadStampProgress() {
  await stampSettingReady;
  if (!stampsEnabled) return;
  const idToken = currentIdToken();
  if (idToken) {
    const result = await callEdgeFunction("get-stamp-progress", { id_token: idToken });
    if (result.ok && result.enabled === false) setStampsEnabled(false); // switched off since the page loaded
    else if (result.ok) stampProgress = result;
    else console.error("[Stamp] get-stamp-progress failed — keeping last known progress", result);
  } else {
    console.warn("[Stamp] no usable LIFF ID token — keeping last known progress");
  }
  refreshStampWidgetUI();
}

// Updates every rendered 5-circle widget (there may be more than one —
// #benefits-card and #checkout-auth-dialog both render one via
// renderBenefitRows(), same as favourites' stars appearing in more
// than one place) to match stampProgress. Guests/not-yet-loaded show
// the widget in its default all-dashed state, same division of labour
// as refreshFavoriteUI(): the build*() functions render a static
// structure, this function is the only place fill state ever changes.
function refreshStampWidgetUI() {
  const days = stampProgress ? stampProgress.days : [false, false, false, false];
  const unlocked = Boolean(stampProgress && stampProgress.unlocked);

  document.querySelectorAll(".stamp-circle[data-day]").forEach((circle) => {
    const isFilled = Boolean(days[Number(circle.dataset.day)]);
    circle.classList.toggle("filled", isFilled);
  });
  document.querySelectorAll(".stamp-circle-fri").forEach((circle) => {
    circle.classList.toggle("unlocked", unlocked);
  });

  // #benefits-login only makes sense for a not-yet-logged-in visitor —
  // reusing #benefits-card for a logged-in member (opened by tapping
  // #header-stamp-widget, see wireUpUI()) would otherwise show a
  // redundant "connect with LINE" button to someone already connected.
  document.getElementById("benefits-login").hidden = Boolean(currentMember.userId);
}

// ------------------------------------------------------------
// Order history — member-only, reached via #member-menu-order-history
// (member-menu popover). Read-only: no reorder/re-add-to-cart action.
// Fetched fresh on every open rather than cached like stampProgress/
// currentFavorites — unlike those, there's no other event in this page
// session that would need to keep it in sync, so there's nothing
// gained by holding onto it between opens.
// ------------------------------------------------------------

// "9月7日 上午1:53" style — Asia/Taipei explicitly, matching the
// Weekday Stamp Card's own timezone handling, not the visitor's device
// timezone (see isTaipeiFriday() above for the same reasoning). Shared
// by order history and the Stored Value transaction history below —
// both are "when did this member-scoped thing happen" timestamps
// wanting the identical format, not two features that happen to look
// alike.
function formatMemberDateTime(isoString) {
  return new Date(isoString).toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// One order's row — name+qty per line (reusing the exact text shape
// staff.js's buildCard() already uses for the same order.items data,
// just without staff.js's own DOM/print concerns), total, the same
// 集點折抵 wording print.js uses when stamp_discount applied, and the
// same 現場付款/已用儲值支付 wording the printed receipt uses (this is
// a record of what happened, so the retrospective receipt wording fits
// better here than checkout's forward-looking "使用儲值支付").
function buildOrderHistoryItem(order) {
  const item = document.createElement("div");
  item.className = "order-history-item";

  const header = document.createElement("div");
  header.className = "order-history-item-header";
  header.innerHTML = `
    <span class="order-history-date">${formatMemberDateTime(order.created_at)}</span>
    <span class="order-history-total">NT$${order.total}</span>
  `;
  item.appendChild(header);

  const lines = document.createElement("div");
  lines.className = "order-history-lines";
  (order.items || []).forEach((line) => {
    const div = document.createElement("div");
    const name = orderLineName(line);
    if (line.modifiers) {
      div.append(`${name}（`);
      appendModifiers(div, line.modifiers);
      div.append(`）x${line.qty}`);
    } else {
      div.textContent = `${name} x${line.qty}`;
    }
    lines.appendChild(div);
  });
  item.appendChild(lines);

  const closedText = { cancelled: "已取消", no_show: "未取餐" }[order.status];
  if (closedText) {
    const closed = document.createElement("div");
    closed.className = "order-history-discount";
    closed.textContent =
      order.status === "cancelled" && order.payment_method === "stored_value" ? `${closedText}，儲值已退回` : closedText;
    item.appendChild(closed);
  }

  if (order.stamp_discount > 0) {
    const discount = document.createElement("div");
    discount.className = "order-history-discount";
    discount.textContent = `集點折抵 -NT$${order.stamp_discount}`;
    item.appendChild(discount);
  }

  const meta = document.createElement("div");
  meta.className = "order-history-meta";
  meta.textContent = order.payment_method === "stored_value" ? "已用儲值支付" : "現場付款";
  item.appendChild(meta);

  return item;
}

async function openOrderHistorySheet() {
  document.getElementById("order-history-backdrop").hidden = false;
  document.getElementById("order-history-sheet").hidden = false;

  const rows = document.getElementById("order-history-rows");
  rows.innerHTML = `<p class="order-history-empty">載入中…</p>`;

  const result = await fetchMemberOrders();
  if (!result.ok) {
    console.error("[OrderHistory] member-orders failed", result);
    rows.innerHTML =
      result.code === "auth_invalid"
        ? `<p class="order-history-empty">登入已過期，請重新開啟頁面後再試</p>`
        : `<p class="order-history-empty">訂單紀錄載入失敗，請稍後再試</p>`;
    return;
  }
  const orders = result.orders || [];

  if (orders.length === 0) {
    rows.innerHTML = `<p class="order-history-empty">尚無訂單紀錄</p>`;
    return;
  }

  rows.innerHTML = "";
  orders.forEach((order) => rows.appendChild(buildOrderHistoryItem(order)));
}

function closeOrderHistorySheet() {
  document.getElementById("order-history-backdrop").hidden = true;
  document.getElementById("order-history-sheet").hidden = true;
}

// ------------------------------------------------------------
// Stored Value — header balance readout + transaction history.
//
// The balance itself was never actually shown anywhere in this app
// before this section: the "future entries" comment on #member-menu
// (index.html) listed it as something still to come, and the only
// real number a member ever saw was buried inside the checkout
// sheet's payment-method radio label ("使用儲值支付（餘額：NT$X）"),
// which is itself hidden whenever the balance doesn't cover the
// current total — never a general-purpose "what's my balance" view.
// This section is that view: an always-visible header readout (shown
// even at NT$0, unlike checkout's conditional one) plus a dedicated
// transaction history sheet, both reusing the same
// verified-LIFF-ID-token Edge Function pattern as checkout's own
// get-stored-value-balance call.
// ------------------------------------------------------------

// Current member's balance as last fetched, for the header readout —
// { balance:number } once loaded, null for a guest, before the first
// fetch, or if the fetch failed (shown as "NT$—", not a stale/guessed
// number — see refreshBalanceWidgetUI()). Scoped to
// "what's shown in the header right now" and only changes at login or
// after an order actually spends stored value (see submitOrder()).
let currentHeaderBalance = null;

// Called once right after login resolves (syncLoggedInProfile()) — not
// re-fetched on a timer or on visibility, since nothing changes it
// within a session except an order that actually pays with stored
// value, which updates currentHeaderBalance directly instead of
// re-fetching (see submitOrder()). It CAN still be called a second
// time from handlePlaceOrderFailure()'s insufficient_funds case, to
// refresh the header after a failed spend — every call site already
// knows we're a logged-in member, so a failed/unreachable call here
// KEEPS the last successfully-loaded balance rather than wiping it to
// "—", the same reasoning as loadStampProgress() above (a transient
// hiccup, e.g. right after the page resumes from being backgrounded,
// shouldn't make a real NT$0 balance look unknown). Only the very
// first call this session, before anything has ever loaded
// successfully, can still leave currentHeaderBalance null.
async function loadStoredValueBalance() {
  const idToken = currentIdToken();
  if (idToken) {
    const result = await callEdgeFunction("get-stored-value-balance", { id_token: idToken });
    if (result.ok) currentHeaderBalance = result.balance;
    else console.error("[StoredValue] get-stored-value-balance failed — keeping last known balance", result);
  } else {
    console.warn("[StoredValue] no usable LIFF ID token — keeping last known balance");
  }
  refreshBalanceWidgetUI();
}

// Updates the header readout to match currentHeaderBalance — same
// division of labour as refreshStampWidgetUI(): loadStoredValueBalance()
// decides *what* the number is, this only ever renders it. Never having
// loaded (or the very first load failing) shows "NT$—" rather than
// "NT$0", so a real zero balance (a real, known fact) can never be
// confused with "couldn't reach the server" (an unknown one) — but once
// a real value HAS been shown, it stays on screen through any later
// failed refresh; see loadStoredValueBalance()'s own comment.
function refreshBalanceWidgetUI() {
  document.getElementById("header-balance-amount").textContent =
    currentHeaderBalance != null ? `NT$${currentHeaderBalance}` : "NT$—";
}

// 儲值 (credit) vs 折抵/消費 (debit) — 'refund' included even though
// nothing currently inserts that type (see stored_value_transactions'
// type check constraint in README.md) so a future refund flow doesn't
// silently fall back to showing a raw "refund" string.
const TRANSACTION_TYPE_LABELS = {
  topup: "儲值",
  deduction: "折抵/消費",
  refund: "退款",
};

// One transaction row — type + signed amount (amount is already
// signed in the database, e.g. -45 for a deduction, see
// spend_stored_value()/topup_stored_value() in README.md, so this
// never re-derives the sign from `type` itself) + timestamp. No order
// itemization here by design (see get-stored-value-transactions) —
// order history's own sheet already covers what was bought.
function buildTransactionItem(tx) {
  const item = document.createElement("div");
  item.className = "transaction-item";

  const left = document.createElement("div");
  const typeEl = document.createElement("div");
  typeEl.className = "transaction-type";
  typeEl.textContent = TRANSACTION_TYPE_LABELS[tx.type] || tx.type;
  const dateEl = document.createElement("div");
  dateEl.className = "transaction-date";
  dateEl.textContent = formatMemberDateTime(tx.created_at);
  left.appendChild(typeEl);
  left.appendChild(dateEl);

  const amountEl = document.createElement("div");
  const isPositive = tx.amount >= 0;
  amountEl.className = `transaction-amount ${isPositive ? "positive" : "negative"}`;
  // Sign goes before "NT$", not folded into the number itself (e.g.
  // "-NT$45", not "NT$-45") — matches the stamp discount preview's own
  // "-NT$${discount}" formatting elsewhere in this file.
  amountEl.textContent = `${isPositive ? "+" : "-"}NT$${Math.abs(tx.amount)}`;

  item.appendChild(left);
  item.appendChild(amountEl);
  return item;
}

async function openTransactionsSheet() {
  document.getElementById("transactions-backdrop").hidden = false;
  document.getElementById("transactions-sheet").hidden = false;

  const rows = document.getElementById("transactions-rows");
  rows.innerHTML = `<p class="order-history-empty">載入中…</p>`;

  const idToken = currentIdToken();

  const result = idToken
    ? await callEdgeFunction("get-stored-value-transactions", { id_token: idToken })
    : { ok: false, code: "auth_invalid", error: "No usable LIFF ID token" };

  if (!result.ok) {
    console.error("[StoredValue] get-stored-value-transactions failed", result);
    rows.innerHTML =
      result.code === "auth_invalid"
        ? `<p class="order-history-empty">登入已過期，請重新開啟頁面後再試</p>`
        : `<p class="order-history-empty">載入失敗，請稍後再試</p>`;
    return;
  }

  if (result.transactions.length === 0) {
    rows.innerHTML = `<p class="order-history-empty">尚無儲值紀錄</p>`;
    return;
  }

  rows.innerHTML = "";
  result.transactions.forEach((tx) => rows.appendChild(buildTransactionItem(tx)));
}

function closeTransactionsSheet() {
  document.getElementById("transactions-backdrop").hidden = true;
  document.getElementById("transactions-sheet").hidden = true;
}

// Silent membership check — called once from init() at page load.
// liff.isLoggedIn() alone never shows anything (it's a state read, not
// an action), so this is safe to always run: logged in already (e.g.
// LIFF's silent in-client auto-login, or a returning liff.login()
// redirect) shows the badge; anyone else sees the "Become a Member"
// pill instead. Never calls liff.login() itself — see loginWithLine()
// for the only place that does.
async function syncMemberState() {
  try {
    if (!liff.isLoggedIn()) {
      showMemberPill();
      return;
    }
    const profile = await liff.getProfile();
    await syncLoggedInProfile(profile);
  } catch (err) {
    console.error("[Login] syncMemberState failed — showing guest pill", err);
    showMemberPill();
  }
}

// The ONLY place liff.login() is called — exclusively from an explicit
// tap (the benefits card's button, or the checkout dialog's LINE
// button), never automatically. Returns true once currentMember is
// actually populated, meaning the caller can safely proceed attributing
// something to this identity; false otherwise. False covers two very
// different cases the caller must not treat the same as a green light:
// liff.login() navigating away entirely (outside LINE — this page is
// unloading, nothing after this in the current load matters) or a
// genuine failure — either way, the caller should NOT silently fall
// back to guest behavior on the visitor's behalf.
async function loginWithLine() {
  try {
    if (!liff.isLoggedIn()) {
      persistCartForLoginRedirect(); // outside-LINE only — see the comment by LOGIN_REDIRECT_CART_KEY
      liff.login();
      return false; // navigates away (outside LINE) or is mid-flight
    }
    // Already logged in — e.g. LIFF's silent in-client auto-login beat
    // us to it since the pill/dialog was shown. Sync and continue
    // synchronously instead of redirecting for no reason.
    const profile = await liff.getProfile();
    await syncLoggedInProfile(profile);
    return true;
  } catch (err) {
    console.error("[Login] loginWithLine failed", err);
    return false;
  }
}

// Single source for the member-benefit rows shown identically in
// #benefits-card and the checkout auth dialog (#checkout-auth-dialog)
// — edit the copy here, not in index.html, so the two can't drift
// apart. The old "累積點數" (reward points) placeholder caption is gone;
// the Weekday Stamp Card replaced that concept with a real widget
// (buildStampCardRow() below) instead of a placeholder line, so only
// the other two benefits stay as plain {placeholder, caption} rows.
// The Weekday Stamp Card's own 5-circle graphic now lives in the
// header (#header-stamp-widget, next to the member badge — see
// index.html/refreshStampWidgetUI()), not here — this caption is all
// that's left of it in 會員福利, kept as plain text (same shape as the
// other two rows) since a first-time member still needs to learn what
// the header dots mean somewhere, just not via a second copy of the
// graphic itself.
// Shown only while 集點活動 is on (stampsEnabled).
const STAMP_BENEFIT_CAPTION = "週一至週四單日消費滿NT$85，週五即可兌換一杯免費飲品！";
const MEMBER_BENEFIT_CAPTIONS = [
  "儲值餘額，結帳更快速，取餐無縫接軌。",
  "優先顯示最愛餐點，下次點餐更省時！",
];

function renderBenefitRows(container) {
  container.innerHTML = "";
  const captions = stampsEnabled ? [STAMP_BENEFIT_CAPTION, ...MEMBER_BENEFIT_CAPTIONS] : MEMBER_BENEFIT_CAPTIONS;
  captions.forEach((caption) => {
    const row = document.createElement("div");
    row.className = "benefit-row";

    const placeholder = document.createElement("div");
    placeholder.className = "benefit-placeholder";
    placeholder.setAttribute("aria-hidden", "true");

    const captionEl = document.createElement("p");
    captionEl.className = "benefit-caption";
    captionEl.textContent = caption;

    row.appendChild(placeholder);
    row.appendChild(captionEl);
    container.appendChild(row);
  });
}

function renderAllBenefitRows() {
  renderBenefitRows(document.getElementById("benefits-rows"));
  renderBenefitRows(document.getElementById("checkout-benefits-rows"));
}

function openBenefitsCard() {
  document.getElementById("benefits-backdrop").hidden = false;
  document.getElementById("benefits-card").hidden = false;
}

function closeBenefitsCard() {
  document.getElementById("benefits-backdrop").hidden = true;
  document.getElementById("benefits-card").hidden = true;
}

// Resolves once the visitor makes a choice in the checkout auth dialog
// — 'guest', 'line', or null if dismissed without choosing (backdrop
// tap). Listeners are attached/detached fresh per call rather than
// once at load, since this can legitimately run more than once in a
// session (e.g. "Sign in with LINE" fails, they try again).
function askCheckoutAuthChoice() {
  return new Promise((resolve) => {
    const backdrop = document.getElementById("checkout-auth-backdrop");
    const dialog = document.getElementById("checkout-auth-dialog");
    const lineBtn = document.getElementById("checkout-auth-line");
    const guestBtn = document.getElementById("checkout-auth-guest");

    function done(choice) {
      backdrop.hidden = true;
      dialog.hidden = true;
      lineBtn.removeEventListener("click", onLine);
      guestBtn.removeEventListener("click", onGuest);
      backdrop.removeEventListener("click", onDismiss);
      resolve(choice);
    }
    const onLine = () => done("line");
    const onGuest = () => done("guest");
    const onDismiss = () => done(null);

    lineBtn.addEventListener("click", onLine);
    guestBtn.addEventListener("click", onGuest);
    backdrop.addEventListener("click", onDismiss);

    backdrop.hidden = false;
    dialog.hidden = false;
  });
}

async function submitOrder() {
  // Ask only for a currently-anonymous visitor who hasn't already
  // chosen guest checkout this session — everyone else (already
  // logged in, or already chose guest once) skips straight through,
  // exactly as checkout worked before this feature existed.
  if (!currentMember.userId && !guestCheckoutChosen) {
    const choice = await askCheckoutAuthChoice();
    if (choice === "guest") {
      guestCheckoutChosen = true;
    } else if (choice === "line") {
      const ok = await loginWithLine();
      if (!ok) {
        // Don't silently place a guest order they didn't ask for —
        // liff.login() either navigated away entirely (nothing left
        // to do here) or failed outright. They can tap "Send order"
        // again once they're back/ready.
        return;
      }
      // ok === true: currentMember is now populated (a synchronous,
      // already-logged-in-in-client case) — fall through and place
      // the order attributed to them, below.
    } else {
      return; // dismissed without choosing — do nothing
    }
  }

  const selectedSlotIso = document.getElementById("pickup-slot-select").value;
  if (!selectedSlotIso) {
    // Every candidate slot was full or closed when renderPickupSlotSection() last
    // ran — nothing to reserve against.
    alert("目前無可預約的取餐時段，請稍後再試");
    return;
  }

  if (await sheetDiscountChanged()) return;

  // Cart keys in request order, so an error's `line` index (see
  // place-order's pricing errors) maps back to the cart line to remove.
  const lineKeys = Object.keys(cart);
  const note = document.getElementById("order-note").value.trim();

  // Only ever "stored_value" if the option is visible AND enabled — a
  // guest, or a member whose balance doesn't cover the total (option
  // shown disabled), can never end up on it whatever a stale radio state
  // says (see renderPaymentMethodSection()). The server re-checks anyway.
  const paymentSection = document.getElementById("payment-method-section");
  const storedValueRadio = document.getElementById("payment-method-stored-value");
  const paymentMethod =
    !paymentSection.hidden && !storedValueRadio.disabled && storedValueRadio.checked ? "stored_value" : "cash_on_pickup";

  // ONE request: place-order prices every line from menu.json itself,
  // verifies the LINE login, decides the stamp discount, validates the
  // slot and note, then reserves the slot, assigns the order number,
  // spends stored value, records the redemption and inserts the order
  // in a single all-or-nothing transaction. Nothing here is trusted for
  // money — the client only says what's in the cart and what the
  // customer chose.
  const request = {
    menu_version: MENU_VERSION,
    items: lineKeys.map((key) => ({ itemId: cart[key].itemId, qty: cart[key].qty, selection: cart[key].selection })),
    note,
    pickup_slot: selectedSlotIso,
    payment_method: paymentMethod,
    redeem_stamp: Boolean(computeStampDiscount()),
    client_order_id: checkoutOrderId(),
  };
  // rawIdToken(), not currentIdToken() — see rawIdToken()'s own comment:
  // place-order is the server-side judge of whether this token is still
  // good, and an expired one there already gets its own explicit relogin
  // path (auth_invalid below), rather than silently checking out as a guest.
  const idToken = rawIdToken();
  if (idToken) {
    request.id_token = idToken;
  } else if (currentMember.userId) {
    // The page shows them as a member but LINE gave no token. Sent as is,
    // place-order would save this as a guest's order without saying so.
    await handlePlaceOrderFailure({ code: "auth_missing" }, lineKeys);
    return;
  }

  const submitBtn = document.getElementById("submit-order");
  submitBtn.disabled = true;
  submitBtn.textContent = "送出中…";
  orderSubmitting = true;
  document.getElementById("order-network-error").hidden = true;

  try {
    const saved = await callEdgeFunction("place-order", request);
    if (!saved.ok) {
      await handlePlaceOrderFailure(saved, lineKeys);
      return;
    }
    checkoutAttempt = null; // this checkout is done — the next one gets a new id

    // From here on the order exists. Everything shown or sent below
    // comes from the response (server-priced items/total, the slot it
    // actually reserved, the order number), never from the cart.
    const pickupTimeText = `取餐時間：${formatPickupSlotLabel(new Date(saved.pickup_slot))}`;
    applyOrderResultToMemberWidgets(saved);

    try {
      // Also drop a copy into the LINE chat so it's visible there too
      // (optional — remove this block if you'd rather rely on the
      // staff tablet only).
      if (liff.isInClient()) {
        try {
          await liff.sendMessages([buildOrderFlexMessage(saved, note, pickupTimeText)]);
        } catch (err) {
          // The logo must never cost the customer their card.
          console.warn("LIFF sendMessages failed, retrying without the logo:", err);
          await liff.sendMessages([buildOrderFlexMessage(saved, note, pickupTimeText, { withLogo: false })]);
        }
      }
    } catch (err) {
      console.error("LIFF sendMessages failed (order already saved, continuing):", err);
    }

    document.getElementById("confirm-wait").textContent = pickupTimeText;
    document.getElementById("confirm-order-id").textContent = `訂單編號 #${saved.short_id}`;

    closeSheet();
    Object.keys(cart).forEach((id) => delete cart[id]);
    document.getElementById("order-note").value = "";
    updateNoteCount();
    renderMenu();
    updateCartBar();
    document.getElementById("confirm-screen").hidden = false;
  } finally {
    orderSubmitting = false;
    submitBtn.disabled = false;
    submitBtn.textContent = "送出訂單";
  }
}

// ---- Idempotency key for place-order ----
// One uuid per checkout, sent as client_order_id and REUSED for every
// retry of that same checkout — including after a network error where
// the first request may actually have gone through. place-order then
// returns the already-placed order instead of placing (and charging) a
// second one. A new id only when the cart changes (a different
// checkout) or after an order succeeds (checkoutAttempt reset above).
let checkoutAttempt = null; // { id, cartSignature }

function cartSignature() {
  // Line keys encode item + selection (see lineId()); qty completes it.
  return JSON.stringify(Object.keys(cart).sort().map((key) => [key, cart[key].qty]));
}

function checkoutOrderId() {
  const signature = cartSignature();
  if (!checkoutAttempt || checkoutAttempt.cartSignature !== signature) {
    checkoutAttempt = { id: crypto.randomUUID(), cartSignature: signature };
  }
  return checkoutAttempt.id;
}

// ------------------------------------------------------------
// LIFF ID token expiry. liff.isLoggedIn()/liff.getIDToken() don't
// refresh anything on demand — a token can already be expired (or
// about to be) by the time it's used, and every server-side check
// (verifyLineToken.ts) rejects it outright. Decoding `exp` client-side
// (no signature check — this is only a "should we even bother" hint,
// never the real check) lets the app tell that apart from any other
// failure BEFORE making a doomed request, so it can quietly refresh at
// load time (refreshExpiredLoginSilently()) and only ever prompt —
// never auto-redirect — once the page is already in use
// (currentIdToken()'s showReloginPrompt()).
// ------------------------------------------------------------
const ID_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

// No signature/audience check — same reasoning as above. Returns null
// (never "expired") for anything unreadable, so a decode hiccup can
// never be mistaken for an actually-expired token.
function decodeIdTokenExp(idToken) {
  try {
    const base64 = idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const claims = JSON.parse(atob(padded));
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch (err) {
    return null;
  }
}

function isIdTokenExpiring(idToken) {
  const expMs = decodeIdTokenExp(idToken);
  return expMs != null && expMs - Date.now() <= ID_TOKEN_EXPIRY_BUFFER_MS;
}

// Raw LIFF ID token, or null (guest / LIFF unavailable) — no expiry
// awareness at all. The one caller that needs this instead of
// currentIdToken() below is submitOrder(): place-order verifies the
// token server-side regardless, and an expired one there already gets
// its own explicit one-tap relogin (handlePlaceOrderFailure()'s
// auth_invalid case → reloginWithLine()) — silently swapping in "no
// token" here instead would submit a real member's order as an
// anonymous guest, silently losing their stored-value/stamp-card
// attribution, which is worse than just letting the server decide.
function rawIdToken() {
  try {
    return liff.isLoggedIn() ? liff.getIDToken() : null;
  } catch (err) {
    return null;
  }
}

// The LIFF ID token for every OTHER member call in this file, or null
// if there's no login, LIFF is unavailable, OR the token is expired/
// about to expire (isIdTokenExpiring()) — treated the same as "no
// token" so callers skip a doomed network round-trip entirely (each
// already keeps its last known value / returns auth_invalid for a
// null token — see e.g. loadStampProgress()/loadStoredValueBalance()/
// fetchMemberOrders()/callMemberFavorites()) instead of hitting the
// server and getting the same rejection back a slower way. Also
// surfaces the unobtrusive header re-login prompt the first time this
// happens in a session (showReloginPrompt()) — never a redirect, only
// an explicit tap on that prompt calls reloginWithLine(). Self-heals
// (hideReloginPrompt()) if a later call finds a good token again, e.g.
// after LIFF silently refreshed one on its own.
function currentIdToken() {
  const token = rawIdToken();
  if (!token) return null;
  if (isIdTokenExpiring(token)) {
    showReloginPrompt();
    return null;
  }
  hideReloginPrompt();
  return token;
}

// Small unobtrusive header prompt (#relogin-prompt) — shown only when
// a member call skips itself because the token is expiring (see
// currentIdToken() above). Never shown at page load with a stale
// token — refreshExpiredLoginSilently() handles that silently before
// this could ever fire. Tapping it is the only thing that calls
// reloginWithLine() from here; showing it never redirects on its own.
let reloginPromptShown = false;

function showReloginPrompt() {
  if (reloginPromptShown) return;
  reloginPromptShown = true;
  const el = document.getElementById("relogin-prompt");
  if (el) el.hidden = false;
}

function hideReloginPrompt() {
  if (!reloginPromptShown) return;
  reloginPromptShown = false;
  const el = document.getElementById("relogin-prompt");
  if (el) el.hidden = true;
}

// One-time guard against a refresh loop: if a token LIFF hands back
// right after a relogin STILL reads as expiring (a broken device
// clock, a genuine LINE-side outage), retrying forever would hang the
// page in a reload loop. sessionStorage survives the reload this
// triggers but not a real new tab/session, so one stuck tab gives up
// after a single attempt while a fresh visit still gets to try.
const AUTO_RELOGIN_GUARD_KEY = "autoReloginAttempted";

// Called once from init(), right after liff.init() and before the
// silent syncMemberState() check. Returns true if it triggered a
// relogin (a reload/redirect is already under way — the caller should
// stop, nothing else matters on this load) or false if nothing needed
// doing (guest, LIFF unavailable, or the token's still good within
// ID_TOKEN_EXPIRY_BUFFER_MS — confirming a valid token never redirects).
async function refreshExpiredLoginSilently() {
  const idToken = rawIdToken();
  if (!idToken || !isIdTokenExpiring(idToken)) return false;

  let alreadyAttempted;
  try {
    alreadyAttempted = sessionStorage.getItem(AUTO_RELOGIN_GUARD_KEY) === "1";
  } catch (err) {
    return false; // can't guard against a loop — don't risk one
  }
  if (alreadyAttempted) {
    console.warn("[Login] ID token still expiring after one silent relogin this session — leaving it for the header prompt");
    return false;
  }

  try {
    sessionStorage.setItem(AUTO_RELOGIN_GUARD_KEY, "1");
  } catch (err) {
    return false;
  }

  console.log("[Login] ID token expired/expiring at page load — silently refreshing");
  reloginWithLine();
  return true;
}

// After a successful MEMBER order, bring the header widgets up to date
// from the response instead of re-fetching: the stamp snapshot already
// includes this order (today's circle ticks if it reached the
// threshold), and balance_snapshot is the balance after this order (or
// the current balance, for a cash-paying member). Guests have neither.
function applyOrderResultToMemberWidgets(saved) {
  if (saved.stamp_snapshot) {
    stampProgress = {
      ...(stampProgress || {}),
      days: saved.stamp_snapshot.days,
      unlocked: saved.stamp_snapshot.unlocked,
      redeemed: Boolean((stampProgress && stampProgress.redeemed) || saved.stamp_discount > 0),
    };
    refreshStampWidgetUI();
  } else if (saved.member_name) {
    setStampsEnabled(false); // a member order without a snapshot: 集點活動 is off
  }
  if (saved.balance_snapshot != null) {
    currentHeaderBalance = saved.balance_snapshot;
    refreshBalanceWidgetUI();
  }
}

// place-order is all-or-nothing: on ANY error response nothing was
// reserved, charged, redeemed or saved. Every message below says so —
// except "network", where the request may have reached the server and
// succeeded even though no response came back; there the sheet offers
// 重試, which is safe because it reuses the same client_order_id.
const ORDER_NOT_CHARGED = "訂單未送出，未扣款。";

// Request/cart shape problems — the cart no longer matches the menu or
// the server's limits. Clear the offending line when place-order says
// which one (`line`), otherwise ask for a reload.
const CART_VALIDATION_CODES = new Set([
  "empty_order",
  "too_many_lines",
  "invalid_line",
  "invalid_qty",
  "unknown_item",
  "invalid_selection",
  "unknown_group",
  "group_not_on_item",
  "unknown_option",
  "unknown_addon",
  "duplicate_id",
  "thickness_invalid",
  "invalid_request",
  "invalid_input",
]);

async function handlePlaceOrderFailure(result, lineKeys) {
  const code = result.code;
  console.error("[Checkout] place-order failed", result);

  switch (code) {
    case "menu_outdated":
      alert(`菜單已更新，頁面將重新載入。${ORDER_NOT_CHARGED}`);
      // Cart + note survive the reload (lines that no longer exist in
      // the new menu are dropped on restore).
      persistCartForLoginRedirect();
      location.reload();
      return;

    case "slot_full":
      readOrderingSettings(result); // the limit may just have been lowered
      alert(`該取餐時段已額滿，請重新選擇取餐時間。${ORDER_NOT_CHARGED}`);
      await renderPickupSlotSection({ keepSelection: true }); // full slot now disabled; next one auto-selected with a note
      return;

    case "slot_invalid":
      alert(`此取餐時間已無法預約，請重新選擇取餐時間。${ORDER_NOT_CHARGED}`);
      document.getElementById("pickup-slot-note").hidden = true;
      await renderPickupSlotSection(); // fresh list — don't keep a slot the server just refused
      return;

    // Staff closed that day after this page loaded.
    case "closed_day":
      readOrderingSettings(result);
      renderClosedNotice();
      if (getAvailablePickupSlots().length === 0) {
        closeSheet();
        alert(`${orderingPausedText()}${ORDER_NOT_CHARGED}`);
        return;
      }
      alert(`當天休息，請重新選擇取餐時間。${ORDER_NOT_CHARGED}`);
      document.getElementById("pickup-slot-note").hidden = true;
      await renderPickupSlotSection();
      return;

    // Staff closed that pickup time after this page last looked.
    case "closed_slot":
      readOrderingSettings(result);
      renderClosedNotice();
      if (getAvailablePickupSlots().length === 0) {
        closeSheet();
        alert(`${orderingPausedText()}${ORDER_NOT_CHARGED}`);
        return;
      }
      alert(`該取餐時段已暫停接單，請確認新的取餐時間後再送出。${ORDER_NOT_CHARGED}`);
      await renderPickupSlotSection({ keepSelection: true }); // moves to the next open time, with a note
      return;

    case "insufficient_funds":
      alert(`儲值餘額不足，請改用現場付款。${ORDER_NOT_CHARGED}`);
      document.getElementById("payment-method-cash").checked = true;
      loadStoredValueBalance(); // refresh the header readout
      await loadSheetStoredValueBalance(); // …and the sheet's option, now shown disabled (不足)
      await renderSheetCart();
      return;

    case "already_redeemed":
    case "not_unlocked":
    case "not_friday":
    case "no_drink": {
      const reason = {
        already_redeemed: "本週免費飲品已兌換過",
        not_unlocked: "本週集點尚未完成",
        not_friday: "免費飲品僅限週五兌換",
        no_drink: "購物車中沒有可兌換的飲品",
      }[code];
      alert(`${reason}，將改以原價計算，請確認金額後再送出。${ORDER_NOT_CHARGED}`);
      stampRedemptionBlocked = true;
      if (code === "already_redeemed" && stampProgress) stampProgress.redeemed = true;
      refreshStampWidgetUI();
      await renderSheetCart(); // discount row gone, total back to full price
      return;
    }

    // 集點活動 was switched off (or can't be checked) after this page
    // showed the discount. Nothing was placed: show the full price first.
    case "stamps_disabled":
      setStampsEnabled(false);
      await renderSheetCart();
      alert(`集點活動目前未開放，將改以原價計算，請確認金額及付款方式後再送出。${ORDER_NOT_CHARGED}`);
      return;

    case "guest_not_allowed":
      alert(`使用${stampsEnabled ? "儲值或集點" : "儲值"}需先登入LINE會員。${ORDER_NOT_CHARGED}`);
      openBenefitsCard();
      return;

    case "auth_invalid":
      if (confirm(`LINE登入已過期，請重新登入。${ORDER_NOT_CHARGED}\n\n要現在重新登入嗎？`)) {
        reloginWithLine();
      }
      return;

    // Raised by submitOrder() itself, before anything is sent. Logging out
    // is the way on for someone LINE keeps giving no token.
    case "auth_missing":
      if (confirm(`無法確認您的LINE登入，這次未送出訂單。\n\n要現在重新登入嗎？\n\n若仍無法送出，請點右上角頭像登出，再以訪客身份下單。`)) {
        reloginWithLine();
      }
      return;

    case "auth_unavailable":
      alert(`LINE連線忙碌中，請稍後再試。${ORDER_NOT_CHARGED}`);
      return;

    case "note_too_long":
      alert(`備註最多${NOTE_MAX_CHARS}字，請縮短後再送出。${ORDER_NOT_CHARGED}`);
      document.getElementById("order-note").focus();
      return;

    // A line without its 冰/熱, 辣度… (the page doesn't let one be added).
    case "choice_required": {
      const key = lineKeys[result.line];
      const item = cart[key] && findItem(cart[key].itemId);
      if (!item) {
        alert(`購物車內容需要更新，請重新整理頁面後再試。${ORDER_NOT_CHARGED}`);
        return;
      }
      const groupId = missingRequiredGroup(item, cart[key].selection);
      const prompt = groupId ? modifierGroups[groupId].prompt : "請選擇餐點選項";
      delete cart[key];
      updateCartBar();
      await renderSheetCart();
      alert(`「${item.name}」${prompt}。已先從購物車移除，請重新加入。${ORDER_NOT_CHARGED}`);
      return;
    }

    case "network":
      // The request may have been processed before the connection
      // dropped — but a retry is SAFE: it reuses this checkout's
      // client_order_id (see checkoutOrderId()), so place-order returns
      // the already-placed order instead of placing a second one.
      document.getElementById("order-network-error").hidden = false;
      return;
  }

  if (CART_VALIDATION_CODES.has(code)) {
    const key = Number.isInteger(result.line) ? lineKeys[result.line] : null;
    if (key && cart[key]) {
      delete cart[key];
      updateCartBar();
      await renderSheetCart();
      alert(`購物車內容需要更新，已移除一項無法訂購的餐點，請確認後再送出。${ORDER_NOT_CHARGED}`);
    } else {
      alert(`購物車內容需要更新，請重新整理頁面後再試。${ORDER_NOT_CHARGED}`);
    }
    return;
  }

  alert(`送出失敗，請稍後再試。${ORDER_NOT_CHARGED}`);
}

// Logs out and back in for a fresh ID token, keeping the cart and note
// across whatever that takes. Inside LINE, liff.init() logs back in
// automatically on reload; outside LINE, liff.login() redirects to
// LINE's login page. Three call sites, none of them automatic except
// the first: place-order's auth_invalid failure (behind a confirm()
// dialog, above), the header's #relogin-prompt tap (wireUpUI()), and
// refreshExpiredLoginSilently() at page load (the one place this runs
// without the visitor tapping anything first — see its own comment for
// why that's still safe).
function reloginWithLine() {
  persistCartForLoginRedirect();
  try {
    liff.logout();
  } catch (err) {
    console.error("[Login] liff.logout() failed", err);
  }
  if (liff.isInClient()) {
    location.reload();
  } else {
    liff.login();
  }
}

function wireUpUI() {
  wireSearchInput();
  setUpLineOnly();

  document.getElementById("cart-bar").addEventListener("click", openSheet);
  document.getElementById("close-sheet").addEventListener("click", closeSheet);
  document.getElementById("sheet-backdrop").addEventListener("click", closeSheet);
  document.getElementById("submit-order").addEventListener("click", submitOrder);
  document.getElementById("order-note").addEventListener("input", updateNoteCount);
  document.getElementById("pickup-slot-select").addEventListener("change", () => {
    document.getElementById("pickup-slot-note").hidden = true; // the customer chose for themselves
  });
  document.getElementById("confirm-close").addEventListener("click", () => {
    document.getElementById("confirm-screen").hidden = true;
    if (liff.isInClient()) liff.closeWindow();
    else maybeReloadForUpdate();
  });
  document.getElementById("order-retry-btn").addEventListener("click", submitOrder); // same cart → same client_order_id

  document.getElementById("options-backdrop").addEventListener("click", closeOptionsSheet);
  document.getElementById("options-cancel").addEventListener("click", closeOptionsSheet);
  document.getElementById("options-add").addEventListener("click", confirmAddOptions);
  document.getElementById("options-qty-decrement").addEventListener("click", () => {
    currentOptionsQty = Math.max(1, currentOptionsQty - 1);
    updateOptionsSubtotal();
  });
  document.getElementById("options-qty-increment").addEventListener("click", () => {
    currentOptionsQty += 1;
    updateOptionsSubtotal();
  });

  document.getElementById("member-pill").addEventListener("click", openBenefitsCard);
  document.getElementById("relogin-prompt").addEventListener("click", reloginWithLine); // the only explicit tap that triggers this mid-session — see currentIdToken()/showReloginPrompt()
  document.getElementById("benefits-close").addEventListener("click", closeBenefitsCard); // X: zero side effects, reopenable via the pill anytime
  document.getElementById("benefits-backdrop").addEventListener("click", closeBenefitsCard);
  document.getElementById("benefits-login").addEventListener("click", async () => {
    await loginWithLine();
    closeBenefitsCard(); // closes either way — on success the badge already replaced the pill underneath
  });

  document.getElementById("member-badge").addEventListener("click", toggleMemberMenu);
  document.getElementById("member-menu-backdrop").addEventListener("click", closeMemberMenu);
  document.getElementById("member-menu-logout").addEventListener("click", handleLogout);
  document.getElementById("header-stamp-widget").addEventListener("click", openBenefitsCard); // the shared 會員福利 explainer (集點/儲值/我的最愛 captions) — not purely inert
  document.getElementById("member-menu-order-history").addEventListener("click", () => {
    closeMemberMenu();
    openOrderHistorySheet();
  });
  document.getElementById("order-history-close").addEventListener("click", closeOrderHistorySheet);
  document.getElementById("order-history-backdrop").addEventListener("click", closeOrderHistorySheet);
  document.getElementById("header-balance-widget").addEventListener("click", openTransactionsSheet); // same 儲值紀錄 view the member-menu entry opens — not purely inert
  document.getElementById("member-menu-transactions").addEventListener("click", () => {
    closeMemberMenu();
    openTransactionsSheet();
  });
  document.getElementById("transactions-close").addEventListener("click", closeTransactionsSheet);
  document.getElementById("transactions-backdrop").addEventListener("click", closeTransactionsSheet);
}

// ------------------------------------------------------------
// Self-update after a deploy. The app can sit open for days (installed
// to the home screen, or a long-lived LINE window), still running the
// JS it loaded — so it polls /version.json (the Worker's deploy id,
// which changes on EVERY `wrangler deploy`, see worker.js) every few
// minutes and whenever the page becomes visible again. When it
// changes, the page reloads — but only at a safe moment: never while
// the checkout sheet, options sheet, login-or-guest dialog or
// confirmation screen is open, or while an order is being submitted.
// A pending update is applied as soon as those close. The cart and note
// are saved first and restored after the reload (same mechanism as
// the LINE login redirect).
//
// /version.json doesn't exist under `npx serve` (no Worker locally), so
// local dev simply never reloads.
// ------------------------------------------------------------
const APP_UPDATE_CHECK_MS = 5 * 60 * 1000;
let appVersionBaseline = null; // the deploy id this page loaded under
let appUpdatePending = false;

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
  const open = (id) => !document.getElementById(id).hidden;
  return (
    !orderSubmitting &&
    !open("checkout-sheet") &&
    !open("options-sheet") &&
    !open("checkout-auth-dialog") &&
    !open("confirm-screen")
  );
}

function maybeReloadForUpdate() {
  if (!appUpdatePending || !isSafeToReloadForUpdate()) return;
  persistCartForLoginRedirect(); // cart + note survive the reload
  location.reload();
}

// ------------------------------------------------------------
// Header stamp circles across midnight. stampProgress is fetched at
// login; a page left open past midnight (Asia/Taipei) — or past Sunday
// into a new stamp week — would keep showing yesterday's/last week's
// circles. Re-fetch when the Taipei date changes, and whenever the page
// becomes visible again (throttled).
// ------------------------------------------------------------
const STAMP_VISIBLE_REFRESH_MIN_MS = 60 * 1000;
let stampDateKey = null;
let stampLastRefreshAt = 0;

function taipeiDateKey(now = Date.now()) {
  return new Date(now + PICKUP_TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

async function refreshStampProgressIfMember(reason) {
  stampLastRefreshAt = Date.now();
  stampSettingReady = loadStampSetting(); // staff may have switched 集點活動 meanwhile
  if (!currentMember.userId) return;
  console.log(`[Stamp] refreshing progress (${reason})`);
  await loadStampProgress();
}

function checkStampDateChange() {
  renderClosedNotice(); // today's last slot or midnight may have passed
  const key = taipeiDateKey();
  if (stampDateKey !== null && key !== stampDateKey) {
    stampDateKey = key;
    refreshStampProgressIfMember("Taipei date changed");
    return;
  }
  stampDateKey = key;
}

function startBackgroundChecks() {
  stampDateKey = taipeiDateKey();
  checkForAppUpdate(); // records the baseline deploy id
  setInterval(checkForAppUpdate, APP_UPDATE_CHECK_MS);
  setInterval(checkStampDateChange, 60 * 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    checkForAppUpdate();
    checkStampDateChange();
    if (Date.now() - stampLastRefreshAt >= STAMP_VISIBLE_REFRESH_MIN_MS) {
      refreshStampProgressIfMember("page visible again");
    }
  });
}

async function init() {
  try {
    await loadMenu();
  } catch (err) {
    // Nothing on this page works without the menu (prices, options,
    // pickup slots) — show the error and stop here. A persisted
    // login-redirect cart is left in sessionStorage untouched, so a
    // reload that does load the menu can still restore it.
    console.error("[Menu] failed to load menu.json", err);
    showMenuLoadError();
    return;
  }

  restoreCartAfterLoginRedirect(); // after loadMenu() (validates lines against it), before the first render, so restored quantities show immediately, not after a flash of empty
  wireUpUI();
  renderMenu();
  updateCartBar(); // renderMenu() doesn't touch the cart bar itself — reflect a restored cart's count/total right away
  renderAllBenefitRows();
  stampSettingReady = loadStampSetting(); // not awaited: ordering never waits for it

  try {
    await liff.init({ liffId: LIFF_ID });
  } catch (err) {
    console.error("LIFF init failed", err);
    // Menu still works for browser testing even if LIFF can't init
  }

  // Before the silent membership check: if the existing token is
  // already expired/about to expire, refresh it now (reload/redirect)
  // rather than let syncMemberState() show a badge backed by a token
  // every member call will immediately reject. Returns true only when
  // it actually triggered that reload/redirect — nothing after this
  // load matters then, so stop here.
  if (await refreshExpiredLoginSilently()) return;

  await syncMemberState(); // silent check only — see loginWithLine() for the only place login is actually triggered
  startBackgroundChecks(); // deploy-marker polling + stamp-circle refresh across midnight
}

init();