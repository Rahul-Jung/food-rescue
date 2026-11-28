// issue-refund core (T8.3): what to do with one refund request, and doing it.
//   done already          -> nothing (idempotent)
//   more than is left     -> refused (failed), alert
//   Khalti with its txn id -> refund API; success -> settle_refund (ledger
//                             rows, order / payment status, customer notified);
//                             API error -> manual queue, alert
//   eSewa (no refund API)  -> manual queue (AD-08): the admin refunds from the
//                             merchant portal and records provider_ref
import { type KhaltiConfig, khaltiRefund } from '../_shared/payments/khalti.ts';
import type { FetchLike } from '../_shared/payments/types.ts';
import type { SentryEvent } from '../_shared/sentry.ts';

export interface RefundRow {
  id: string;
  status: 'requested' | 'done' | 'failed';
  amount: number;
  manual: boolean;
  order_id: string;
  payment_id: string;
  provider: 'esewa' | 'khalti';
  provider_txn_id: string | null;
  pidx: string | null;
  payment_amount: number;
  refunded_before: number;
}

export type Decision =
  | { kind: 'already' }
  | { kind: 'refuse'; reason: string }
  | { kind: 'api'; fullRefund: boolean }
  | { kind: 'manual'; reason: string };

/** Pure: which path a refund takes. */
export function decideRefund(r: RefundRow, khaltiReady: boolean): Decision {
  if (r.status === 'done') return { kind: 'already' };
  const left = r.payment_amount - r.refunded_before;
  if (!Number.isInteger(r.amount) || r.amount <= 0 || r.amount > left) {
    return { kind: 'refuse', reason: `amount ${r.amount} is more than the ${left} left` };
  }
  if (r.provider === 'khalti' && r.provider_txn_id && khaltiReady) {
    return { kind: 'api', fullRefund: r.refunded_before === 0 && r.amount === r.payment_amount };
  }
  if (r.provider === 'khalti') {
    return {
      kind: 'manual',
      reason: r.provider_txn_id ? 'Khalti key not set' : 'no Khalti transaction id',
    };
  }
  return { kind: 'manual', reason: 'eSewa has no refund API: refund from the merchant portal' };
}

type RpcResult = { data: unknown; error: { message: string } | null };

export interface RefundDeps {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<RpcResult>;
  khalti: KhaltiConfig;
  fetchFn: FetchLike;
  report: (ev: SentryEvent) => Promise<unknown> | void;
}

export type RefundOutcome = 'done' | 'already' | 'manual' | 'refused' | 'not_found' | 'error';

export async function issueRefund(deps: RefundDeps, refundId: string): Promise<RefundOutcome> {
  const got = await deps.rpc('refund_for_issue', { p_refund_id: refundId });
  if (got.error) return 'error';
  const r = got.data as RefundRow | null;
  if (!r) return 'not_found';

  const decision = decideRefund(r, !!deps.khalti.secretKey);
  const tags = { area: 'refund', provider: r.provider, result: decision.kind };

  if (decision.kind === 'already') return 'already';
  if (decision.kind === 'refuse') {
    await deps.rpc('fail_refund', { p_refund_id: r.id, p_error: decision.reason });
    await deps.report({
      message: 'issue-refund: refused',
      tags,
      extra: { refund_id: r.id, order_id: r.order_id, reason: decision.reason },
    });
    return 'refused';
  }
  if (decision.kind === 'manual') {
    await deps.rpc('mark_refund_manual', { p_refund_id: r.id, p_error: decision.reason });
    return 'manual';
  }

  const res = await khaltiRefund(
    deps.khalti,
    r.provider_txn_id!,
    decision.fullRefund ? null : r.amount,
    deps.fetchFn,
  ).catch((e) => ({ ok: false, status: 0, body: String(e) }));

  if (!res.ok) {
    const error = `Khalti refund ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`;
    await deps.rpc('mark_refund_manual', { p_refund_id: r.id, p_error: error });
    await deps.report({
      message: 'issue-refund: Khalti refund API failed, moved to the manual queue',
      tags: { ...tags, result: 'api_failed' },
      extra: { refund_id: r.id, order_id: r.order_id, error },
    });
    return 'manual';
  }

  const settled = await deps.rpc('settle_refund', {
    p_refund_id: r.id,
    p_provider_ref: `khalti:${r.provider_txn_id}`,
  });
  if (settled.error) {
    await deps.report({
      message: 'issue-refund: refunded at Khalti but settle failed',
      tags: { ...tags, result: 'settle_failed' },
      extra: { refund_id: r.id, order_id: r.order_id, db: settled.error.message },
    });
    return 'error';
  }
  return 'done';
}
