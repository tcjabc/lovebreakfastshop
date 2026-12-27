// ============================================================
// verifyStaffSession — is this request from the signed-in staff account?
//
// Supabase Auth checks the access token itself. Same rule as the RLS
// policies on orders (05_staff_policies.sql): any real Auth user is staff,
// because sign-ups are off and customers never use Supabase Auth (they log
// in with LINE). The public key is not a user, so it never passes.
//
// Returns false for a bad token; throws if Auth can't be reached, so an
// outage isn't reported as "signed out".
// ============================================================

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export async function verifyStaffSession(supabase: SupabaseClient, req: Request): Promise<boolean> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data, error } = await supabase.auth.getUser(token);
  if (error) {
    if (error.status && error.status >= 400 && error.status < 500) return false;
    throw error;
  }
  return Boolean(data.user) && !data.user.is_anonymous;
}
