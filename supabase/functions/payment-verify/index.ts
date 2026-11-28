// payment-verify (T7.4): POST { payment_id } -> the shared verify core
// (gateway status check / lookup, amount and id checks, one-transaction
// settle, idempotent on provider_txn_id). Called by the
// check-pending-payments cron (T7.5) with the x-webhook-secret header
// (PAYMENT_VERIFY_SECRET; the same value is in Vault as
// payment_verify_secret). payment-return uses the same core directly.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

import { adaptersFromEnv } from '../_shared/payments/config.ts';
import { verifyPayment } from '../_shared/payments/verify.ts';
import { captureEvent } from '../_shared/sentry.ts';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'VALIDATION_FAILED' });
  const secret = Deno.env.get('PAYMENT_VERIFY_SECRET') ?? '';
  if (!secret || req.headers.get('x-webhook-secret') !== secret) {
    return json(401, { error: 'NOT_AUTHENTICATED' });
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'VALIDATION_FAILED', field: 'body' });
  }
  const paymentId = typeof body.payment_id === 'string' ? body.payment_id : '';
  if (!UUID.test(paymentId)) return json(400, { error: 'VALIDATION_FAILED', field: 'payment_id' });

  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } },
  );
  const outcome = await verifyPayment(
    {
      rpc: async (fn, args) => {
        const r = await admin.rpc(fn, args);
        return { data: r.data, error: r.error };
      },
      adapters: adaptersFromEnv(),
      fetchFn: fetch,
      report: (ev) => captureEvent(ev),
    },
    paymentId.toLowerCase(),
  );
  return json(outcome.result === 'error' ? 502 : 200, outcome);
});
