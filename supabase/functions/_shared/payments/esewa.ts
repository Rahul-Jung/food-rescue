// eSewa ePay v2 adapter (T7.2).
// init: a signed HTML form (HMAC-SHA256 over
//   "total_amount=…,transaction_uuid=…,product_code=…", base64) posted by the
//   browser to the ePay v2 form URL.
// verify: the transaction status API with product_code, total_amount and
//   transaction_uuid; COMPLETE is the only paid state.
// Endpoints, field names and the test product code follow eSewa's developer
// docs (developer.esewa.com.np, ePay v2). Re-check them against the merchant
// docs before going live (plan section 7).
import {
  type FetchLike,
  GatewayError,
  type InitInput,
  type InitResult,
  type PaymentAdapter,
  paisaToRupees,
  rupeesToPaisa,
  type VerifyInput,
  type VerifyResult,
} from './types.ts';

export interface EsewaConfig {
  secretKey: string;
  productCode: string;
  formUrl: string;
  statusUrl: string;
}

export const ESEWA_URLS = {
  test: {
    formUrl: 'https://rc-epay.esewa.com.np/api/epay/main/v2/form',
    statusUrl: 'https://rc.esewa.com.np/api/epay/transaction/status/',
  },
  live: {
    formUrl: 'https://epay.esewa.com.np/api/epay/main/v2/form',
    statusUrl: 'https://epay.esewa.com.np/api/epay/transaction/status/',
  },
} as const;

export const SIGNED_FIELD_NAMES = 'total_amount,transaction_uuid,product_code';

/** HMAC-SHA256(secret, message), base64 (eSewa's signature format). */
export async function esewaSignature(secretKey: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The message eSewa signs: the signed fields in order, "name=value" joined by commas. */
export function esewaMessage(fields: Record<string, string>, names = SIGNED_FIELD_NAMES): string {
  return names
    .split(',')
    .map((n) => `${n}=${fields[n] ?? ''}`)
    .join(',');
}

const STATUS: Record<string, VerifyResult['status']> = {
  COMPLETE: 'complete',
  PENDING: 'pending',
  AMBIGUOUS: 'pending',
  // Not seen by eSewa yet: the customer may still be on the eSewa page.
  NOT_FOUND: 'pending',
  CANCELED: 'failed',
  FULL_REFUND: 'failed',
  PARTIAL_REFUND: 'failed',
};

export function esewaAdapter(cfg: EsewaConfig): PaymentAdapter {
  return {
    provider: 'esewa',

    async init(input: InitInput): Promise<InitResult> {
      if (!cfg.secretKey || !cfg.productCode) throw new GatewayError('esewa not configured');
      const total = paisaToRupees(input.amountPaisa);
      const fields: Record<string, string> = {
        amount: total,
        tax_amount: '0',
        total_amount: total,
        transaction_uuid: input.transactionUuid,
        product_code: cfg.productCode,
        product_service_charge: '0',
        product_delivery_charge: '0',
        success_url: input.successUrl,
        failure_url: input.failureUrl,
        signed_field_names: SIGNED_FIELD_NAMES,
      };
      fields.signature = await esewaSignature(cfg.secretKey, esewaMessage(fields));
      return { kind: 'form', action: cfg.formUrl, fields };
    },

    async verify(input: VerifyInput, fetchFn: FetchLike): Promise<VerifyResult> {
      const url = new URL(cfg.statusUrl);
      url.searchParams.set('product_code', cfg.productCode);
      url.searchParams.set('total_amount', paisaToRupees(input.amountPaisa));
      url.searchParams.set('transaction_uuid', input.transactionUuid);
      const res = await fetchFn(url.toString(), { method: 'GET' });
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        throw new GatewayError(`esewa status ${res.status}: not JSON`);
      }
      if (!res.ok && !body.status) {
        throw new GatewayError(`esewa status ${res.status}`, body);
      }
      const word = String(body.status ?? '').toUpperCase();
      return {
        status: STATUS[word] ?? 'pending',
        amountPaisa: rupeesToPaisa(body.total_amount),
        echoedId: typeof body.transaction_uuid === 'string' ? body.transaction_uuid : null,
        providerTxnId: typeof body.ref_id === 'string' && body.ref_id ? body.ref_id : null,
        gatewayStatus: word || 'UNKNOWN',
        raw: body,
      };
    },
  };
}

/** Decodes the base64 JSON eSewa appends to success_url as ?data=… (null if unreadable). */
export function decodeEsewaData(data: string | null): Record<string, unknown> | null {
  if (!data) return null;
  try {
    return JSON.parse(atob(data.replace(/ /g, '+'))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Self-posting HTML page that sends the browser to eSewa with the signed form. */
export function esewaFormPage(action: string, fields: Record<string, string>): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inputs = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>eSewa</title></head><body style="font-family:sans-serif;text-align:center;padding:40px;background:#fff;color:#000"><p>Opening eSewa…</p><form id="f" method="POST" action="${esc(action)}">${inputs}<noscript><button type="submit">Continue to eSewa</button></noscript></form><script>document.getElementById('f').submit();</script></body></html>`;
}
