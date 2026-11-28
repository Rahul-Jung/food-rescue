import { cancelState, holdUntil, isFreshPending, refundStage, verifyState } from '../paymentState';

describe('cancelState (C-18, BR5)', () => {
  const at = (minutesBeforeStart: number) => ({
    status: 'paid' as const,
    server_now: '2026-11-28T10:00:00Z',
    cancel_window_minutes: 60,
    offer: {
      pickup_start: new Date(
        Date.parse('2026-11-28T10:00:00Z') + minutesBeforeStart * 60_000,
      ).toISOString(),
    },
  });
  const loaded = Date.parse('2026-11-28T08:00:00Z'); // phone clock is 2 h off; only the gap counts

  it('61 min before pickup start: refund', () => {
    expect(cancelState(at(61), loaded, loaded)).toBe('refund');
  });
  it('59 min before pickup start: too late (CANCEL_WINDOW_PASSED)', () => {
    expect(cancelState(at(59), loaded, loaded)).toBe('too_late');
  });
  it('time passing on the phone moves it past the window', () => {
    expect(cancelState(at(61), loaded + 2 * 60_000, loaded)).toBe('too_late');
  });
  it('only paid orders can be cancelled', () => {
    expect(cancelState({ ...at(120), status: 'collected' }, loaded, loaded)).toBe(
      'not_cancellable',
    );
  });
});

describe('refundStage (C-19)', () => {
  it('Requested, Processing (manual queue), Refunded, Failed', () => {
    expect(refundStage({ status: 'requested', manual: false })).toBe('requested');
    expect(refundStage({ status: 'requested', manual: true })).toBe('processing');
    expect(refundStage({ status: 'done', manual: true })).toBe('refunded');
    expect(refundStage({ status: 'failed', manual: false })).toBe('failed');
  });
});

describe('verifyState (C-14)', () => {
  it('paid order goes to the pickup code', () => {
    expect(verifyState({ status: 'paid', payments: [{ status: 'verified' }] })).toBe('paid');
    expect(verifyState({ status: 'collected', payments: [{ status: 'verified' }] })).toBe('paid');
  });

  it('keeps waiting while the latest attempt is still open', () => {
    expect(verifyState({ status: 'pending_payment', payments: [{ status: 'initiated' }] })).toBe(
      'waiting',
    );
  });

  it('failed latest attempt with the hold on shows C-15', () => {
    expect(
      verifyState({
        status: 'pending_payment',
        payments: [{ status: 'initiated' }, { status: 'failed' }],
      }),
    ).toBe('failed');
  });

  it('a failed attempt followed by a new one keeps waiting (history: failed then paid)', () => {
    expect(
      verifyState({
        status: 'pending_payment',
        payments: [{ status: 'failed' }, { status: 'initiated' }],
      }),
    ).toBe('waiting');
  });

  it('hold ended: refund if money arrived, else expired', () => {
    expect(verifyState({ status: 'expired_hold', payments: [{ status: 'verified' }] })).toBe(
      'refund',
    );
    expect(verifyState({ status: 'expired_hold', payments: [{ status: 'failed' }] })).toBe(
      'expired',
    );
  });
});

describe('holdUntil', () => {
  it('counts down by the server clock, not the phone clock', () => {
    const phoneNow = Date.parse('2026-11-17T10:00:00Z');
    const until = holdUntil(
      { hold_expires_at: '2026-11-17T10:07:00Z', server_now: '2026-11-17T10:05:00Z' },
      phoneNow,
    );
    expect(until?.toISOString()).toBe('2026-11-17T10:02:00.000Z');
  });

  it('no hold, no countdown', () => {
    expect(holdUntil({ hold_expires_at: null, server_now: '2026-11-17T10:05:00Z' })).toBeNull();
  });
});

describe('isFreshPending (resume on app open)', () => {
  it('resumes within a day only', () => {
    const now = Date.parse('2026-11-17T10:00:00Z');
    expect(isFreshPending(now - 60_000, now)).toBe(true);
    expect(isFreshPending(now - 25 * 60 * 60_000, now)).toBe(false);
  });
});
