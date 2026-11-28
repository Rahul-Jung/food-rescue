import { formatDateTime } from './time';

describe('formatDateTime', () => {
  // 11:45 UTC = 5:30 PM in Nepal (UTC+05:45).
  const at = '2026-11-17T11:45:00Z';

  it('shows day, month and 12-hour time in Nepal time', () => {
    expect(formatDateTime(at)).toBe('17 Nov, 5:30 PM');
  });

  it('Nepali with Devanagari digits', () => {
    expect(formatDateTime(at, 'ne', 'devanagari')).toBe('११/१७, साँझ ५:३०');
  });

  it('rolls over the date at Nepal midnight, not UTC', () => {
    expect(formatDateTime('2026-11-17T18:30:00Z')).toBe('18 Nov, 12:15 AM');
  });
});
