import { toDigits, type Digits, type Locale } from './digits';

export const NPT_TIME_ZONE = 'Asia/Kathmandu';
/** Nepal is UTC+05:45 all year (no DST), so a fixed offset avoids relying on Intl time zones in Hermes. */
export const NPT_OFFSET_MINUTES = 5 * 60 + 45;

export interface NptParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  weekday: number; // 0 = Sunday, same as vendor_hours.day_of_week
}

function toDate(value: Date | string): Date {
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) throw new RangeError('invalid date');
  return d;
}

/** Wall-clock parts in Nepal for an instant. */
export function nptParts(value: Date | string): NptParts {
  const shifted = new Date(toDate(value).getTime() + NPT_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay(),
  };
}

/** Everyday Nepali part of day, placed before the time. */
function nepaliDayPart(hour: number): string {
  if (hour >= 4 && hour < 12) return 'बिहान';
  if (hour >= 12 && hour < 17) return 'दिउँसो';
  if (hour >= 17 && hour < 20) return 'साँझ';
  return 'राति';
}

/** "5:30 PM" / "साँझ ५:३०", always in Asia/Kathmandu. */
export function formatTime(
  value: Date | string,
  locale: Locale = 'en',
  digits: Digits = 'latin',
): string {
  const { hour, minute } = nptParts(value);
  return formatHourMinute(hour, minute, locale, digits);
}

function formatHourMinute(hour: number, minute: number, locale: Locale, digits: Digits): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const clock = toDigits(`${h12}:${String(minute).padStart(2, '0')}`, digits);
  if (locale === 'ne') return `${nepaliDayPart(hour)} ${clock}`;
  return `${clock} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** A wall-clock "HH:MM" split into 12-hour parts; null when not a valid time. */
export function clockTo12h(hhmm: string): { hour: number; minute: number; pm: boolean } | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  return { hour: h % 12 === 0 ? 12 : h % 12, minute: Number(m[2]), pm: h >= 12 };
}

/** 12-hour parts back to "HH:MM" (hour 1-12). */
export function clockFrom12h(hour: number, minute: number, pm: boolean): string {
  const h = (hour % 12) + (pm ? 12 : 0);
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** "17:30" shown as "5:30 PM" / "साँझ ५:३०"; an invalid value is returned as typed. */
export function formatClock(hhmm: string, locale: Locale = 'en', digits: Digits = 'latin'): string {
  const p = clockTo12h(hhmm);
  if (!p) return hhmm;
  const hour = (p.hour % 12) + (p.pm ? 12 : 0);
  return formatHourMinute(hour, p.minute, locale, digits);
}

/** "5:30 PM - 7:00 PM" for a pickup window. */
export function formatTimeRange(
  start: Date | string,
  end: Date | string,
  locale: Locale = 'en',
  digits: Digits = 'latin',
): string {
  return `${formatTime(start, locale, digits)} - ${formatTime(end, locale, digits)}`;
}

const MONTHS_EN = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** "17 Nov, 5:30 PM" / "११/१७, साँझ ५:३०" in Asia/Kathmandu (order timeline, payment history). */
export function formatDateTime(
  value: Date | string,
  locale: Locale = 'en',
  digits: Digits = 'latin',
): string {
  const p = nptParts(value);
  const time = formatTime(value, locale, digits);
  if (locale === 'ne') return `${toDigits(`${p.month}/${p.day}`, digits)}, ${time}`;
  return `${toDigits(String(p.day), digits)} ${MONTHS_EN[p.month - 1]}, ${time}`;
}
