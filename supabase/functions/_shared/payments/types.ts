// Payment adapter interface (T7.2). One adapter per wallet (eSewa ePay v2,
// Khalti KPG v2). Pure apart from the injected fetch, so Deno tests run
// without network. Amounts are integer paisa everywhere in our code; each
// adapter converts to what its gateway wants.

export type Provider = 'esewa' | 'khalti';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface InitInput {
  /** Our payments.id. */
  paymentId: string;
  /** payments.transaction_uuid: eSewa transaction_uuid, Khalti purchase_order_id. */
  transactionUuid: string;
  /** orders.total, paisa. Never from the app. */
  amountPaisa: number;
  /** Shown on the gateway page, e.g. "Veg momo box x2". */
  orderName: string;
  /** Where the gateway sends the browser back (payment-return). */
  successUrl: string;
  failureUrl: string;
  /** Khalti requires the merchant website. */
  websiteUrl: string;
}

export type InitResult =
  /** eSewa: an HTML form the browser posts to the gateway. */
  | { kind: 'form'; action: string; fields: Record<string, string> }
  /** Khalti: open payment_url; pidx identifies the payment. */
  | { kind: 'redirect'; url: string; pidx: string; raw: unknown };

export interface VerifyInput {
  transactionUuid: string;
  pidx: string | null;
  amountPaisa: number;
}

/**
 * complete: the gateway confirmed it (amount and id still to be compared).
 * pending: not final yet (ask again later).
 * failed: cancelled, expired, not found, refunded before we saw it.
 */
export type VerifyStatus = 'complete' | 'pending' | 'failed';

export interface VerifyResult {
  status: VerifyStatus;
  /** What the gateway says was paid, in paisa (null when it gave none). */
  amountPaisa: number | null;
  /** Our id as the gateway echoes it (transaction_uuid or pidx). */
  echoedId: string | null;
  /** The gateway's own transaction id (stored as provider_txn_id). */
  providerTxnId: string | null;
  /** The gateway's raw status word, for logs and payments.raw_response. */
  gatewayStatus: string;
  raw: unknown;
}

export interface PaymentAdapter {
  provider: Provider;
  init(input: InitInput, fetchFn: FetchLike): Promise<InitResult>;
  verify(input: VerifyInput, fetchFn: FetchLike): Promise<VerifyResult>;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    public readonly detail?: unknown,
  ) {
    super(message);
  }
}

/** 12345 paisa -> "123.45"; 10000 -> "100" (gateways take rupees as text). */
export function paisaToRupees(paisa: number): string {
  if (!Number.isInteger(paisa) || paisa <= 0) throw new GatewayError('bad amount');
  const rupees = Math.floor(paisa / 100);
  const rest = paisa % 100;
  if (rest === 0) return String(rupees);
  return `${rupees}.${String(rest).padStart(2, '0')}`.replace(/0$/, '');
}

/** "123.45" / 123.45 / "1,234.5" -> paisa, or null when not a number. */
export function rupeesToPaisa(value: unknown): number | null {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
  const clean = s.replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [r, d = ''] = clean.split('.');
  return Number(r) * 100 + Number(d.padEnd(2, '0'));
}
