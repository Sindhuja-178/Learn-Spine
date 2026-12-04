import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createServerSupabaseClient } from './supabase';
import { isComplimentaryProEmail } from './subscription';
import { stripe } from './stripe';

export interface VerifiedUser {
  id: string;
  email: string;
  accessToken: string;
}

export type UserRole = 'guest' | 'free' | 'pro' | 'admin';

export interface UserEntitlement {
  role: UserRole;
  isPro: boolean;
  isAdmin: boolean;
  user: VerifiedUser | null;
}

/**
 * Extracts and cryptographically verifies the Supabase JWT from the Authorization header.
 * Never trusts client-supplied userId or email fields in JSON payloads.
 */
export async function getVerifiedUser(request: Request): Promise<VerifiedUser | null> {
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization');
  if (!authHeader || !authHeader.toLowerCase().startsWith('bearer ')) {
    return null;
  }

  const token = authHeader.slice(7).trim();
  if (!token) return null;

  let supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  supabaseUrl = supabaseUrl.trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
  const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();

  if (!supabaseUrl || !supabaseAnonKey) {
    return null;
  }

  try {
    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await authClient.auth.getUser(token);
    if (error || !data?.user || !data.user.email) {
      return null;
    }

    return {
      id: data.user.id,
      email: data.user.email.trim().toLowerCase(),
      accessToken: token,
    };
  } catch (err) {
    console.warn('[ServerAuth] Token verification failed:', err);
    return null;
  }
}

/**
 * Checks whether an email belongs to an admin account.
 */
export function isAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  const clean = email.trim().toLowerCase();
  const configured = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  if (configured.includes(clean)) return true;
  return isComplimentaryProEmail(clean);
}

/**
 * Resolves the caller's authoritative role & Pro status on the server.
 */
export async function resolveServerEntitlement(user: VerifiedUser | null): Promise<UserEntitlement> {
  if (!user) {
    return { role: 'guest', isPro: false, isAdmin: false, user: null };
  }

  const isAdmin = isAdminEmail(user.email);

  if (isComplimentaryProEmail(user.email)) {
    return {
      role: isAdmin ? 'admin' : 'pro',
      isPro: true,
      isAdmin,
      user,
    };
  }

  // 1. Check Supabase subscriptions table
  const serverSupabase = createServerSupabaseClient(user.accessToken);
  if (serverSupabase) {
    try {
      const { data } = await serverSupabase
        .from('subscriptions')
        .select('status, current_period_end')
        .eq('user_id', user.id)
        .maybeSingle();

      if (data) {
        const isPeriodValid = data.current_period_end
          ? new Date(data.current_period_end).getTime() > Date.now()
          : true;
        const isActive =
          (data.status === 'active' || data.status === 'trialing' || data.status === 'canceling') &&
          isPeriodValid;
        if (isActive) {
          return {
            role: isAdmin ? 'admin' : 'pro',
            isPro: true,
            isAdmin,
            user,
          };
        }
      }
    } catch (err) {
      console.warn('[ServerAuth] Supabase subscription check failed:', err);
    }
  }

  // 2. Fallback: verify active Stripe subscription directly by verified email
  if (process.env.STRIPE_SECRET_KEY) {
    try {
      const customers = await stripe.customers.list({ email: user.email, limit: 5 });
      for (const customer of customers.data) {
        const subs = await stripe.subscriptions.list({ customer: customer.id, limit: 5 });
        const activeSub = subs.data.find((s) => s.status === 'active' || s.status === 'trialing');
        if (activeSub) {
          return {
            role: isAdmin ? 'admin' : 'pro',
            isPro: true,
            isAdmin,
            user,
          };
        }
      }
    } catch (err) {
      console.warn('[ServerAuth] Stripe entitlement fallback failed:', err);
    }
  }

  return {
    role: isAdmin ? 'admin' : 'free',
    isPro: isAdmin,
    isAdmin,
    user,
  };
}

/**
 * Counts how many saved study kits a user currently has in Supabase.
 */
export async function getUserStudyKitCount(user: VerifiedUser): Promise<number> {
  const client = createServerSupabaseClient(user.accessToken);
  if (!client) return 0;
  try {
    const { count, error } = await client
      .from('study_materials')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id);

    if (error) {
      console.warn('[ServerAuth] Could not count user study kits:', error.message);
      return 0;
    }
    return count || 0;
  } catch {
    return 0;
  }
}

export function unauthorizedResponse(message = 'Authentication required. Please sign in to continue.') {
  return NextResponse.json({ success: false, code: 'AUTH_REQUIRED', error: message }, { status: 401 });
}

export function forbiddenResponse(message = 'You do not have permission to perform this action.') {
  return NextResponse.json({ success: false, code: 'FORBIDDEN', error: message }, { status: 403 });
}

