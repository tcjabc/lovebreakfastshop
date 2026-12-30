// ============================================================
// SUPABASE CONFIG
// Fill these in after creating a free project at supabase.com
// (see README.md → "Step 6: Set up Supabase")
// ============================================================

const SUPABASE_URL = "https://jqfimztzvlckwjkrqonh.supabase.co"; // e.g. https://xxxx.supabase.co
const SUPABASE_ANON_KEY = "sb_publishable_jy24Bn15qO8O2ZsWOBdyxw_W8bxBZ8L";

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// How an order line's name is shown everywhere: 吐司｜招牌肉排蛋. Names
// repeat across categories. Older orders have no category saved.
function orderLineName(line) {
  return line.category ? `${line.category}｜${line.name}` : line.name;
}

// 熱 and 冰 are coloured wherever an order's options are shown, and only
// those two words: red and blue always mean temperature.
const TEMPERATURES = { 熱: "hot", 冰: "cold" };

// Splits an order line's options text ("熱、+起司") into pieces, each
// marked "hot", "cold" or null. Only a whole option counts, so a word
// that merely contains 熱 or 冰 is never coloured.
function modifierParts(modifiers) {
  return modifiers.split(/(、)/).map((text) => ({ text, temperature: TEMPERATURES[text] || null }));
}

// Adds that text to an element, with .temp-hot / .temp-cold on the words.
function appendModifiers(el, modifiers) {
  modifierParts(modifiers).forEach(({ text, temperature }) => {
    if (!temperature) return el.append(text);
    const span = document.createElement("span");
    span.className = `temp-${temperature}`;
    span.textContent = text;
    el.append(span);
  });
}

// The customer app's ONLY direct table access through this client is
// the pickup_slots availability read in app.js (getPickupSlotTakenCounts()).
// Members, orders and favourites all go through LIFF-verified Edge
// Functions (upsert-member, member-orders, member-favorites, place-order);
// the staff dashboard uses its own signed-in client (staff.js).
