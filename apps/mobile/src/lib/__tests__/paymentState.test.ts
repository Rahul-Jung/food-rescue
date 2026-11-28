import { holdUntil, isFreshPending, verifyState } from '../paymentState';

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
