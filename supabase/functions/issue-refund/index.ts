// issue-refund (T8.3): POST { refund_id }. Called through pg_net for every new
// refund request (cancel_order, vendor_cancel_order, admin refunds, late money)
// with x-webhook-secret = ISSUE_REFUND_SECRET (same value in Vault as
// issue_refund_secret). Khalti refunds go through Khalti's refund API; eSewa
// has none, so those wait in AD-08's manual queue. See core.ts.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

import { KHALTI_URLS } from '../_shared/payments/khalti.ts';
import { captureEvent } from '../_shared/sentry.ts';
import { issueRefund } from './core.ts';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'VALIDATION_FAILED' });
  const secret = Deno.env.get('ISSUE_REFUND_SECRET') ?? '';
  if (!secret || req.headers.get('x-webhook-secret') !== secret) {
    return json(401, { error: 'NOT_AUTHENTICATED' });
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'VALIDATION_FAILED', field: 'body' });
  }
  const refundId = typeof body.refund_id === 'string' ? body.refund_id : '';
  if (!UUID.test(refundId)) return json(400, { error: 'VALIDATION_FAILED', field: 'refund_id' });

  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } },
  );
  const result = await issueRefund(
    {
      rpc: async (fn, args) => {
        const r = await admin.rpc(fn, args);
        return { data: r.data, error: r.error };
      },
      khalti: {
        secretKey: Deno.env.get('KHALTI_SECRET') ?? '',
        baseUrl: Deno.env.get('KHALTI_ENV') === 'live' ? KHALTI_URLS.live : KHALTI_URLS.test,
      },
      fetchFn: fetch,
      report: (ev) => captureEvent(ev),
    },
    refundId.toLowerCase(),
  );
  return json(result === 'error' ? 502 : 200, { refund_id: refundId, result });
});
