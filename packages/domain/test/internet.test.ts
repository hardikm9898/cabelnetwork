import { describe, expect, it } from 'vitest';
import { billLabel, durationLabel, internetEndDate, planAllocation } from '../src';

describe('internetEndDate', () => {
  it.each([
    ['2026-01-15', 1, '2026-02-14'],
    ['2026-01-01', 1, '2026-01-31'],
    ['2026-01-31', 1, '2026-02-27'],
    ['2026-08-31', 6, '2027-02-27'],
    ['2026-07-10', 6, '2027-01-09'],
    ['2026-12-30', 12, '2027-12-29'],
    ['2028-02-29', 12, '2029-02-27'],
  ])('%s + %i month(s) ends on %s', (start, months, end) => expect(internetEndDate(start, months)).toBe(end));

  it('refuses wrong dates and lengths', () => {
    expect(() => internetEndDate('2026-02-30', 1)).toThrow();
    expect(() => internetEndDate('2026-02-01', 0)).toThrow();
    expect(() => internetEndDate('2026-02-01', 25)).toThrow();
  });
});

describe('labels', () => {
  it('names the service on the bill', () => {
    expect(billLabel({ kind: 'SUBSCRIPTION', service: 'CABLE', periodStart: '2026-11-01', periodEnd: '2026-11-30' })).toBe('Nov 2026');
    expect(billLabel({ kind: 'INTERNET', service: 'INTERNET', periodStart: '2026-11-15', periodEnd: '2026-12-14' })).toMatch(/^Internet 15 Nov 2026/);
    expect(billLabel({ kind: 'OPENING_BALANCE', service: 'CABLE', periodStart: null, periodEnd: null })).toBe('Previous balance');
    expect(billLabel({ kind: 'DEBIT_ADJUSTMENT', service: 'INTERNET', periodStart: null, periodEnd: null })).toBe('Internet charge');
    expect(billLabel({ kind: 'DEBIT_ADJUSTMENT', service: 'CABLE', periodStart: null, periodEnd: null })).toBe('Adjustment');
  });
  it('names the length', () => expect([1, 6, 12, 24].map(durationLabel)).toEqual(['1 month', '6 months', '1 year', '2 years']));
});

describe('planAllocation with a service', () => {
  const bills = () => [
    { id: 'cable1', remaining: 300n, service: 'CABLE' as const },
    { id: 'cable2', remaining: 300n, service: 'CABLE' as const },
    { id: 'net', remaining: 500n, service: 'INTERNET' as const },
  ];
  const plan = (credits: Parameters<typeof planAllocation>[0]) => planAllocation(credits, bills()).map((a) => [a.invoiceId, a.amount]);

  it('settles that service first, then the oldest bill', () => {
    expect(plan([{ ref: 'p', remaining: 600n, service: 'INTERNET' }])).toEqual([
      ['net', 500n],
      ['cable1', 100n],
    ]);
  });
  it('without a service pays the oldest bill first', () => {
    expect(plan([{ ref: 'p', remaining: 400n }])).toEqual([
      ['cable1', 300n],
      ['cable2', 100n],
    ]);
  });
});
