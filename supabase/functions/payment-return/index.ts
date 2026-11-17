// payment-return (T7.4): where the wallet sends the customer's browser back.
// It never trusts the redirect's own parameters: it calls the shared
// payment-verify core (eSewa status check / Khalti lookup with the secret
// key), then redirects to the app's deep link
//   foodrescue://checkout/result?order=…&payment=…&result=…
// which closes the in-app browser session (C-14 takes over).
// The /esewa/<id>/start step serves the self-posting signed eSewa form.
// No JWT: the gateway's redirect carries none (verify_jwt = false).
import { createClient } from 'npm:@supabase/supabase-js@2.119.0';

import { adaptersFromEnv, paymentUrls } from '../_shared/payments/config.ts';
import { esewaFormPage } from '../_shared/payments/esewa.ts';
import { verifyPayment, type PaymentRow } from '../_shared/payments/verify.ts';
import { captureEvent } from '../_shared/sentry.ts';
import { buildInitInput } from '../payment-init/rules.ts';
import { appRedirect, isCancelStep, parseReturnPath } from './rules.ts';

function redirect(location: string) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

Deno.serve(async (req) => {
  const reqUrl = new URL(req.url);
  const path = parseReturnPath(reqUrl.pathname);
  const urls = paymentUrls();
  if (!path) return new Response('Not found', { status: 404 });

  const admin = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    { auth: { persistSession: false } },
  );
  const adapters = adaptersFromEnv();

  if (path.step === 'start') {
    const { data } = await admin.rpc('payment_for_verify', { p_payment_id: path.paymentId });
    const p = data as PaymentRow | null;
    if (
      !p ||
      p.provider !== 'esewa' ||
      p.status !== 'initiated' ||
      p.order_status !== 'pending_payment'
    ) {
      return redirect(appRedirect(urls.appReturn, p?.order_id ?? null, path.paymentId, 'closed'));
    }
    const init = await adapters.esewa.init(
      buildInitInput(
        {
          id: p.id,
          order_id: p.order_id,
          provider: 'esewa',
          transaction_uuid: p.transaction_uuid,
          amount: p.amount,
        },
        'Food Rescue',
        urls.returnBase,
        urls.website,
      ),
      fetch,
    );
    if (init.kind !== 'form') return new Response('Bad gateway', { status: 502 });
    return new Response(esewaFormPage(init.action, init.fields), {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const outcome = await verifyPayment(
    {
      rpc: async (fn, args) => {
        const r = await admin.rpc(fn, args);
        return { data: r.data, error: r.error };
      },
      adapters,
      fetchFn: fetch,
      report: (ev) => captureEvent(ev),
    },
    path.paymentId,
  );

  let result: string = outcome.result;
  // The customer cancelled or the wallet sent them to failure_url and the
  // gateway has no completed payment: this attempt failed, the hold stays (C-15).
  if (result === 'pending' && isCancelStep(path, reqUrl.searchParams)) {
    await admin.rpc('fail_payment', {
      p_payment_id: path.paymentId,
      p_raw: { error: 'CANCELLED_AT_GATEWAY', step: path.step },
    });
    result = 'failed';
  }
  return redirect(appRedirect(urls.appReturn, outcome.order_id, path.paymentId, result));
});
