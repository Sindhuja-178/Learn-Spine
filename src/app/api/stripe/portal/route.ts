import { NextResponse } from 'next/server';
import { stripe } from '@/lib/stripe';
import { getVerifiedUser, unauthorizedResponse } from '@/lib/server-auth';
import { createServerSupabaseClient } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const verifiedUser = await getVerifiedUser(request);
    if (!verifiedUser) {
      return unauthorizedResponse('Authentication required to open the billing portal.');
    }

    const body = await request.json().catch(() => ({}));
    const { returnUrl } = body;

    const requestOrigin = request.headers.get('origin') || process.env.NEXT_PUBLIC_APP_URL || 'https://learnspine.se';
    const baseUrl = (typeof returnUrl === 'string' && returnUrl.startsWith(requestOrigin)) ? returnUrl : requestOrigin;

    let targetCustomerId = '';

    // 1. Look up customer in Supabase for verified userId
    const serverSupabase = createServerSupabaseClient(verifiedUser.accessToken);
    if (serverSupabase) {
      const { data } = await serverSupabase
        .from('subscriptions')
        .select('stripe_customer_id')
        .eq('user_id', verifiedUser.id)
        .maybeSingle();

      if (data?.stripe_customer_id && data.stripe_customer_id !== 'complimentary_pro') {
        targetCustomerId = data.stripe_customer_id;
      }
    }

    // 2. Fallback: look up customer in Stripe by verified email
    if (!targetCustomerId) {
      const customers = await stripe.customers.list({
        email: verifiedUser.email,
        limit: 1,
      });
      if (customers.data.length > 0) {
        targetCustomerId = customers.data[0].id;
      }
    }

    if (!targetCustomerId) {
      return NextResponse.json({
        success: false,
        error: 'No active Stripe customer found for this account.',
      }, { status: 400 });
    }

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: targetCustomerId,
      return_url: baseUrl,
    });

    return NextResponse.json({
      success: true,
      url: portalSession.url,
    });
  } catch (error: unknown) {
    console.error('[Stripe Portal Error]:', error);
    const message = error instanceof Error ? error.message : 'Failed to create billing portal session.';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
