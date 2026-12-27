// ============================================================
// computeStampProgress — the single place "is this member's Weekday
// Stamp Card unlocked, and have they already redeemed this week" gets
// computed. Shared by get-stamp-progress (reports it) and
// redeem-stamp-drink (re-derives it server-side before honoring a
// redemption, never trusting the client's own copy) — deliberately one
// function, not two similar-looking implementations that could drift
// apart on exactly the logic that decides whether a free drink gets
// handed out.
// ============================================================

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { addDays, isoDateString, taipeiDayRangeUtc, taipeiNow, taipeiWeekMonday } from "./taipeiWeek.ts";

export const STAMP_QUALIFYING_SPEND = 85;

export interface StampProgress {
  days: [boolean, boolean, boolean, boolean]; // Mon, Tue, Wed, Thu
  daySpend: [number, number, number, number]; // Mon..Thu order totals so far (NT$) — lets place-order add this order's own total
  unlocked: boolean;
  redeemed: boolean;
  weekStart: string; // "YYYY-MM-DD", the Monday of this week (Taipei)
  todayDayOfWeek: number; // 0=Sun .. 6=Sat, Taipei — Friday is 5
}

// `since`: when the stamp card was switched ON (loadStampSetting()).
// Orders before it don't count, so spending while it was OFF never earns
// a stamp. Callers must check the setting is enabled first.
// Cancelled and uncollected orders don't count either.
export async function computeStampProgress(
  supabase: SupabaseClient,
  userId: string,
  since: string
): Promise<StampProgress> {
  const sinceMs = Date.parse(since);
  const today = taipeiNow();
  const monday = taipeiWeekMonday(today);
  const weekStart = isoDateString(monday);

  const days: boolean[] = [];
  const daySpends: number[] = [];
  for (let i = 0; i < 4; i++) {
    // Mon..Thu
    const day = addDays(monday, i);
    const { startUtc, endUtc } = taipeiDayRangeUtc(day);

    const { data, error } = await supabase
      .from("orders")
      .select("total")
      .eq("user_id", userId)
      .not("status", "in", "(cancelled,no_show)")
      .gte("created_at", Date.parse(startUtc) >= sinceMs ? startUtc : since)
      .lt("created_at", endUtc);
    if (error) throw error;

    const daySpend = (data ?? []).reduce((sum: number, o: { total: number }) => sum + o.total, 0);
    days.push(daySpend >= STAMP_QUALIFYING_SPEND);
    daySpends.push(daySpend);
  }

  const unlocked = days.every(Boolean);

  const { data: redemption, error: redemptionError } = await supabase
    .from("stamp_redemptions")
    .select("user_id")
    .eq("user_id", userId)
    .eq("week_start", weekStart)
    .maybeSingle();
  if (redemptionError) throw redemptionError;

  return {
    days: days as [boolean, boolean, boolean, boolean],
    daySpend: daySpends as [number, number, number, number],
    unlocked,
    redeemed: !!redemption,
    weekStart,
    todayDayOfWeek: today.dayOfWeek,
  };
}
