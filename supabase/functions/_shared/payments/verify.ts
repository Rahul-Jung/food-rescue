// The heart of payment-verify (T7.4), shared by payment-verify (cron + HTTP)
// and payment-return (gateway redirect). Steps:
//   1. read the payment (payment_for_verify); already settled -> stored result (N6)
//   2. ask the gateway (eSewa status check / Khalti lookup) with the secret key
//   3. COMPLETE / Completed: the echoed id must be ours, then settle_payment,
//      which checks amount = orders.total and in one transaction marks the
//      payment verified, the order paid (code issued), writes the ledger sale
//      and the notifications
//   4. failed -> fail_payment (order keeps its hold); pending -> nothing
// Every failed verification goes to Sentry (T7.8).
import type { FetchLike, PaymentAdapter, Provider, VerifyResult } from './types.ts';
import type { SentryEvent } from '../sentry.ts';

export type VerifyOutcomeResult =
  | 'paid'
  | 'paid_late'
  | 'refund_late'
  | 'refund_duplicate'
  | 'already'
  | 'duplicate_txn'
  | 'amount_mismatch'
  | 'id_mismatch'
  | 'failed'
  | 'pending'
  | 'not_found'
  | 'error';

export interface VerifyOutcome {
  result: VerifyOutcomeResult;
  payment_id: string;
  order_id: string | null;
  order_status?: string | null;
}

export interface PaymentRow {
  id: string;
  order_id: string;
  provider: Provider;
  status: string;
  transaction_uuid: string;
  pidx: string | null;
  amount: number;
  order_total: number;
  order_status: string;
  created_at: string;
}

type RpcResult = { data: unknown; error: { message: string } | null };

export interface VerifyDeps {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<RpcResult>;
  adapters: Record<Provider, PaymentAdapter>;
  fetchFn: FetchLike;
  report: (ev: SentryEvent) => Promise<unknown> | void;
  now?: () => Date;
}

/** Gateway words that only mean "never reached the gateway"; after this long, give up. */
export const ABANDONED_AFTER_MIN = 60;
const ABANDONED_WORDS = new Set(['NOT_FOUND', 'INITIATED']);

const SETTLED = new Set(['verified', 'refunded', 'partially_refunded']);

function raw(v: VerifyResult, extra: Record<string, unknown> = {}) {
  return { gateway_status: v.gatewayStatus, gateway: v.raw ?? null, ...extra };
}

export async function verifyPayment(deps: VerifyDeps, paymentId: string): Promise<VerifyOutcome> {
  const now = deps.now ?? (() => new Date());
  const tags = (p: PaymentRow, result: string) => ({
    area: 'payment_verify',
    provider: p.provider,
    result,
  });

  const got = await deps.rpc('payment_for_verify', { p_payment_id: paymentId });
  if (got.error) {
    await deps.report({
      message: 'payment-verify: could not read payment',
      tags: { area: 'payment_verify', result: 'error' },
      extra: { payment_id: paymentId, db: got.error.message },
    });
    return { result: 'error', payment_id: paymentId, order_id: null };
  }
  const p = got.data as PaymentRow | null;
  if (!p) return { result: 'not_found', payment_id: paymentId, order_id: null };
  if (SETTLED.has(p.status)) {
    return {
      result: 'already',
      payment_id: p.id,
      order_id: p.order_id,
      order_status: p.order_status,
    };
  }

  let v: VerifyResult;
  try {
    v = await deps.adapters[p.provider].verify(
      { transactionUuid: p.transaction_uuid, pidx: p.pidx, amountPaisa: p.amount },
      deps.fetchFn,
    );
  } catch (e) {
    await deps.report({
      message: 'payment-verify: gateway check failed',
      tags: tags(p, 'error'),
      extra: { payment_id: p.id, order_id: p.order_id, error: String(e) },
    });
    return {
      result: 'error',
      payment_id: p.id,
      order_id: p.order_id,
      order_status: p.order_status,
    };
  }

  if (v.status === 'complete') {
    const ours = p.provider === 'esewa' ? p.transaction_uuid : p.pidx;
    if (v.echoedId !== null && v.echoedId !== ours) {
      await deps.rpc('fail_payment', {
        p_payment_id: p.id,
        p_raw: raw(v, { error: 'ID_MISMATCH' }),
      });
      await deps.report({
        message: 'payment-verify: gateway id does not match',
        tags: tags(p, 'id_mismatch'),
        extra: { payment_id: p.id, order_id: p.order_id, echoed: v.echoedId },
      });
      return { result: 'id_mismatch', payment_id: p.id, order_id: p.order_id };
    }
    const settled = await deps.rpc('settle_payment', {
      p_payment_id: p.id,
      p_provider_txn_id: v.providerTxnId,
      p_amount: v.amountPaisa,
      p_raw: raw(v),
    });
    if (settled.error) {
      await deps.report({
        message: 'payment-verify: settle failed',
        tags: tags(p, 'error'),
        extra: { payment_id: p.id, order_id: p.order_id, db: settled.error.message },
      });
      return { result: 'error', payment_id: p.id, order_id: p.order_id };
    }
    const out = settled.data as { result: VerifyOutcomeResult; order_status: string };
    if (out.result === 'amount_mismatch' || out.result === 'duplicate_txn') {
      await deps.report({
        message: `payment-verify: ${out.result}`,
        tags: tags(p, out.result),
        extra: {
          payment_id: p.id,
          order_id: p.order_id,
          expected: p.amount,
          gateway_amount: v.amountPaisa,
        },
      });
    } else if (out.result === 'refund_late' || out.result === 'refund_duplicate') {
      await deps.report({
        level: 'warning',
        message: `payment-verify: money kept for refund (${out.result})`,
        tags: tags(p, out.result),
        extra: { payment_id: p.id, order_id: p.order_id },
      });
    }
    return {
      result: out.result,
      payment_id: p.id,
      order_id: p.order_id,
      order_status: out.order_status,
    };
  }

  const ageMin = (now().getTime() - new Date(p.created_at).getTime()) / 60_000;
  const abandoned =
    v.status === 'pending' && ABANDONED_WORDS.has(v.gatewayStatus) && ageMin > ABANDONED_AFTER_MIN;

  if (v.status === 'failed' || abandoned) {
    await deps.rpc('fail_payment', { p_payment_id: p.id, p_raw: raw(v) });
    await deps.report({
      level: 'warning',
      message: 'payment-verify: payment not completed',
      tags: tags(p, 'failed'),
      extra: { payment_id: p.id, order_id: p.order_id, gateway_status: v.gatewayStatus },
    });
    return {
      result: 'failed',
      payment_id: p.id,
      order_id: p.order_id,
      order_status: p.order_status,
    };
  }
  return {
    result: 'pending',
    payment_id: p.id,
    order_id: p.order_id,
    order_status: p.order_status,
  };
}
