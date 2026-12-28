// ============================================================
// shop-settings
//
// Shop-wide settings: the Weekday Stamp Card (集點) switch, the closed days
// (休息日), the closed pickup times and the order limit per pickup time.
// Anyone may read them (the customer page needs them before login).
// Changing one needs the staff PIN, except closing or reopening a pickup
// time: that must be one tap in a rush, so it needs the signed-in staff
// account instead (its access token as the Bearer token).
//
// Read:     POST {}
// Change:   POST { pin, stamps_enabled: boolean }
//           The wanted state, not "toggle", so a repeated tap or a second
//           device can't flip it back. Switching ON when it's already on
//           keeps the original stamps_enabled_at.
//           POST { pin, close_days?: ["YYYY-MM-DD"], open_days?: [...] }
//           Only the dates that change, so two devices can't undo each
//           other. Safe to repeat. close_days: today up to a year ahead.
//           POST { pin, slot_cap: 1–30 }   for every day, until changed
//           POST { close_slots?: [ISO time], open_slots?: [...] }
//           Staff account, no PIN. Same rules as the days: only the times
//           that change, as wanted states. Today's and tomorrow's only.
//           One kind of change per request.
// Success:  200 { ok: true, stamps_enabled, closed_days, closed_slots, slot_cap }
//           closed_days: from today on; null if it couldn't be read.
//           closed_slots: from now on; null if it couldn't be read.
//           slot_cap: null = menu.json's perSlot; left out if it couldn't be read.
// Failure:  400 { ok: false, code: "invalid_input", error }
//           401 { ok: false, code: "invalid_pin" | "not_staff", error }
//           500 { ok: false, code: "db_error", error }
// ============================================================

import { verifyStaffPin } from "../_shared/verifyStaffPin.ts";
import { verifyStaffSession } from "../_shared/verifyStaffSession.ts";
import { getServiceClient } from "../_shared/supabaseServiceClient.ts";
import { loadClosedDays, loadClosedSlots, loadSlotCap, readShopSettings } from "../_shared/shopSettings.ts";
import { getCachedMenu } from "../_shared/menuCache.ts";
import { parseGridSlot } from "../_shared/pickupSlot.ts";
import type { MenuRules } from "../_shared/pricing.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { addDays, isoDateString, taipeiNow } from "../_shared/taipeiWeek.ts";

const MAX_DAYS_PER_CHANGE = 100;
const MAX_DAYS_AHEAD = 366;
const MAX_SLOTS_PER_CHANGE = 200;
const MAX_SLOT_CAP = 30; // same as the check in 11_slot_controls.sql

// Real calendar dates only ("2027-02-30" is refused).
function isDateList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_DAYS_PER_CHANGE &&
    value.every((d) => {
      if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
      const parsed = new Date(`${d}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
    })
  );
}

// Every entry as an exact slot start, or null if any isn't a real one.
function slotList(value: unknown, rules: MenuRules["pickup"]): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_SLOTS_PER_CHANGE) return null;
  const slots = value.map((v) => parseGridSlot(v, rules));
  if (slots.some((s) => s === null)) return null;
  return [...new Set(slots.map((s) => s!.toISOString()))];
}

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ ok: false, code: "invalid_input", error: "POST only" }, 405);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, code: "invalid_input", error: "Body must be JSON" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, code: "invalid_input", error: "Body must be a JSON object" }, 400);
  }

  try {
    const supabase = getServiceClient();
    const changesDays = "close_days" in body || "open_days" in body;
    const changesSlots = "close_slots" in body || "open_slots" in body;
    const changesCap = "slot_cap" in body;
    const changesStamps = "stamps_enabled" in body;
    if (changesSlots) {
      if (!(await verifyStaffSession(supabase, req))) {
        return json({ ok: false, code: "not_staff", error: "Sign in as staff first" }, 401);
      }
    }
    if (changesStamps || "pin" in body || changesDays || changesCap) {
      if (typeof body.pin !== "string" || !verifyStaffPin(body.pin)) {
        return json({ ok: false, code: "invalid_pin", error: "Incorrect staff PIN" }, 401);
      }
    }

    if ([changesDays, changesSlots, changesCap, changesStamps].filter(Boolean).length > 1) {
      return json({ ok: false, code: "invalid_input", error: "One kind of change per request" }, 400);
    }

    if (changesSlots) {
      const rules = (await getCachedMenu()).rules.pickup;
      const closeSlots = slotList(body.close_slots ?? [], rules);
      const openSlots = slotList(body.open_slots ?? [], rules);
      if (!closeSlots || !openSlots || closeSlots.some((s) => openSlots.includes(s))) {
        return json({ ok: false, code: "invalid_input", error: "close_slots / open_slots must be today's or tomorrow's pickup times" }, 400);
      }
      if (closeSlots.length) {
        const { error } = await supabase
          .from("closed_slots")
          .upsert(closeSlots.map((slot) => ({ slot })), { onConflict: "slot", ignoreDuplicates: true });
        if (error) throw error;
      }
      if (openSlots.length) {
        const { error } = await supabase.from("closed_slots").delete().in("slot", openSlots);
        if (error) throw error;
      }
    } else if (changesCap) {
      const cap = body.slot_cap;
      if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > MAX_SLOT_CAP) {
        return json({ ok: false, code: "invalid_input", error: `slot_cap must be a whole number from 1 to ${MAX_SLOT_CAP}` }, 400);
      }
      const { error } = await supabase
        .from("shop_settings")
        .update({ slot_cap: cap, updated_at: new Date().toISOString() })
        .eq("id", true);
      if (error) throw error;
    } else if (changesDays) {
      const closeDays = body.close_days ?? [];
      const openDays = body.open_days ?? [];
      const today = taipeiNow();
      const first = isoDateString(today);
      const last = isoDateString(addDays(today, MAX_DAYS_AHEAD));
      if (
        !isDateList(closeDays) || !isDateList(openDays) ||
        closeDays.some((d) => d < first || d > last || openDays.includes(d))
      ) {
        return json({ ok: false, code: "invalid_input", error: "close_days / open_days must be lists of valid dates" }, 400);
      }
      if (closeDays.length) {
        const { error } = await supabase
          .from("closed_days")
          .upsert([...new Set(closeDays)].map((day) => ({ day })), { onConflict: "day", ignoreDuplicates: true });
        if (error) throw error;
      }
      if (openDays.length) {
        const { error } = await supabase.from("closed_days").delete().in("day", openDays);
        if (error) throw error;
      }
    } else if (changesStamps || "pin" in body) {
      const wanted = body.stamps_enabled;
      if (typeof wanted !== "boolean") {
        return json({ ok: false, code: "invalid_input", error: "stamps_enabled must be a boolean" }, 400);
      }
      const now = new Date().toISOString();
      const { error } = await supabase
        .from("shop_settings")
        .update(wanted ? { stamps_enabled: true, stamps_enabled_at: now, updated_at: now } : { stamps_enabled: false, updated_at: now })
        .eq("id", true)
        .eq("stamps_enabled", !wanted); // already in the wanted state → no change
      if (error) throw error;
    }

    // Always answer with what is really saved.
    const [{ stamps_enabled }, closed_days, closed_slots, slot_cap] = await Promise.all([
      readShopSettings(supabase),
      loadClosedDays(supabase),
      loadClosedSlots(supabase),
      loadSlotCap(supabase),
    ]);
    if (changesDays && !closed_days) throw new Error("closed_days could not be read back");
    if (changesSlots && !closed_slots) throw new Error("closed_slots could not be read back");
    if (changesCap && slot_cap === undefined) throw new Error("slot_cap could not be read back");
    return json({ ok: true, stamps_enabled, closed_days, closed_slots, slot_cap }, 200);
  } catch (err) {
    console.error("[shop-settings] failed", err);
    return json({ ok: false, code: "db_error", error: "Could not read or change the shop settings" }, 500);
  }
});
