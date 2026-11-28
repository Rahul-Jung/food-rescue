import { formatPrice, ORDER_TRANSITIONS, type OrderStatus } from '@food-rescue/shared';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { nptDateTime } from '@/lib/format';
import { hasSupabaseConfig, supabaseServer } from '@/lib/supabase';

import { forceStatus, refundOrder } from '../actions';

export const dynamic = 'force-dynamic';

interface Order {
  id: string;
  code: string | null;
  status: OrderStatus;
  quantity: number;
  unit_price: number;
  total: number;
  commission_rate_bp: number;
  payment_mode: string;
  customer_id: string;
  vendor_id: string;
  offer_id: string;
  cancel_reason: string | null;
  created_at: string;
}

const REFUNDABLE: OrderStatus[] = [
  'collected',
  'no_show',
  'cancelled_by_customer',
  'cancelled_by_vendor',
];

/**
 * Order detail (AD6, T8.7): timeline from order_events, payments, refunds,
 * ledger rows; force status with a reason (allowed moves only); full or
 * partial refund with a reason (AD-08 disputes).
 */
export default async function OrderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (!hasSupabaseConfig()) return <p className="text-sm">⚠ Supabase is not configured.</p>;
  const { id } = await params;
  const msg = (await searchParams).msg;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();

  const supabase = await supabaseServer();
  const { data: o } = await supabase
    .from('orders')
    .select(
      'id, code, status, quantity, unit_price, total, commission_rate_bp, payment_mode, customer_id, vendor_id, offer_id, cancel_reason, created_at',
    )
    .eq('id', id)
    .maybeSingle<Order>();
  if (!o) notFound();

  const [customer, vendor, offer, events, payments, refunds, ledger] = await Promise.all([
    supabase.from('profiles').select('full_name, phone').eq('id', o.customer_id).maybeSingle(),
    supabase.from('vendors').select('id, name').eq('id', o.vendor_id).maybeSingle(),
    supabase
      .from('offers')
      .select('title, pickup_start, pickup_end')
      .eq('id', o.offer_id)
      .maybeSingle(),
    supabase
      .from('order_events')
      .select('id, from_status, to_status, actor_id, reason, at')
      .eq('order_id', id)
      .order('at'),
    supabase
      .from('payments')
      .select('id, provider, provider_txn_id, amount, status, created_at, verified_at')
      .eq('order_id', id)
      .order('created_at'),
    supabase
      .from('refunds')
      .select('id, amount, reason, status, manual, provider_ref, last_error, created_at, done_at')
      .eq('order_id', id)
      .order('created_at'),
    supabase
      .from('ledger_entries')
      .select('id, type, bucket, amount, memo, created_at')
      .eq('order_id', id)
      .order('id'),
  ]);

  const next = ORDER_TRANSITIONS[o.status];
  const paid = (payments.data ?? []).find(
    (p) => p.status === 'verified' || p.status === 'partially_refunded',
  );
  const refunded = (refunds.data ?? [])
    .filter((r) => r.status === 'done')
    .reduce((s, r) => s + Number(r.amount), 0);
  const openRefund = (refunds.data ?? []).some((r) => r.status === 'requested');
  const canRefund = !!paid && REFUNDABLE.includes(o.status) && !openRefund;
  const left = paid ? Number(paid.amount) - refunded : 0;

  return (
    <div className="max-w-5xl space-y-8">
      <div>
        <Link href="/orders" className="text-sm underline">
          ← Orders
        </Link>
        <h1 className="mt-2 text-2xl font-semibold">
          Order <span className="font-mono">{o.code ?? '(no code)'}</span> · {o.status}
        </h1>
        <p className="text-sm text-grey-700">
          {`${o.quantity} × ${offer.data?.title ?? '-'}`} ·{' '}
          <Link href={`/vendors/${o.vendor_id}`} className="underline">
            {vendor.data?.name ?? '-'}
          </Link>{' '}
          · {customer.data?.full_name ?? '-'} {customer.data?.phone ?? ''}
        </p>
        <p className="text-sm">
          Total {formatPrice(o.total)} · commission {(o.commission_rate_bp / 100).toFixed(2)}% ·{' '}
          {o.payment_mode === 'at_pickup' ? 'pay at pickup' : 'paid online'} · pickup{' '}
          {offer.data?.pickup_start ? nptDateTime(offer.data.pickup_start) : '-'} to{' '}
          {offer.data?.pickup_end ? nptDateTime(offer.data.pickup_end) : '-'} (NPT)
        </p>
        {o.cancel_reason ? <p className="text-sm">Cancel reason: {o.cancel_reason}</p> : null}
      </div>

      {typeof msg === 'string' && msg ? (
        <p role="status" className="rounded-box border border-ink p-3 text-sm">
          {msg}
        </p>
      ) : null}

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Timeline</h2>
        <ol className="space-y-1 border-l-2 border-ink pl-4 text-sm">
          {(events.data ?? []).map((e) => (
            <li key={e.id}>
              <span className="font-semibold">
                {e.from_status ?? '(new)'} → {e.to_status}
              </span>{' '}
              · {nptDateTime(e.at)}
              {e.reason ? ` · ${e.reason}` : ''}
            </li>
          ))}
        </ol>
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Payments</h2>
        {(payments.data ?? []).length === 0 ? (
          <p className="text-sm text-grey-700">None.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <tbody>
              {(payments.data ?? []).map((p) => (
                <tr key={p.id} className="border-b border-grey-100">
                  <td className="py-1">{p.provider}</td>
                  <td className="py-1">{formatPrice(Number(p.amount))}</td>
                  <td className="py-1">{p.status}</td>
                  <td className="py-1 font-mono">{p.provider_txn_id ?? '-'}</td>
                  <td className="py-1">{nptDateTime(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Refunds</h2>
        {(refunds.data ?? []).length === 0 ? (
          <p className="text-sm text-grey-700">None.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <tbody>
              {(refunds.data ?? []).map((r) => (
                <tr key={r.id} className="border-b border-grey-100 align-top">
                  <td className="py-1">{formatPrice(Number(r.amount))}</td>
                  <td className="py-1">
                    {r.status}
                    {r.manual && r.status === 'requested' ? ' · manual queue' : ''}
                  </td>
                  <td className="py-1">{r.reason}</td>
                  <td className="py-1 font-mono">{r.provider_ref ?? r.last_error ?? '-'}</td>
                  <td className="py-1">{nptDateTime(r.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Ledger rows</h2>
        {(ledger.data ?? []).length === 0 ? (
          <p className="text-sm text-grey-700">None.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <tbody>
              {(ledger.data ?? []).map((l) => (
                <tr key={l.id} className="border-b border-grey-100">
                  <td className="py-1">{l.type}</td>
                  <td className="py-1">{l.bucket}</td>
                  <td className="py-1">{formatPrice(Number(l.amount))}</td>
                  <td className="py-1">{l.memo ?? ''}</td>
                  <td className="py-1">{nptDateTime(l.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="grid gap-8 md:grid-cols-2">
        <form
          action={forceStatus}
          className="flex flex-col gap-2 rounded-box border border-grey-300 p-4"
        >
          <h2 className="text-lg font-semibold">Force status</h2>
          <input type="hidden" name="id" value={o.id} />
          {next.length === 0 ? (
            <p className="text-sm text-grey-700">No move is allowed from {o.status}.</p>
          ) : (
            <>
              <label className="text-sm" htmlFor="to">
                New status (allowed moves only)
              </label>
              <select id="to" name="to" className="rounded-box border border-grey-300 p-2 text-sm">
                {next.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <label className="text-sm" htmlFor="force-reason">
                Reason (saved in the audit log)
              </label>
              <textarea
                id="force-reason"
                name="reason"
                required
                minLength={3}
                maxLength={500}
                className="rounded-box border border-grey-300 p-2 text-sm"
              />
              <p className="text-xs text-grey-700">
                Collected / No-show release the money; cancel returns the units. No refund is made
                here: use Refund.
              </p>
              <Button type="submit" variant="secondary">
                Change status
              </Button>
            </>
          )}
        </form>

        <form
          action={refundOrder}
          className="flex flex-col gap-2 rounded-box border border-grey-300 p-4"
        >
          <h2 className="text-lg font-semibold">Refund (full or partial)</h2>
          <input type="hidden" name="id" value={o.id} />
          {!canRefund ? (
            <p className="text-sm text-grey-700">
              {!paid
                ? 'No verified online payment on this order.'
                : openRefund
                  ? 'A refund is already in progress.'
                  : 'Cancel or close the order first (refunds are for cancelled, collected or no-show orders).'}
            </p>
          ) : (
            <>
              <label className="text-sm" htmlFor="amount">
                Amount in rupees (up to {formatPrice(left)})
              </label>
              <input
                id="amount"
                name="amount"
                inputMode="decimal"
                defaultValue={(left / 100).toString()}
                className="rounded-box border border-grey-300 p-2 text-sm"
              />
              <label className="text-sm" htmlFor="refund-reason">
                Reason (required)
              </label>
              <textarea
                id="refund-reason"
                name="reason"
                required
                minLength={3}
                maxLength={500}
                className="rounded-box border border-grey-300 p-2 text-sm"
              />
              <Button type="submit">Refund</Button>
            </>
          )}
        </form>
      </section>
    </div>
  );
}
