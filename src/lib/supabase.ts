import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Defensive cleanup of the URL in case it has trailing slashes or /rest/v1/ suffix
let supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
supabaseUrl = supabaseUrl.trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');

const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();

// Defensive client creation to avoid crashes if environment variables are missing
export const supabase = (supabaseUrl && supabaseAnonKey)
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null;

export function isSupabaseConfigured(): boolean {
  return !!supabase;
}

/**
 * Returns Authorization headers with the current Supabase JWT access token if signed in.
 */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  if (!supabase || typeof window === 'undefined') return {};
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.access_token) {
      return { Authorization: `Bearer ${session.access_token}` };
    }
  } catch {
    // Ignore session lookup errors
  }
  return {};
}

/**
 * Creates a request-scoped Supabase client on the server (using service role or user JWT).
 */
export function createServerSupabaseClient(accessToken?: string): SupabaseClient | null {
  if (!supabaseUrl) return null;
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const keyToUse = serviceKey || supabaseAnonKey;
  if (!keyToUse) return null;

  return createClient(supabaseUrl, keyToUse, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    ...(accessToken && !serviceKey
      ? {
          global: {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
        }
      : {}),
  });
}
