export const ORDER_STATUSES = [
  'pending_payment',
  'paid',
  'collected',
  'no_show',
  'cancelled_by_customer',
  'cancelled_by_vendor',
  'refunded',
  'expired_hold',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Allowed moves, mirroring transition_order() (plan section 4). */
export const ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  pending_payment: ['paid', 'expired_hold'],
  paid: ['collected', 'no_show', 'cancelled_by_customer', 'cancelled_by_vendor'],
  collected: ['refunded'],
  no_show: ['refunded'],
  cancelled_by_customer: ['refunded'],
  cancelled_by_vendor: ['refunded'],
  refunded: [],
  // Late money only (T7.5): a payment confirmed after the hold expired is
  // honoured when the units are still free. payment-verify does this, nobody else.
  expired_hold: ['paid'],
};

/**
 * End states for people: nothing they or the vendor do moves them on.
 * (expired_hold can only be revived by late money, see above.)
 */
export const ORDER_TERMINAL_STATUSES: readonly OrderStatus[] = ['refunded', 'expired_hold'];

/** Statuses that count as "open" (block offer or account deletion). */
export const OPEN_ORDER_STATUSES: readonly OrderStatus[] = ['pending_payment', 'paid'];

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}
