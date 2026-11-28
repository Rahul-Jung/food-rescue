// T8.3 done-when: Deno tests for API refund, manual queue, partial over
// remaining refused.
import { assertEquals } from 'jsr:@std/assert@1';

import { KHALTI_URLS } from '../_shared/payments/khalti.ts';
import type { SentryEvent } from '../_shared/sentry.ts';
import { decideRefund, issueRefund, type RefundRow } from './core.ts';

function row(over: Partial<RefundRow> = {}): RefundRow {
  return {
    id: 'ref-1',
    status: 'requested',
    amount: 30000,
    manual: false,
    order_id: 'ord-1',
    payment_id: 'pay-1',
    provider: 'khalti',
    provider_txn_id: 'GFq9PFS7b2iYvL8Lir9oXe',
    pidx: 'P1',
    payment_amount: 30000,
    refunded_before: 0,
    ...over,
  };
}

function harness(r: RefundRow, khaltiStatus = 200, secretKey = 'test_secret') {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const sent: { url?: string; body?: string } = {};
  const reports: SentryEvent[] = [];
  const deps = {
    rpc: (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'refund_for_issue') return Promise.resolve({ data: r, error: null });
      return Promise.resolve({ data: null, error: null });
    },
    khalti: { secretKey, baseUrl: KHALTI_URLS.test },
    fetchFn: (url: string, init?: RequestInit) => {
      sent.url = url;
      sent.body = String(init?.body);
      return Promise.resolve(
        new Response(JSON.stringify({ detail: 'Transaction refund successful.' }), {
          status: khaltiStatus,
        }),
      );
    },
    report: (ev: SentryEvent) => {
      reports.push(ev);
    },
  };
  return { deps, calls, sent, reports };
}

Deno.test('API refund: Khalti full refund, then settle_refund with the reference', async () => {
  const h = harness(row());
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'done');
  assertEquals(
    h.sent.url,
    'https://dev.khalti.com/api/merchant-transaction/GFq9PFS7b2iYvL8Lir9oXe/refund/',
  );
  assertEquals(h.sent.body, '{}', 'full refund sends no amount');
  const settle = h.calls.find((c) => c.fn === 'settle_refund');
  assertEquals(settle?.args.p_provider_ref, 'khalti:GFq9PFS7b2iYvL8Lir9oXe');
});

Deno.test('API refund: a part refund sends the amount in paisa', async () => {
  const h = harness(row({ amount: 10000 }));
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'done');
  assertEquals(JSON.parse(h.sent.body!), { amount: 10000 });
});

Deno.test('manual queue: eSewa has no refund API', async () => {
  const h = harness(row({ provider: 'esewa', provider_txn_id: '0001TS9' }));
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'manual');
  assertEquals(h.sent.url, undefined, 'no gateway call');
  assertEquals(h.calls.at(-1)?.fn, 'mark_refund_manual');
});

Deno.test('manual queue: Khalti API error moves it to the queue and alerts', async () => {
  const h = harness(row(), 400);
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'manual');
  assertEquals(h.calls.at(-1)?.fn, 'mark_refund_manual');
  assertEquals(h.reports[0].tags?.result, 'api_failed');
  assertEquals(
    h.calls.some((c) => c.fn === 'settle_refund'),
    false,
  );
});

Deno.test('partial over remaining is refused', async () => {
  const h = harness(row({ amount: 20001, refunded_before: 10000 }));
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'refused');
  assertEquals(h.calls.at(-1)?.fn, 'fail_refund');
  assertEquals(h.sent.url, undefined);
  assertEquals(h.reports.length, 1);
});

Deno.test('already done: nothing happens', async () => {
  const h = harness(row({ status: 'done' }));
  assertEquals(await issueRefund(h.deps, 'ref-1'), 'already');
  assertEquals(h.calls.length, 1);
});

Deno.test('decideRefund paths', () => {
  assertEquals(decideRefund(row(), true), { kind: 'api', fullRefund: true });
  assertEquals(decideRefund(row({ amount: 100 }), true), { kind: 'api', fullRefund: false });
  assertEquals(decideRefund(row(), false).kind, 'manual');
  assertEquals(decideRefund(row({ provider_txn_id: null }), true).kind, 'manual');
  assertEquals(decideRefund(row({ amount: 0 }), true).kind, 'refuse');
});
