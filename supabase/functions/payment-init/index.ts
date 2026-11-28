// payment-init (T7.3): C-13 "Pay". Checks the caller's JWT, then with the
// service role: start_payment creates the payments row "initiated" with
// amount = orders.total (the app's numbers are never read), and the wallet
// adapter prepares the checkout:
//   eSewa: checkout_url opens payment-return/.../start, a page that posts the
//          signed ePay v2 form (HMAC-SHA256, base64) to eSewa.
//   Khalti: initiate is called server-side; checkout_url is Khalti's payment_url.
// Returns { payment_id, order_id, provider, checkout_url, app_return_url }.
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

import { adaptersFromEnv, paymentUrls } from '../_shared/payments/config.ts';
import { captureEvent } from '../_shared/sentry.ts';
import {
  buildInitInput,
  mapDbError,
  parseInitRequest,
  returnUrls,
  type StartedPayment,
} from './rules.ts';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'VALIDATION_FAILED' });

  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return json(401, { error: 'NOT_AUTHENTICATED' });

  const asUser = createClient(url, anonKey, {
    auth: { persistSession: false },
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userError } = await asUser.auth.getUser(
    authHeader.slice('Bearer '.length),
  );
  const user = userData?.user;
  if (userError || !user) return json(401, { error: 'NOT_AUTHENTICATED' });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: 'VALIDATION_FAILED', field: 'body' });
  }
  const parsed = parseInitRequest(body);
  if (!parsed.ok) return json(400, { error: parsed.error, field: parsed.field });

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { data, error } = await admin.rpc('start_payment', {
    p_customer_id: user.id,
    p_order_id: parsed.value.orderId,
    p_provider: parsed.value.provider,
  });
  if (error) {
    const mapped = mapDbError(error.message);
    if (mapped.status === 500) console.error(`[payment-init] ${error.message}`);
    return json(mapped.status, { error: mapped.error, field: error.details ?? undefined });
  }
  const payment = data as StartedPayment;

  const { data: offerRow } = await admin
    .from('orders')
    .select('quantity, offers(title)')
    .eq('id', payment.order_id)
    .single();
  const o = offerRow as { quantity: number; offers: { title: string } | null } | null;
  const orderName = `${o?.offers?.title ?? 'Food Rescue'} x${o?.quantity ?? 1}`;

  const urls = paymentUrls();
  const input = buildInitInput(payment, orderName, urls.returnBase, urls.website);
  const adapter = adaptersFromEnv()[payment.provider];

  try {
    const init = await adapter.init(input, fetch);
    let checkoutUrl: string;
    if (init.kind === 'redirect') {
      const saved = await admin.rpc('set_payment_pidx', {
        p_payment_id: payment.id,
        p_pidx: init.pidx,
      });
      if (saved.error) throw new Error(saved.error.message);
      checkoutUrl = init.url;
    } else {
      // eSewa needs a POSTed form: the browser opens our page that posts it.
      checkoutUrl = returnUrls(urls.returnBase, 'esewa', payment.id).start;
    }
    return json(200, {
      payment_id: payment.id,
      order_id: payment.order_id,
      provider: payment.provider,
      amount: payment.amount,
      checkout_url: checkoutUrl,
      app_return_url: urls.appReturn,
    });
  } catch (e) {
    // The gateway never took it: this attempt failed, the hold stays.
    await admin.rpc('fail_payment', {
      p_payment_id: payment.id,
      p_raw: { error: 'INIT_FAILED', detail: String(e) },
    });
    await captureEvent({
      message: 'payment-init: gateway initiate failed',
      tags: { area: 'payment_verify', provider: payment.provider, result: 'init_failed' },
      extra: { payment_id: payment.id, order_id: payment.order_id, error: String(e) },
    });
    return json(502, { error: 'PAYMENT_NOT_VERIFIED' });
  }
});
