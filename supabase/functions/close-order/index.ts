// ============================================================
// close-order — staff mark an order 取消訂單 or 未取餐.
//
// Needs the signed-in staff account (its access token as the Bearer
// token). Cancelling an order paid with stored value moves money, so it
// also needs the staff PIN. All the work happens in close_order()
// (supabase/sql/09_close_order.sql), in one transaction.
//
// Request:  POST { order_id, status: "cancelled" | "no_show", pin? }
// Success:  200 { ok: true, status, refunded, balance }
//           The same request again returns the same answer and never
//           refunds twice.
// Failure:  { ok: false, code, error }
//   400 invalid_input   401 not_staff / invalid_pin   404 order_not_found
//   409 already_closed / too_early   500 server_error
// ============================================================

import { verifyStaffPin } from "../_shared/verifyStaffPin.ts";
import { verifyStaffSession } from "../_shared/verifyStaffSession.ts";
import { getServiceClient } from "../_shared/supabaseServiceClient.ts";
import { corsHeaders } from "../_shared/cors.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RPC_ERRORS: Record<string, { status: number; code: string; error: string }> = {
  LB010: { status: 400, code: "invalid_input", error: "Invalid request" },
  LB020: { status: 404, code: "order_not_found", error: "No such order" },
  LB021: { status: 409, code: "already_closed", error: "The order is already finished or cancelled" },
  LB022: { status: 409, code: "too_early", error: "The order isn't ready, or its pickup time hasn't passed" },
};

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function fail(status: number, code: string, error: string) {
  return json({ ok: false, code, error }, status);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return fail(405, "invalid_input", "POST only");
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail(400, "invalid_input", "Body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "invalid_input", "Body must be a JSON object");
  }

  try {
    const supabase = getServiceClient();
    if (!(await verifyStaffSession(supabase, req))) {
      return fail(401, "not_staff", "Sign in as staff first");
    }

    const { order_id, status, pin } = body;
    if (typeof order_id !== "string" || !UUID_RE.test(order_id) || (status !== "cancelled" && status !== "no_show")) {
      return fail(400, "invalid_input", 'order_id and status ("cancelled" or "no_show") are required');
    }

    if (status === "cancelled") {
      const { data: order, error } = await supabase
        .from("orders")
        .select("payment_method")
        .eq("id", order_id)
        .maybeSingle();
      if (error) throw error;
      if (!order) return fail(404, "order_not_found", "No such order");
      if (order.payment_method === "stored_value" && (typeof pin !== "string" || !verifyStaffPin(pin))) {
        return fail(401, "invalid_pin", "Incorrect staff PIN");
      }
    }

    const { data, error } = await supabase.rpc("close_order", { p_order_id: order_id, p_status: status });
    if (error) {
      const mapped = RPC_ERRORS[error.code ?? ""];
      if (mapped) return fail(mapped.status, mapped.code, mapped.error);
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error("close_order returned no row");
    return json({ ok: true, status: row.status, refunded: row.refunded, balance: row.balance_after }, 200);
  } catch (err) {
    console.error("[close-order] failed", err);
    return fail(500, "server_error", "Could not update the order");
  }
});
