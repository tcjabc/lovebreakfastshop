// ============================================================
// shopSettings — reads the single shop_settings row
// (supabase/sql/08_shop_settings.sql).
//
// loadStampSetting() NEVER throws and never waits long: if the setting
// can't be read, the stamp card counts as OFF. Rewards must never be the
// reason an order fails.
// ============================================================

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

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
