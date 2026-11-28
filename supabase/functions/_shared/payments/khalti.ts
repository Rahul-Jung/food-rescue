// Khalti KPG v2 (web checkout) adapter (T7.2).
// init: server-to-server POST epayment/initiate/ with return_url,
//   website_url, amount (paisa), purchase_order_id, purchase_order_name;
//   Khalti answers pidx and payment_url.
// verify: POST epayment/lookup/ with pidx; "Completed" is the only paid state.
// Auth header: "Key <secret key>". Endpoints follow Khalti's docs
// (docs.khalti.com, KPG-2); re-check them before going live (plan section 7).
import {
  type FetchLike,
  GatewayError,
  type InitInput,
  type InitResult,
  type PaymentAdapter,
  type VerifyInput,
  type VerifyResult,
} from './types.ts';

export interface KhaltiConfig {
  secretKey: string;
  /** Ends with /api/v2/ */
  baseUrl: string;
}

export const KHALTI_URLS = {
  test: 'https://dev.khalti.com/api/v2/',
  live: 'https://khalti.com/api/v2/',
} as const;

/**
 * Refund API (docs.khalti.com/api/refund, checked 2026-11-28):
 * POST {host}/api/merchant-transaction/{transaction_id}/refund/ with
 * "Key <secret>"; no body = full refund, { amount } (paisa) = partial.
 * transaction_id is the one Khalti's lookup returned (payments.provider_txn_id).
 */
export async function khaltiRefund(
  cfg: KhaltiConfig,
  transactionId: string,
  amountPaisa: number | null,
  fetchFn: FetchLike,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const host = cfg.baseUrl.replace(/\/api\/v2\/?$/, '');
  const res = await fetchFn(
    `${host}/api/merchant-transaction/${encodeURIComponent(transactionId)}/refund/`,
    {
      method: 'POST',
      headers: { Authorization: `Key ${cfg.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(amountPaisa === null ? {} : { amount: amountPaisa }),
    },
  );
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // keep null
  }
  return { ok: res.ok, status: res.status, body };
}

/** Khalti's minimum: Rs 10. */
export const KHALTI_MIN_PAISA = 1000;

/** The initiate request body (exported for the unit test). */
export function khaltiInitiateBody(input: InitInput) {
  return {
    return_url: input.successUrl,
    website_url: input.websiteUrl,
    amount: input.amountPaisa,
    purchase_order_id: input.transactionUuid,
    purchase_order_name: input.orderName.slice(0, 100) || 'Food Rescue order',
  };
}

const STATUS: Record<string, VerifyResult['status']> = {
  COMPLETED: 'complete',
  PENDING: 'pending',
  INITIATED: 'pending',
  'USER CANCELED': 'failed',
  EXPIRED: 'failed',
  REFUNDED: 'failed',
  'PARTIALLY REFUNDED': 'failed',
};

export function khaltiAdapter(cfg: KhaltiConfig): PaymentAdapter {
  const headers = () => ({
    Authorization: `Key ${cfg.secretKey}`,
    'Content-Type': 'application/json',
  });

  return {
    provider: 'khalti',

    async init(input: InitInput, fetchFn: FetchLike): Promise<InitResult> {
      if (!cfg.secretKey) throw new GatewayError('khalti not configured');
      if (!Number.isInteger(input.amountPaisa) || input.amountPaisa < KHALTI_MIN_PAISA) {
        throw new GatewayError('khalti amount below minimum');
      }
      const res = await fetchFn(`${cfg.baseUrl}epayment/initiate/`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(khaltiInitiateBody(input)),
      });
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        // handled below
      }
      if (!res.ok || typeof body.pidx !== 'string' || typeof body.payment_url !== 'string') {
        throw new GatewayError(`khalti initiate ${res.status}`, body);
      }
      return { kind: 'redirect', url: body.payment_url, pidx: body.pidx, raw: body };
    },

    async verify(input: VerifyInput, fetchFn: FetchLike): Promise<VerifyResult> {
      if (!input.pidx) {
        // initiate never answered: nothing to look up, Khalti has no payment.
        return {
          status: 'failed',
          amountPaisa: null,
          echoedId: null,
          providerTxnId: null,
          gatewayStatus: 'NO_PIDX',
          raw: null,
        };
      }
      const res = await fetchFn(`${cfg.baseUrl}epayment/lookup/`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ pidx: input.pidx }),
      });
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        throw new GatewayError(`khalti lookup ${res.status}: not JSON`);
      }
      if (!res.ok && !body.status) throw new GatewayError(`khalti lookup ${res.status}`, body);
      const word = String(body.status ?? '').toUpperCase();
      const amount = typeof body.total_amount === 'number' ? body.total_amount : null;
      return {
        status: STATUS[word] ?? 'pending',
        amountPaisa: amount !== null && Number.isInteger(amount) ? amount : null,
        echoedId: typeof body.pidx === 'string' ? body.pidx : null,
        providerTxnId:
          typeof body.transaction_id === 'string' && body.transaction_id
            ? body.transaction_id
            : null,
        gatewayStatus: word || 'UNKNOWN',
        raw: body,
      };
    },
  };
}
