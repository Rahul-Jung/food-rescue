import { AppError, isErrorCode, toAppError, type OrderStatus } from '@food-rescue/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { useEffect } from 'react';

import { isFreshPending } from './paymentState';
import { appStorage } from './storage';
import { supabase } from './supabase';

/**
 * T7.6 / T7.7 app payment flow (plan section 7):
 *   payment-init -> open the wallet in an auth browser session -> payment-return
 *   redirects to foodrescue://checkout/result -> C-14 waits on the orders
 *   channel (Realtime) and polls -> C-16 / C-15.
 * The order id is saved before the wallet opens, so if the app is killed the
 * next open goes back to C-14, which reads the status from the server.
 */

export type Wallet = 'esewa' | 'khalti';
export const APP_RETURN_URL = 'foodrescue://checkout/result';

export interface PaymentAttempt {
  id: string;
  provider: Wallet;
  amount: number;
  status: 'initiated' | 'verified' | 'failed' | 'refunded' | 'partially_refunded';
  created_at: string;
  verified_at: string | null;
}

export interface OrderEvent {
  from: OrderStatus | null;
  to: OrderStatus;
  at: string;
}

export interface MyOrder {
  id: string;
  status: OrderStatus;
  quantity: number;
  unit_price: number;
  total: number;
  hold_expires_at: string | null;
  paid_at: string | null;
  collected_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  code: string | null;
  server_now: string;
  payment_mode: 'online' | 'at_pickup';
  cancel_window_minutes: number;
  cancel_reason: string | null;
  refunds: OrderRefund[];
  offer: {
    id: string;
    title: string;
    title_ne: string | null;
    pickup_start: string | null;
    pickup_end: string | null;
  };
  vendor: {
    id: string;
    name: string;
    address: string | null;
    landmark: string | null;
    area: string | null;
    phone: string | null;
    lat: number | null;
    lng: number | null;
  };
  events: OrderEvent[];
  payments: PaymentAttempt[];
}

export interface OrderRefund {
  id: string;
  amount: number;
  status: 'requested' | 'done' | 'failed';
  manual: boolean;
  created_at: string;
  done_at: string | null;
}

export interface OrderListItem {
  id: string;
  status: OrderStatus;
  quantity: number;
  total: number;
  created_at: string;
  hold_expires_at: string | null;
  paid_at: string | null;
  offer_id: string;
  offer_title: string;
  offer_title_ne: string | null;
  vendor_name: string;
  pickup_start: string | null;
  pickup_end: string | null;
}

export interface PaymentHistoryItem {
  id: string;
  order_id: string;
  provider: Wallet;
  amount: number;
  status: PaymentAttempt['status'];
  created_at: string;
  verified_at: string | null;
  offer_title: string;
  offer_title_ne: string | null;
  vendor_name: string;
  refunds: {
    id: string;
    amount: number;
    status: 'requested' | 'done' | 'failed';
    created_at: string;
  }[];
}

export interface StartedPayment {
  payment_id: string;
  order_id: string;
  provider: Wallet;
  amount: number;
  checkout_url: string;
  app_return_url: string;
}

// --- payment-init + wallet browser -------------------------------------------------

export async function startPayment(orderId: string, provider: Wallet): Promise<StartedPayment> {
  const { data, error } = await supabase.functions.invoke<StartedPayment>('payment-init', {
    body: { order_id: orderId, provider },
  });
  if (error || !data) {
    let code = 'UNKNOWN';
    const ctx = (error as { context?: Response } | null)?.context;
    if (ctx && typeof ctx.json === 'function') {
      try {
        const body = (await ctx.json()) as { error?: string };
        if (body.error) code = body.error;
      } catch {
        // not JSON: keep UNKNOWN
      }
    }
    throw new AppError(isErrorCode(code) ? code : 'UNKNOWN');
  }
  return data;
}

/** Opens the wallet; resolves when the browser closes (redirect back or user closed it). */
export async function openCheckout(started: StartedPayment) {
  return WebBrowser.openAuthSessionAsync(
    started.checkout_url,
    started.app_return_url || APP_RETURN_URL,
  );
}

// --- resume after the app was killed ------------------------------------------------

const PENDING_KEY = 'pending-payment';

export interface PendingPayment {
  orderId: string;
  provider: Wallet;
  at: number;
}

export function savePendingPayment(p: PendingPayment) {
  appStorage.set(PENDING_KEY, JSON.stringify(p));
}

export function readPendingPayment(now = Date.now()): PendingPayment | null {
  const raw = appStorage.getString(PENDING_KEY);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PendingPayment;
    // A payment is settled or given up within a day (check-pending-payments).
    if (!p.orderId || !isFreshPending(p.at, now)) {
      clearPendingPayment();
      return null;
    }
    return p;
  } catch {
    clearPendingPayment();
    return null;
  }
}

export function clearPendingPayment() {
  appStorage.remove(PENDING_KEY);
}

// --- what C-14 / C-18 / C-19 show (pure, in paymentState.ts) -------------------------

export {
  cancelState,
  holdUntil,
  refundStage,
  verifyState,
  type CancelState,
  type RefundStage,
  type VerifyState,
} from './paymentState';

/** C-18 cancel (BR5): the server decides refund or CANCEL_WINDOW_PASSED. */
export async function cancelOrder(orderId: string) {
  const { data, error } = await supabase.rpc('cancel_order', { p_order_id: orderId });
  if (error) throw toAppError(error);
  return data as {
    order_id: string;
    status: string;
    refund: { id: string; amount: number } | null;
  };
}

// --- reads (my_order, my_orders, my_payments) ---------------------------------------

export const myOrderKey = (id: string | undefined) => ['my-order', id] as const;

export async function fetchMyOrder(id: string): Promise<MyOrder> {
  const { data, error } = await supabase.rpc('my_order', { p_order_id: id });
  if (error) throw toAppError(error);
  return data as MyOrder;
}

/**
 * One order, kept fresh by the orders channel (orders:id=eq.{id}, RLS limits
 * it to the customer's own rows) and by polling every pollMs as a fallback.
 */
export function useMyOrder(id: string | undefined, pollMs: number | false = false) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: myOrderKey(id),
    queryFn: () => fetchMyOrder(id!),
    enabled: !!id,
    refetchInterval: pollMs,
    gcTime: 7 * 24 * 60 * 60_000,
  });

  useEffect(() => {
    if (!id) return;
    const channel = supabase
      .channel(`order-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders', filter: `id=eq.${id}` },
        () => void qc.invalidateQueries({ queryKey: myOrderKey(id) }),
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [id, qc]);

  return q;
}

const PAGE = 20;

export function useMyOrders(tab: 'upcoming' | 'past') {
  return useInfiniteQuery({
    queryKey: ['my-orders', tab],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const { data, error } = await supabase.rpc('my_orders', {
        p_tab: tab,
        p_before: pageParam ?? undefined,
        p_limit: PAGE,
      });
      if (error) throw toAppError(error);
      return (data ?? []) as OrderListItem[];
    },
    getNextPageParam: (last) => (last.length === PAGE ? (last.at(-1)?.created_at ?? null) : null),
  });
}

export function useMyPayments() {
  return useInfiniteQuery({
    queryKey: ['my-payments'],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const { data, error } = await supabase.rpc('my_payments', {
        p_before: pageParam ?? undefined,
        p_limit: PAGE,
      });
      if (error) throw toAppError(error);
      return (data ?? []) as PaymentHistoryItem[];
    },
    getNextPageParam: (last) => (last.length === PAGE ? (last.at(-1)?.created_at ?? null) : null),
  });
}

/**
 * Keeps the customer's order list in step with the orders channel
 * (orders:customer_id=eq.{id}) for C-17.
 */
export function useOrdersChannel(customerId: string | undefined) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!customerId) return;
    const channel = supabase
      .channel(`orders-${customerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'orders', filter: `customer_id=eq.${customerId}` },
        () => void qc.invalidateQueries({ queryKey: ['my-orders'] }),
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [customerId, qc]);
}

// --- C-16 offline copy ----------------------------------------------------------------

/** What C-16 needs to show the code with no network (airplane mode). */
export interface SavedCode {
  orderId: string;
  code: string;
  quantity: number;
  title: string;
  title_ne: string | null;
  vendor: MyOrder['vendor'];
  pickup_start: string | null;
  pickup_end: string | null;
  status: OrderStatus;
}

const codeKey = (id: string) => `order-code:${id}`;

export function saveOrderCode(order: MyOrder) {
  if (!order.code) return;
  const saved: SavedCode = {
    orderId: order.id,
    code: order.code,
    quantity: order.quantity,
    title: order.offer.title,
    title_ne: order.offer.title_ne,
    vendor: order.vendor,
    pickup_start: order.offer.pickup_start,
    pickup_end: order.offer.pickup_end,
    status: order.status,
  };
  appStorage.set(codeKey(order.id), JSON.stringify(saved));
}

export function readOrderCode(id: string): SavedCode | null {
  const raw = appStorage.getString(codeKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SavedCode;
  } catch {
    return null;
  }
}
