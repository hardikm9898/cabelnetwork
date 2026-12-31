import { periodLabel } from './billing';
import { addDays, isBusinessDate } from './dates';

/**
 * Last day of an internet plan sold for `months` months from `start` (any day of the month):
 * 15 Jan + 1 month → 14 Feb. When the target month is shorter, its last day counts as the same
 * day: 31 Jan + 1 month → 27 Feb.
 */
export function internetEndDate(start: string, months: number): string {
  if (!isBusinessDate(start)) throw new RangeError(`Invalid date: ${start}`);
  if (!Number.isInteger(months) || months < 1 || months > 24) throw new RangeError('A plan lasts 1–24 months');
  const [y, m, d] = start.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  const next = new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
  return addDays(next, -1);
}

/** What a bill is for, in words: "Nov 2026", "Internet 15 Nov 2026 – 14 Dec 2026", "Previous balance". */
export function billLabel(b: { kind: string | null; service?: string | null; periodStart: string | null; periodEnd: string | null }): string {
  if (b.kind === 'OPENING_BALANCE') return 'Previous balance';
  const prefix = b.service === 'INTERNET' ? 'Internet ' : '';
  if (b.periodStart && b.periodEnd) return `${prefix}${periodLabel(b.periodStart, b.periodEnd)}`;
  return prefix ? 'Internet charge' : 'Adjustment';
}

/** "1 month", "6 months", "1 year". */
export function durationLabel(months: number): string {
  if (months % 12 === 0) return months === 12 ? '1 year' : `${months / 12} years`;
  return months === 1 ? '1 month' : `${months} months`;
}
