// T7.4 done-when (Deno): success, failure, wrong amount, duplicate callback,
// late callback after hold. The database half (settle_payment) is faked here
// with the same rules; supabase/tests/17_payment_flow.sql runs the real one.
import { assertEquals } from 'jsr:@std/assert@1';

import type { SentryEvent } from '../sentry.ts';
import type { PaymentAdapter, VerifyResult } from './types.ts';
import { verifyPayment, type PaymentRow, type VerifyDeps } from './verify.ts';

const NOW = new Date('2026-11-17T10:00:00Z');

function row(over: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: 'pay-1',
    order_id: 'ord-1',
    provider: 'esewa',
    status: 'initiated',
    transaction_uuid: 'tx-1',
    pidx: null,
    amount: 50000,
    order_total: 50000,
    order_status: 'pending_payment',
    created_at: '2026-11-17T09:58:00Z',
    ...over,
  };
}

function gateway(result: Partial<VerifyResult> | Error): PaymentAdapter {
  const verify = () =>
    result instanceof Error
      ? Promise.reject(result)
      : Promise.resolve({
          status: 'complete',
          amountPaisa: 50000,
          echoedId: 'tx-1',
          providerTxnId: 'REF-1',
          gatewayStatus: 'COMPLETE',
          raw: {},
          ...result,
        } as VerifyResult);
  return { provider: 'esewa', init: () => Promise.reject(new Error('unused')), verify };
}

/** A small stand-in for the database with settle_payment's rules. */
function harness(p: PaymentRow, adapter: PaymentAdapter, opts: { unitsFree?: boolean } = {}) {
  const state = {
    payment: { ...p },
    order: p.order_status,
    ledger: 0,
    refunds: 0,
    txns: new Set<string>(),
  };
  const calls: string[] = [];
  const reports: SentryEvent[] = [];
  const deps: VerifyDeps = {
    now: () => NOW,
    fetchFn: () => Promise.reject(new Error('no network')),
    adapters: { esewa: adapter, khalti: adapter },
    report: (ev) => {
      reports.push(ev);
    },
    rpc: (fn, args) => {
      calls.push(fn);
      if (fn === 'payment_for_verify') {
        return Promise.resolve({
          data: { ...state.payment, order_status: state.order },
          error: null,
        });
      }
      if (fn === 'fail_payment') {
        if (state.payment.status === 'initiated') state.payment.status = 'failed';
        return Promise.resolve({ data: state.payment.status, error: null });
      }
      if (fn === 'settle_payment') {
        const txn = args.p_provider_txn_id as string;
        if (['verified', 'refunded'].includes(state.payment.status)) {
          return Promise.resolve({
            data: { result: 'already', order_status: state.order },
            error: null,
          });
        }
        if (args.p_amount !== state.payment.amount) {
          state.payment.status = 'failed';
          return Promise.resolve({
            data: { result: 'amount_mismatch', order_status: state.order },
            error: null,
          });
        }
        state.payment.status = 'verified';
        state.txns.add(txn);
        let result = 'paid';
        if (state.order === 'expired_hold') result = opts.unitsFree ? 'paid_late' : 'refund_late';
        if (result === 'refund_late') state.refunds++;
        else {
          state.order = 'paid';
          state.ledger++;
        }
        return Promise.resolve({ data: { result, order_status: state.order }, error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected ${fn}` } });
    },
  };
  return { deps, state, calls, reports };
}

Deno.test('success: verified, order paid, one ledger sale, no alert', async () => {
  const h = harness(row(), gateway({}));
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'paid');
  assertEquals(h.state.order, 'paid');
  assertEquals(h.state.ledger, 1);
  assertEquals(h.reports.length, 0);
});

Deno.test('failure: gateway says cancelled -> payment failed, hold kept, alert', async () => {
  const h = harness(row(), gateway({ status: 'failed', gatewayStatus: 'CANCELED' }));
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'failed');
  assertEquals(h.state.payment.status, 'failed');
  assertEquals(h.state.order, 'pending_payment');
  assertEquals(h.calls.includes('settle_payment'), false);
  assertEquals(h.reports.length, 1);
});

Deno.test('wrong amount: not paid, payment failed, alert', async () => {
  const h = harness(row(), gateway({ amountPaisa: 100 }));
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'amount_mismatch');
  assertEquals(h.state.order, 'pending_payment');
  assertEquals(h.state.ledger, 0);
  assertEquals(h.reports[0].tags?.result, 'amount_mismatch');
});

Deno.test("someone else's id echoed back: refused, alert", async () => {
  const h = harness(row(), gateway({ echoedId: 'tx-OTHER' }));
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'id_mismatch');
  assertEquals(h.calls.includes('settle_payment'), false);
  assertEquals(h.state.payment.status, 'failed');
});

Deno.test(
  'duplicate callback: second call returns the stored result, nothing written',
  async () => {
    const h = harness(row(), gateway({}));
    await verifyPayment(h.deps, 'pay-1');
    const second = await verifyPayment(h.deps, 'pay-1');
    assertEquals(second.result, 'already');
    assertEquals(h.state.ledger, 1, 'still one ledger row');
    assertEquals(
      h.calls.filter((c) => c === 'settle_payment').length,
      1,
      'gateway not even asked again',
    );
  },
);

Deno.test('late callback after hold, units free: honoured', async () => {
  const h = harness(row({ order_status: 'expired_hold' }), gateway({}), { unitsFree: true });
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'paid_late');
  assertEquals(h.state.order, 'paid');
});

Deno.test('late callback after hold, no units left: full refund requested, alert', async () => {
  const h = harness(row({ order_status: 'expired_hold' }), gateway({}), { unitsFree: false });
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'refund_late');
  assertEquals(h.state.refunds, 1);
  assertEquals(h.state.order, 'expired_hold');
  assertEquals(h.reports[0].tags?.result, 'refund_late');
});

Deno.test('pending stays pending; abandoned after an hour becomes failed', async () => {
  const young = harness(row(), gateway({ status: 'pending', gatewayStatus: 'NOT_FOUND' }));
  assertEquals((await verifyPayment(young.deps, 'pay-1')).result, 'pending');
  assertEquals(young.state.payment.status, 'initiated');

  const old = harness(
    row({ created_at: '2026-11-17T08:30:00Z' }),
    gateway({ status: 'pending', gatewayStatus: 'NOT_FOUND' }),
  );
  assertEquals((await verifyPayment(old.deps, 'pay-1')).result, 'failed');

  const ambiguous = harness(
    row({ created_at: '2026-11-17T08:30:00Z' }),
    gateway({ status: 'pending', gatewayStatus: 'AMBIGUOUS' }),
  );
  assertEquals(
    (await verifyPayment(ambiguous.deps, 'pay-1')).result,
    'pending',
    'AMBIGUOUS is never given up',
  );
});

Deno.test('gateway down: error, payment untouched, alert', async () => {
  const h = harness(row(), gateway(new Error('timeout')));
  const out = await verifyPayment(h.deps, 'pay-1');
  assertEquals(out.result, 'error');
  assertEquals(h.state.payment.status, 'initiated');
  assertEquals(h.reports.length, 1);
});
