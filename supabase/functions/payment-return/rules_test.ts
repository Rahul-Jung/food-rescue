import { assertEquals } from 'jsr:@std/assert@1';

import { appRedirect, isCancelStep, parseReturnPath } from './rules.ts';

const P = '6f1d1c1e-8a7e-4c55-9a3b-1f0a2b3c4d5e';

Deno.test('return paths for eSewa and Khalti', () => {
  assertEquals(parseReturnPath(`/functions/v1/payment-return/esewa/${P}/success`), {
    provider: 'esewa',
    paymentId: P,
    step: 'success',
  });
  assertEquals(parseReturnPath(`/payment-return/khalti/${P}/return`)?.step, 'return');
  assertEquals(
    parseReturnPath(`/payment-return/khalti/${P}/start`),
    null,
    'Khalti has no start page',
  );
  assertEquals(parseReturnPath(`/payment-return/esewa/not-a-uuid/success`), null);
  assertEquals(parseReturnPath('/payment-return/paypal'), null);
});

Deno.test('app deep link carries order, payment and result', () => {
  assertEquals(
    appRedirect('foodrescue://checkout/result', 'o1', 'p1', 'paid'),
    'foodrescue://checkout/result?order=o1&payment=p1&result=paid',
  );
});

Deno.test('cancel detection', () => {
  const esewaFail = parseReturnPath(`/payment-return/esewa/${P}/failure`)!;
  const khalti = parseReturnPath(`/payment-return/khalti/${P}/return`)!;
  assertEquals(isCancelStep(esewaFail, new URLSearchParams()), true);
  assertEquals(isCancelStep(khalti, new URLSearchParams('status=User%20canceled')), true);
  assertEquals(isCancelStep(khalti, new URLSearchParams('status=Completed')), false);
});
