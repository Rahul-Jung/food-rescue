import type { OrderStatus } from '@food-rescue/shared';

/** Pure parts of the C-14 / C-15 flow (T7.6), kept apart so Jest needs no mocks. */

export interface AttemptLike {
  status: 'initiated' | 'verified' | 'failed' | 'refunded' | 'partially_refunded';
}

export type VerifyState = 'paid' | 'failed' | 'refund' | 'expired' | 'waiting';

/**
 * paid: go to C-16. failed: latest attempt failed and the hold is still on
 * (C-15). refund: money came too late and is being refunded. expired: hold
 * over with no payment. waiting: keep checking.
 */
export function verifyState(order: { status: OrderStatus; payments: AttemptLike[] }): VerifyState {
  if (order.status === 'paid' || order.status === 'collected' || order.status === 'no_show') {
    return 'paid';
  }
  if (order.status === 'expired_hold') {
    return order.payments.some((p) => p.status === 'verified' || p.status === 'refunded')
      ? 'refund'
      : 'expired';
  }
  if (order.status === 'pending_payment') {
    const latest = order.payments.at(-1);
    return !latest || latest.status === 'failed' ? 'failed' : 'waiting';
  }
  return 'expired';
}

/** Hold end by the server's clock: phone time + (hold end - server now). */
export function holdUntil(
  order: { hold_expires_at: string | null; server_now: string },
  phoneNow = Date.now(),
): Date | null {
  if (!order.hold_expires_at) return null;
  return new Date(
    phoneNow + (new Date(order.hold_expires_at).getTime() - new Date(order.server_now).getTime()),
  );
}

/** A saved "payment in progress" is only worth resuming for a day. */
export function isFreshPending(at: number, now = Date.now()): boolean {
  return Number.isFinite(at) && now - at <= 24 * 60 * 60_000;
}
