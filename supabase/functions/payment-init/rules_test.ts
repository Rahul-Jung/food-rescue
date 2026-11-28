// T7.3 done-when: a tampered amount from the app is ignored.
import { assertEquals } from 'jsr:@std/assert@1';

import { buildInitInput, mapDbError, parseInitRequest, returnUrls } from './rules.ts';

const ORDER = '6f1d1c1e-8a7e-4c55-9a3b-1f0a2b3c4d5e';

Deno.test('tampered amount, total and price from the app are ignored', () => {
  const r = parseInitRequest({
    order_id: ORDER,
    provider: 'esewa',
    amount: 1,
    total: 1,
    total_amount: '1',
    price: 1,
  });
  assertEquals(r, { ok: true, value: { orderId: ORDER, provider: 'esewa' } });

  // The adapter input is built from the database row only.
  const input = buildInitInput(
    { id: 'pay-1', order_id: ORDER, provider: 'esewa', transaction_uuid: 'tx-1', amount: 50000 },
    'Box x2',
    'https://fn.example/payment-return',
    'https://foodrescue.app',
  );
  assertEquals(input.amountPaisa, 50000);
  assertEquals(input.successUrl, 'https://fn.example/payment-return/esewa/pay-1/success');
  assertEquals(input.failureUrl, 'https://fn.example/payment-return/esewa/pay-1/failure');
});

Deno.test('order id and wallet are checked', () => {
  assertEquals(parseInitRequest({ order_id: 'x', provider: 'esewa' }), {
    ok: false,
    error: 'VALIDATION_FAILED',
    field: 'order_id',
  });
  assertEquals(parseInitRequest({ order_id: ORDER, provider: 'paypal' }), {
    ok: false,
    error: 'VALIDATION_FAILED',
    field: 'provider',
  });
  assertEquals(parseInitRequest(null).ok, false);
});

Deno.test('Khalti returns to one URL', () => {
  const u = returnUrls('https://fn.example/payment-return', 'khalti', 'p');
  assertEquals(u.success, 'https://fn.example/payment-return/khalti/p/return');
  assertEquals(u.failure, u.success);
});

Deno.test('database errors map to app codes; unknown text never leaks', () => {
  assertEquals(mapDbError('HOLD_EXPIRED'), { status: 409, error: 'HOLD_EXPIRED' });
  assertEquals(mapDbError('FORBIDDEN'), { status: 403, error: 'FORBIDDEN' });
  assertEquals(mapDbError('relation "x" does not exist'), { status: 500, error: 'UNKNOWN' });
});
