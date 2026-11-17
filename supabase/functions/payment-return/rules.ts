// payment-return path and redirect rules (T7.4). Pure for Deno tests.
// Paths (after /payment-return):
//   /esewa/<payment id>/start    our page that posts the signed form to eSewa
//   /esewa/<payment id>/success  eSewa success_url (eSewa adds ?data=…)
//   /esewa/<payment id>/failure  eSewa failure_url
//   /khalti/<payment id>/return  Khalti return_url (Khalti adds ?pidx=…&status=…)
import type { Provider } from '../_shared/payments/types.ts';

export type Step = 'start' | 'success' | 'failure' | 'return';

export interface ReturnPath {
  provider: Provider;
  paymentId: string;
  step: Step;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEPS: Record<Provider, Step[]> = {
  esewa: ['start', 'success', 'failure'],
  khalti: ['return'],
};

export function parseReturnPath(pathname: string): ReturnPath | null {
  const parts = pathname.split('/').filter(Boolean);
  const i = parts.lastIndexOf('payment-return');
  const [provider, paymentId, step] = i >= 0 ? parts.slice(i + 1) : parts;
  if (provider !== 'esewa' && provider !== 'khalti') return null;
  if (!paymentId || !UUID.test(paymentId)) return null;
  if (!STEPS[provider].includes(step as Step)) return null;
  return { provider, paymentId: paymentId.toLowerCase(), step: step as Step };
}

/** foodrescue://checkout/result?order=…&payment=…&result=… */
export function appRedirect(
  appReturn: string,
  orderId: string | null,
  paymentId: string,
  result: string,
): string {
  const q = new URLSearchParams();
  if (orderId) q.set('order', orderId);
  q.set('payment', paymentId);
  q.set('result', result);
  return `${appReturn}?${q.toString()}`;
}

/** The customer left the wallet page: a still-unknown result is a failure. */
export function isCancelStep(path: ReturnPath, params: URLSearchParams): boolean {
  if (path.step === 'failure') return true;
  if (path.provider === 'khalti') {
    const s = (params.get('status') ?? '').toLowerCase();
    return s === 'user canceled' || s === 'expired';
  }
  return false;
}
