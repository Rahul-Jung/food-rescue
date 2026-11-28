import { formatPrice, ORDER_STATUSES } from '@food-rescue/shared';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { nptDateTime } from '@/lib/format';
import { hasSupabaseConfig, supabaseServer } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

interface Row {
  id: string;
  code: string | null;
  status: string;
  quantity: number;
  total: number;
  payment_mode: string;
  created_at: string;
  customer_name: string | null;
  customer_phone: string | null;
  vendor_id: string;
  vendor_name: string;
  offer_title: string;
  pickup_start: string | null;
}

/** Orders (AD6, T8.7): search by code, phone, vendor or status; open one for its timeline. */
export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (!hasSupabaseConfig()) return <p className="text-sm">⚠ Supabase is not configured.</p>;
  const sp = await searchParams;
  const q = typeof sp.q === 'string' ? sp.q.trim() : '';
  const status =
    typeof sp.status === 'string' && (ORDER_STATUSES as readonly string[]).includes(sp.status)
      ? sp.status
      : '';

  const supabase = await supabaseServer();
  const { data, error } = await supabase.rpc('admin_search_orders', {
    p_q: q || undefined,
    p_status: (status || undefined) as never,
    p_limit: 100,
  });
  const rows = (data ?? []) as Row[];

  return (
    <div className="max-w-6xl space-y-6">
      <h1 className="text-2xl font-semibold">Orders</h1>
      <form className="flex flex-wrap items-end gap-3" method="get">
        <label className="flex flex-col gap-1 text-sm">
          Code, customer phone or vendor
          <input
            name="q"
            defaultValue={q}
            placeholder="e.g. 482913, 98..., Momo House"
            className="w-80 rounded-box border border-grey-300 p-2"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Status
          <select
            name="status"
            defaultValue={status}
            className="rounded-box border border-grey-300 p-2"
          >
            <option value="">Any</option>
            {ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit">Search</Button>
      </form>

      {error ? (
        <p className="text-sm">⚠ Could not search orders: {error.message}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-grey-700">No orders found.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-grey-300">
              <th className="py-2">Code</th>
              <th className="py-2">Status</th>
              <th className="py-2">Offer</th>
              <th className="py-2">Vendor</th>
              <th className="py-2">Customer</th>
              <th className="py-2">Total</th>
              <th className="py-2">Placed (NPT)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-grey-100 align-top">
                <td className="py-2 font-mono">
                  <Link href={`/orders/${r.id}`} className="font-semibold underline">
                    {r.code ?? '(no code)'}
                  </Link>
                </td>
                <td className="py-2">
                  {r.status}
                  {r.payment_mode === 'at_pickup' ? ' · pay at pickup' : ''}
                </td>
                <td className="py-2">{`${r.quantity} × ${r.offer_title}`}</td>
                <td className="py-2">
                  <Link href={`/vendors/${r.vendor_id}`} className="underline">
                    {r.vendor_name}
                  </Link>
                </td>
                <td className="py-2">
                  {r.customer_name ?? '-'}
                  <br />
                  <span className="text-grey-700">{r.customer_phone ?? ''}</span>
                </td>
                <td className="py-2">{formatPrice(r.total)}</td>
                <td className="py-2">{nptDateTime(r.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
