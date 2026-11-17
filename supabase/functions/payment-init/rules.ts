// payment-init request rules (T7.3). Pure, so Deno tests cover them without a
// database. The app sends only the order id and the wallet; any amount,
// total or price it adds is ignored: the amount is orders.total.
import type { InitInput, Provider } from '../_shared/payments/types.ts';

export interface InitRequest {
  orderId: string;
  provider: Provider;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInitRequest(
  body: unknown,
): { ok: true; value: InitRequest } | { ok: false; error: 'VALIDATION_FAILED'; field: string } {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'VALIDATION_FAILED', field: 'body' };
  }
  const b = body as Record<string, unknown>;
  const orderId = typeof b.order_id === 'string' ? b.order_id.trim() : '';
  if (!UUID.test(orderId)) return { ok: false, error: 'VALIDATION_FAILED', field: 'order_id' };
  const provider = b.provider;
  if (provider !== 'esewa' && provider !== 'khalti') {
    return { ok: false, error: 'VALIDATION_FAILED', field: 'provider' };
  }
  return { ok: true, value: { orderId: orderId.toLowerCase(), provider } };
}

/** The payments row start_payment returns (amount = orders.total). */
export interface StartedPayment {
  id: string;
  order_id: string;
  provider: Provider;
  transaction_uuid: string;
  amount: number;
}

/** Where the gateway sends the browser back, per wallet and step. */
export function returnUrls(returnBase: string, provider: Provider, paymentId: string) {
  const base = `${returnBase}/${provider}/${paymentId}`;
  return {
    start: `${base}/start`,
    success: provider === 'esewa' ? `${base}/success` : `${base}/return`,
    failure: provider === 'esewa' ? `${base}/failure` : `${base}/return`,
  };
}

/** Adapter input built only from the database row: the app's numbers never get here. */
export function buildInitInput(
  payment: StartedPayment,
  orderName: string,
  returnBase: string,
  website: string,
): InitInput {
  const urls = returnUrls(returnBase, payment.provider, payment.id);
  return {
    paymentId: payment.id,
    transactionUuid: payment.transaction_uuid,
    amountPaisa: payment.amount,
    orderName,
    successUrl: urls.success,
    failureUrl: urls.failure,
    websiteUrl: website,
  };
}

/** Error codes start_payment raises, with the HTTP status the app gets. */
const STATUS: Record<string, number> = {
  NOT_AUTHENTICATED: 401,
  ACCOUNT_SUSPENDED: 403,
  FORBIDDEN: 403,
  VALIDATION_FAILED: 400,
  HOLD_EXPIRED: 409,
  RATE_LIMITED: 429,
};

export function mapDbError(message: string | undefined): { status: number; error: string } {
  const code = (message ?? '').trim();
  if (code in STATUS) return { status: STATUS[code], error: code };
  return { status: 500, error: 'UNKNOWN' };
}
