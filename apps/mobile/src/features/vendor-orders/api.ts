import NetInfo from '@react-native-community/netinfo';
import { toAppError } from '@food-rescue/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Notifications from 'expo-notifications';
import { useEffect, useRef } from 'react';
import { Vibration } from 'react-native';

import i18n from '../../lib/i18n';
import { appStorage } from '../../lib/storage';
import { supabase } from '../../lib/supabase';
import { useMyVendor } from '../vendor-onboarding/hooks';
import {
  type ConfirmAnswer,
  enqueue,
  newlyPaid,
  type QueuedConfirm,
  type VendorOrderRow,
} from './logic';

/**
 * T8.2 vendor orders: V-13 list from vendor_orders (first name + last initial
 * only, N7), kept fresh by the orders:vendor_id channel with a 15 s poll
 * fallback; a new paid order rings (local notification with sound + vibrate).
 * V-14 confirm_pickup; offline confirms wait in a queue and sync on reconnect.
 */

const COLUMNS =
  'id, code, offer_title, quantity, total, status, payment_mode, pickup_start, pickup_end, collected_at, customer_name, paid_at, updated_at';

/** Today's work: open orders plus what finished in the last day. */
export async function fetchVendorOrders(): Promise<VendorOrderRow[]> {
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const { data, error } = await supabase
    .from('vendor_orders')
    .select(COLUMNS)
    .or(`status.eq.paid,updated_at.gte.${since}`)
    .order('pickup_start', { ascending: true })
    .limit(200);
  if (error) throw toAppError(error);
  return (data ?? []) as VendorOrderRow[];
}

export async function fetchVendorOrder(id: string): Promise<VendorOrderRow | null> {
  const { data, error } = await supabase
    .from('vendor_orders')
    .select(COLUMNS)
    .eq('id', id)
    .maybeSingle();
  if (error) throw toAppError(error);
  return (data as VendorOrderRow | null) ?? null;
}

export const vendorOrdersKey = ['vendor-orders'] as const;

export function useVendorOrders() {
  const qc = useQueryClient();
  const vendorId = useMyVendor().data?.id;
  const seen = useRef<Set<string> | null>(null);
  const joined = useRef(false);

  const q = useQuery({
    queryKey: vendorOrdersKey,
    queryFn: fetchVendorOrders,
    // Section 6: poll every 15 s while Realtime is not connected.
    refetchInterval: () => (joined.current ? false : 15_000),
  });

  // Ring for paid orders that are new since the last list.
  useEffect(() => {
    if (!q.data) return;
    const fresh = newlyPaid(seen.current, q.data);
    seen.current = new Set(q.data.filter((r) => r.status === 'paid').map((r) => r.id));
    if (fresh.length) void ring(fresh.length);
  }, [q.data]);

  useEffect(() => {
    if (!vendorId) return;
    const channel = supabase
      .channel(`vendor-orders-${vendorId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'orders', filter: `vendor_id=eq.${vendorId}` },
        () => {
          void qc.invalidateQueries({ queryKey: vendorOrdersKey });
          void qc.invalidateQueries({ queryKey: ['vendor_dashboard'] });
        },
      )
      .subscribe((status) => {
        joined.current = status === 'SUBSCRIBED';
      });
    return () => {
      joined.current = false;
      void supabase.removeChannel(channel);
    };
  }, [vendorId, qc]);

  return q;
}

async function ring(count: number) {
  Vibration.vibrate([0, 300, 150, 300]);
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: i18n.t('vendorOrders.newOrderTitle', { count }),
        body: i18n.t('vendorOrders.newOrderBody'),
        sound: true,
      },
      trigger: null,
    });
  } catch {
    // notifications not allowed: the vibration and the list still show it
  }
}

export async function confirmPickup(orderId: string | null, code: string): Promise<ConfirmAnswer> {
  const { data, error } = await supabase.rpc('confirm_pickup', {
    p_order_id: orderId ?? undefined,
    p_code: code,
  });
  if (error) throw toAppError(error);
  return data as ConfirmAnswer;
}

export async function vendorCancelOrder(orderId: string, reason: string) {
  const { data, error } = await supabase.rpc('vendor_cancel_order', {
    p_order_id: orderId,
    p_reason: reason,
  });
  if (error) throw toAppError(error);
  return data as { status: string; strikes_30d: number; strike_limit: number };
}

// --- offline confirms (V-14 "will sync") ---------------------------------------------

const QUEUE_KEY = 'pending-confirms';

export function readConfirmQueue(): QueuedConfirm[] {
  try {
    return JSON.parse(appStorage.getString(QUEUE_KEY) ?? '[]') as QueuedConfirm[];
  } catch {
    return [];
  }
}

function writeConfirmQueue(q: QueuedConfirm[]) {
  if (q.length) appStorage.set(QUEUE_KEY, JSON.stringify(q));
  else appStorage.remove(QUEUE_KEY);
}

export function queueConfirm(orderId: string | null, code: string) {
  writeConfirmQueue(enqueue(readConfirmQueue(), { orderId, code, at: Date.now() }));
}

/** Sends waiting confirms; keeps the ones that still cannot reach the server. */
export async function syncConfirmQueue(): Promise<ConfirmAnswer[]> {
  const queue = readConfirmQueue();
  if (!queue.length) return [];
  const left: QueuedConfirm[] = [];
  const answers: ConfirmAnswer[] = [];
  for (const item of queue) {
    try {
      answers.push(await confirmPickup(item.orderId, item.code));
    } catch {
      left.push(item);
    }
  }
  writeConfirmQueue(left);
  return answers;
}

/** Syncs waiting confirms whenever the phone comes back online. */
export function useConfirmSync(onSynced?: (answers: ConfirmAnswer[]) => void) {
  const qc = useQueryClient();
  useEffect(() => {
    const run = () =>
      void syncConfirmQueue().then((answers) => {
        if (!answers.length) return;
        void qc.invalidateQueries({ queryKey: vendorOrdersKey });
        onSynced?.(answers);
      });
    run();
    return NetInfo.addEventListener((s) => {
      if (s.isConnected) run();
    });
  }, [qc, onSynced]);
}
