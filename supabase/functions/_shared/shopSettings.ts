// ============================================================
// shopSettings — reads the single shop_settings row
// (supabase/sql/08_shop_settings.sql), the closed days
// (supabase/sql/10_closed_days.sql), and the closed pickup times and order
// limit (supabase/sql/11_slot_controls.sql).
//
// loadStampSetting() NEVER throws and never waits long: if the setting
// can't be read, the stamp card counts as OFF. Rewards must never be the
// reason an order fails.
//
// loadClosedDays(), loadClosedSlots() and loadSlotCap() don't throw either:
// they say "couldn't read it", and callers then keep taking orders.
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

/** Closed pickup times from now on (UTC ISO strings, in order), or null if they can't be read. */
export async function loadClosedSlots(supabase: SupabaseClient): Promise<string[] | null> {
  try {
    const { data, error } = await supabase
      .from("closed_slots")
      .select("slot")
      .gte("slot", new Date().toISOString())
      .order("slot", { ascending: true })
      .abortSignal(AbortSignal.timeout(SETTINGS_TIMEOUT_MS));
    if (error) throw error;
    return (data ?? []).map((row: { slot: string }) => new Date(row.slot).toISOString());
  } catch (err) {
    console.error("[shopSettings] could not read closed_slots — treating every pickup time as open", err);
    return null;
  }
}

/**
 * Orders per pickup time. null = not set, use menu.json's perSlot;
 * undefined = couldn't be read. Its own query, so a missing column can't
 * take the stamp setting down with it.
 */
export async function loadSlotCap(supabase: SupabaseClient): Promise<number | null | undefined> {
  try {
    const { data, error } = await supabase
      .from("shop_settings")
      .select("slot_cap")
      .eq("id", true)
      .abortSignal(AbortSignal.timeout(SETTINGS_TIMEOUT_MS))
      .maybeSingle();
    if (error) throw error;
    return data?.slot_cap ?? null;
  } catch (err) {
    console.error("[shopSettings] could not read slot_cap — using menu.json's limit", err);
    return undefined;
  }
}
