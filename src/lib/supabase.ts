import { createClient } from "@supabase/supabase-js";
import { getBackendEnv } from "../config/env.js";

export function createSupabaseClient(accessToken?: string) {
  const { supabaseUrl, supabaseAnonKey, isSupabaseConfigured } = getBackendEnv();
  if (!isSupabaseConfigured) {
    throw new Error("Supabase is not configured.");
  }
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: accessToken
      ? { headers: { Authorization: `Bearer ${accessToken}` } }
      : undefined,
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
