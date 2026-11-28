import { formatPrice } from '@food-rescue/shared';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { nptDateTime } from '@/lib/format';
import { hasSupabaseConfig, supabaseServer } from '@/lib/supabase';

import { completeRefund, retryRefund } from './actions';

export const dynamic = 'force-dynamic';

const TABS = [
  { key: 'manual', label: 'Manual queue' },
  { key: 'requested', label: 'In progress' },
  { key: 'failed', label: 'Failed' },
  { key: 'done', label: 'Done' },
] as const;
type Tab = (typeof TABS)[number]['key'];

interface Row {
  id: string;
  order_id: string;
  amount: number;
  reason: string;
  status: 'requested' | 'done' | 'failed';
  manual: boolean;
  provider_ref: string | null;
  last_error: string | null;
  created_at: string;
  done_at: string | null;
  payments: { provider: string; provider_txn_id: string | null } | null;
  orders: { code: string | null; status: string } | null;
}

/**
 * AD-08 Refunds and disputes (AD6, T8.7). Full or partial refunds start on
 * an order's page (with a reason). eSewa has no refund API and Khalti API
 * errors land here too: refund from the merchant portal, then record the
 * reference. Refunds are due within 7 days (BR8).
 */
export default async function RefundsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (!hasSupabaseConfig()) return <p className="text-sm">⚠ Supabase is not configured.</p>;
  const sp = await searchParams;
  const tab: Tab = TABS.find((x) => x.key === sp.tab)?.key ?? 'manual';
  const msg = typeof sp.msg === 'string' ? sp.msg : '';

  const supabase = await supabaseServer();
  let query = supabase
    .from('refunds')
    .select(
      'id, order_id, amount, reason, status, manual, provider_ref, last_error, created_at, done_at, payments(provider, provider_txn_id), orders(code, status)',
    )
    .order('created_at', { ascending: tab !== 'done' })
    .limit(200);
  if (tab === 'manual') query = query.eq('status', 'requested').eq('manual', true);
  else if (tab === 'requested') query = query.eq('status', 'requested').eq('manual', false);
  else query = query.eq('status', tab);
  const { data, error } = await query;
  const rows = (data ?? []) as unknown as Row[];
  const due = (r: Row) => Date.now() - new Date(r.created_at).getTime() > 5 * 24 * 60 * 60_000;

  return (
    <div className="max-w-6xl space-y-6">
      <h1 className="text-2xl font-semibold">Refunds and disputes</h1>
      <p className="text-sm text-grey-700">
        To refund an order (full or partial, with a reason), open it from{' '}
        <Link href="/orders" className="underline">
          Orders
        </Link>
        . Refunds go back to the original wallet within 7 days.
      </p>
      <nav className="flex flex-wrap gap-2 text-sm" aria-label="Refund status">
        {TABS.map((x) => (
          <Link
            key={x.key}
            href={`/refunds?tab=${x.key}`}
            aria-current={x.key === tab ? 'page' : undefined}
            className={`rounded-box border px-3 py-2 ${
              x.key === tab ? 'border-ink bg-ink text-paper' : 'border-grey-300 hover:bg-grey-100'
            }`}
          >
            {x.label}
          </Link>
        ))}
      </nav>

      {msg ? (
        <p role="status" className="rounded-box border border-ink p-3 text-sm">
          {msg}
        </p>
      ) : null}

      {error ? (
        <p className="text-sm">⚠ Could not read refunds: {error.message}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-grey-700">Nothing here.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-grey-300">
              <th className="py-2">Order</th>
              <th className="py-2">Amount</th>
              <th className="py-2">Wallet</th>
              <th className="py-2">Reason</th>
              <th className="py-2">Requested (NPT)</th>
              <th className="py-2">{tab === 'done' ? 'Reference' : 'Action'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-grey-100 align-top">
                <td className="py-2 font-mono">
                  <Link href={`/orders/${r.order_id}`} className="font-semibold underline">
                    {r.orders?.code ?? '(no code)'}
                  </Link>
                  <br />
                  <span className="font-sans text-grey-700">{r.orders?.status}</span>
                </td>
                <td className="py-2">{formatPrice(Number(r.amount))}</td>
                <td className="py-2">
                  {r.payments?.provider ?? '-'}
                  <br />
                  <span className="font-mono text-grey-700">
                    {r.payments?.provider_txn_id ?? ''}
                  </span>
                </td>
                <td className="py-2">
                  {r.reason}
                  {r.last_error ? (
                    <span className="block text-grey-700">{r.last_error}</span>
                  ) : null}
                </td>
                <td className="py-2">
                  {nptDateTime(r.created_at)}
                  {tab !== 'done' && due(r) ? (
                    <span className="block font-semibold">⚠ due soon (7 days)</span>
                  ) : null}
                </td>
                <td className="py-2">
                  {tab === 'done' ? (
                    <span className="font-mono">{r.provider_ref ?? '-'}</span>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <form action={completeRefund} className="flex gap-2">
                        <input type="hidden" name="id" value={r.id} />
                        <input type="hidden" name="tab" value={tab} />
                        <input
                          name="provider_ref"
                          required
                          minLength={3}
                          maxLength={100}
                          placeholder="Portal reference"
                          aria-label="Refund reference from the merchant portal"
                          className="w-40 rounded-box border border-grey-300 p-1"
                        />
                        <Button type="submit" variant="secondary">
                          Mark refunded
                        </Button>
                      </form>
                      <form action={retryRefund}>
                        <input type="hidden" name="id" value={r.id} />
                        <input type="hidden" name="tab" value={tab} />
                        <Button type="submit" variant="secondary">
                          Try the gateway again
                        </Button>
                      </form>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
