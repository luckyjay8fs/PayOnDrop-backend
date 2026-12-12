import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getBackendEnv } from "../config/env.js";

let cachedServiceRoleClient: SupabaseClient | null = null;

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

export function createServiceRoleClient(): SupabaseClient {
  if (cachedServiceRoleClient) {
    return cachedServiceRoleClient;
  }
  const {
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    isSupabaseConfigured,
  } = getBackendEnv();
  if (!isSupabaseConfigured) {
    throw new Error("Supabase is not configured.");
  }
  cachedServiceRoleClient = createClient(
    supabaseUrl,
    supabaseServiceRoleKey || supabaseAnonKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    }
  );
  return cachedServiceRoleClient;
}
