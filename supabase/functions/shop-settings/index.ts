// ============================================================
// shop-settings
//
// Shop-wide settings: the Weekday Stamp Card (集點) switch and the closed
// days (休息日). Anyone may read them (the customer page needs them before
// login); changing one needs the staff PIN. Nothing else is returned.
//
// Read:     POST {}
// Change:   POST { pin, stamps_enabled: boolean }
//           The wanted state, not "toggle", so a repeated tap or a second
//           device can't flip it back. Switching ON when it's already on
//           keeps the original stamps_enabled_at.
//           POST { pin, close_days?: ["YYYY-MM-DD"], open_days?: [...] }
//           Only the dates that change, so two devices can't undo each
//           other. Safe to repeat. close_days: today up to a year ahead.
// Success:  200 { ok: true, stamps_enabled, closed_days }
//           closed_days: from today on; null if it couldn't be read.
// Failure:  400 { ok: false, code: "invalid_input", error }
//           401 { ok: false, code: "invalid_pin", error }
//           500 { ok: false, code: "db_error", error }
// ============================================================

import { verifyStaffPin } from "../_shared/verifyStaffPin.ts";
import { getServiceClient } from "../_shared/supabaseServiceClient.ts";
import { loadClosedDays, readShopSettings } from "../_shared/shopSettings.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { addDays, isoDateString, taipeiNow } from "../_shared/taipeiWeek.ts";

const MAX_DAYS_PER_CHANGE = 100;
const MAX_DAYS_AHEAD = 366;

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
    if ("stamps_enabled" in body || "pin" in body || changesDays) {
      if (typeof body.pin !== "string" || !verifyStaffPin(body.pin)) {
        return json({ ok: false, code: "invalid_pin", error: "Incorrect staff PIN" }, 401);
      }
    }

    if (changesDays) {
      const closeDays = body.close_days ?? [];
      const openDays = body.open_days ?? [];
      const today = taipeiNow();
      const first = isoDateString(today);
      const last = isoDateString(addDays(today, MAX_DAYS_AHEAD));
      if (
        "stamps_enabled" in body || !isDateList(closeDays) || !isDateList(openDays) ||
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
    } else if ("stamps_enabled" in body || "pin" in body) {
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
    const [{ stamps_enabled }, closed_days] = await Promise.all([readShopSettings(supabase), loadClosedDays(supabase)]);
    if (changesDays && !closed_days) throw new Error("closed_days could not be read back");
    return json({ ok: true, stamps_enabled, closed_days }, 200);
  } catch (err) {
    console.error("[shop-settings] failed", err);
    return json({ ok: false, code: "db_error", error: "Could not read or change the shop settings" }, 500);
  }
});
