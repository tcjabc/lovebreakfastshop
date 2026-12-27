// ============================================================
// shopSettings — reads the single shop_settings row
// (supabase/sql/08_shop_settings.sql) and the closed days
// (supabase/sql/10_closed_days.sql).
//
// loadStampSetting() NEVER throws and never waits long: if the setting
// can't be read, the stamp card counts as OFF. Rewards must never be the
// reason an order fails.
//
// loadClosedDays() doesn't throw either: null means "couldn't read them",
// and callers then keep taking orders.
// ============================================================

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { isoDateString, taipeiNow } from "./taipeiWeek.ts";

const SETTINGS_TIMEOUT_MS = 3000;

export interface StampSetting {
  enabled: boolean;
  since: string | null; // when it was switched ON; only later orders count. Always set when enabled.
}

export async function readShopSettings(
  supabase: SupabaseClient
): Promise<{ stamps_enabled: boolean; stamps_enabled_at: string | null }> {
  const { data, error } = await supabase
    .from("shop_settings")
    .select("stamps_enabled, stamps_enabled_at")
    .eq("id", true)
    .abortSignal(AbortSignal.timeout(SETTINGS_TIMEOUT_MS))
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("shop_settings has no row");
  return data;
}

export async function loadStampSetting(supabase: SupabaseClient): Promise<StampSetting> {
  try {
    const row = await readShopSettings(supabase);
    if (row.stamps_enabled === true && row.stamps_enabled_at) return { enabled: true, since: row.stamps_enabled_at };
  } catch (err) {
    console.error("[shopSettings] could not read shop_settings — treating the stamp card as OFF", err);
  }
  return { enabled: false, since: null };
}

/** Closed Taipei dates from today on ("YYYY-MM-DD", in order), or null if they can't be read. */
export async function loadClosedDays(supabase: SupabaseClient): Promise<string[] | null> {
  try {
    const { data, error } = await supabase
      .from("closed_days")
      .select("day")
      .gte("day", isoDateString(taipeiNow()))
      .order("day", { ascending: true })
      .abortSignal(AbortSignal.timeout(SETTINGS_TIMEOUT_MS));
    if (error) throw error;
    return (data ?? []).map((row: { day: string }) => row.day);
  } catch (err) {
    console.error("[shopSettings] could not read closed_days — treating every day as open", err);
    return null;
  }
}
