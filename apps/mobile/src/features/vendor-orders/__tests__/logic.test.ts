import { enqueue, newlyPaid, readCode, splitTabs, tabOf, type VendorOrderRow } from '../logic';

function row(over: Partial<VendorOrderRow>): VendorOrderRow {
  return {
    id: 'o1',
    code: '123456',
    offer_title: 'Momo',
    quantity: 1,
    total: 30000,
    status: 'paid',
    payment_mode: 'online',
    pickup_start: '2026-11-28T11:00:00Z',
    pickup_end: '2026-11-28T13:00:00Z',
    collected_at: null,
    customer_name: 'Sita K.',
    paid_at: '2026-11-28T09:00:00Z',
    updated_at: '2026-11-28T09:00:00Z',
    ...over,
  };
}

describe('V-13 tabs', () => {
  it('Waiting = paid, Collected = collected, Missed = no-show; others hidden', () => {
    expect(tabOf('paid')).toBe('waiting');
    expect(tabOf('collected')).toBe('collected');
    expect(tabOf('no_show')).toBe('missed');
    expect(tabOf('cancelled_by_vendor')).toBeNull();
  });

  it('sorts waiting by pickup start, soonest first', () => {
    const t = splitTabs([
      row({ id: 'late', pickup_start: '2026-11-28T15:00:00Z' }),
      row({ id: 'soon', pickup_start: '2026-11-28T10:00:00Z' }),
      row({ id: 'done', status: 'collected', collected_at: '2026-11-28T11:30:00Z' }),
    ]);
    expect(t.waiting.map((r) => r.id)).toEqual(['soon', 'late']);
    expect(t.collected.map((r) => r.id)).toEqual(['done']);
    expect(t.missed).toEqual([]);
  });
});

describe('new order sound', () => {
  it('does not ring on the first load', () => {
    expect(newlyPaid(null, [row({ id: 'a' })])).toEqual([]);
  });
  it('rings only for paid orders that were not there before', () => {
    const before = new Set(['a']);
    expect(
      newlyPaid(before, [
        row({ id: 'a' }),
        row({ id: 'b' }),
        row({ id: 'c', status: 'collected' }),
      ]),
    ).toEqual(['b']);
  });
});

describe('V-14 code', () => {
  it('reads 6 digits from typed text or a scanned QR', () => {
    expect(readCode('482 913')).toBe('482913');
    expect(readCode('482913')).toBe('482913');
    expect(readCode('12345')).toBeNull();
    expect(readCode('1234567')).toBeNull();
  });
  it('offline queue keeps one entry per code', () => {
    const q1 = enqueue([], { orderId: null, code: '111111', at: 1 });
    const q2 = enqueue(q1, { orderId: null, code: '111111', at: 2 });
    const q3 = enqueue(q2, { orderId: 'o2', code: '222222', at: 3 });
    expect(q2).toHaveLength(1);
    expect(q3).toHaveLength(2);
  });
});
