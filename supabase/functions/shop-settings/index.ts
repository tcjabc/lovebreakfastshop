// ============================================================
// shop-settings
//
// The shop-wide switch for the Weekday Stamp Card (集點). Anyone may read
// whether it's on (the customer page needs that before login); changing
// it needs the staff PIN. Nothing else in shop_settings is ever returned.
//
// Read:     POST {}
// Change:   POST { pin, stamps_enabled: boolean }
//           The wanted state, not "toggle", so a repeated tap or a second
//           device can't flip it back. Switching ON when it's already on
//           keeps the original stamps_enabled_at.
// Success:  200 { ok: true, stamps_enabled }
// Failure:  400 { ok: false, code: "invalid_input", error }
//           401 { ok: false, code: "invalid_pin", error }
//           500 { ok: false, code: "db_error", error }
// ============================================================

import { verifyStaffPin } from "../_shared/verifyStaffPin.ts";
import { getServiceClient } from "../_shared/supabaseServiceClient.ts";
import { readShopSettings } from "../_shared/shopSettings.ts";
import { corsHeaders } from "../_shared/cors.ts";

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
    if ("stamps_enabled" in body || "pin" in body) {
      if (typeof body.pin !== "string" || !verifyStaffPin(body.pin)) {
        return json({ ok: false, code: "invalid_pin", error: "Incorrect staff PIN" }, 401);
      }
      const wanted = body.stamps_enabled;
      if (typeof wanted !== "boolean") {
        return json({ ok: false, code: "invalid_input", error: "stamps_enabled must be a boolean" }, 400);
      }
      const now = new Date().toISOString();
      const { error } = await getServiceClient()
        .from("shop_settings")
        .update(wanted ? { stamps_enabled: true, stamps_enabled_at: now, updated_at: now } : { stamps_enabled: false, updated_at: now })
        .eq("id", true)
        .eq("stamps_enabled", !wanted); // already in the wanted state → no change
      if (error) throw error;
    }

    // Always answer with what is really saved.
    const { stamps_enabled } = await readShopSettings(getServiceClient());
    return json({ ok: true, stamps_enabled }, 200);
  } catch (err) {
    console.error("[shop-settings] failed", err);
    return json({ ok: false, code: "db_error", error: "Could not read or change the shop settings" }, 500);
  }
});
