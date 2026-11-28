import type { OrderStatus } from '@food-rescue/shared';

/** Pure parts of V-13 / V-14 (T8.2), kept apart so Jest needs no mocks. */

export type PickupTab = 'waiting' | 'collected' | 'missed';

export interface VendorOrderRow {
  id: string;
  code: string | null;
  offer_title: string;
  quantity: number;
  total: number;
  status: OrderStatus;
  payment_mode: 'online' | 'at_pickup';
  pickup_start: string | null;
  pickup_end: string | null;
  collected_at: string | null;
  customer_name: string | null;
  paid_at: string | null;
  updated_at: string;
}

/** Waiting = paid; Collected = collected; Missed = no-show. */
export function tabOf(status: OrderStatus): PickupTab | null {
  if (status === 'paid') return 'waiting';
  if (status === 'collected') return 'collected';
  if (status === 'no_show') return 'missed';
  return null;
}

export function splitTabs(rows: VendorOrderRow[]): Record<PickupTab, VendorOrderRow[]> {
  const out: Record<PickupTab, VendorOrderRow[]> = { waiting: [], collected: [], missed: [] };
  for (const r of rows) {
    const t = tabOf(r.status);
    if (t) out[t].push(r);
  }
  // Waiting: soonest pickup first. Done ones: newest first.
  out.waiting.sort((a, b) => (a.pickup_start ?? '').localeCompare(b.pickup_start ?? ''));
  out.collected.sort((a, b) => (b.collected_at ?? '').localeCompare(a.collected_at ?? ''));
  out.missed.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return out;
}

/** Paid orders that were not in the last list: ring for these (V-13 "new order" sound). */
export function newlyPaid(before: Set<string> | null, rows: VendorOrderRow[]): string[] {
  if (before === null) return []; // first load: no sound for what was already there
  return rows.filter((r) => r.status === 'paid' && !before.has(r.id)).map((r) => r.id);
}

/** A 6-digit code from a typed value or a scanned QR (which holds the code). */
export function readCode(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

export type ConfirmError =
  | 'CODE_INVALID'
  | 'CODE_LOCKED'
  | 'OUTSIDE_PICKUP_WINDOW'
  | 'ALREADY_COLLECTED';

export interface ConfirmAnswer {
  ok: boolean;
  error?: ConfirmError;
  tries_left?: number;
  locked_until?: string;
  order?: {
    id: string;
    quantity: number;
    total: number;
    offer_title: string;
    payment_mode: string;
  };
}

/** Offline confirms wait here (V-14 amber "will sync" state). */
export interface QueuedConfirm {
  orderId: string | null;
  code: string;
  at: number;
}

/** Adds a confirm unless the same code is already waiting. */
export function enqueue(queue: QueuedConfirm[], item: QueuedConfirm): QueuedConfirm[] {
  if (queue.some((q) => q.code === item.code && q.orderId === item.orderId)) return queue;
  return [...queue, item];
}
