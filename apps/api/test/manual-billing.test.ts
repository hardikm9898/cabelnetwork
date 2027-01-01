import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualBillingService } from '../src/modules/finance/manual-billing.service';
import { createHarness, Harness } from './support/harness';
import { balance, customerWithSubscription, expectBooksBalance, idem, invoicesOf, monthStart, pay, runBilling, setupSociety } from './support/finance';

/** Cable bills made by hand, switched per customer (owner's request 2027-01-01). */
describe('manual billing', () => {
  let h: Harness;
  let society: string;
  beforeAll(async () => {
    h = await createHarness();
    society = await setupSociety(h, 'Manual Nagar');
  });
  afterAll(() => h.close());

  const live = async (id: string) => (await invoicesOf(h, id)).filter((i) => i.status !== 'CANCELLED').map((i) => i.periodStart);
  const terms = (subId: string, body: Record<string, unknown>) => h.as(h.superAdminToken).patch(`/api/v1/subscriptions/${subId}`, { reason: 'Owner decides', ...body }).expect(200);
  const bill = (id: string, periodStart: string, months = 1) => h.as(h.superAdminToken).post(`/api/v1/customers/${id}/invoices`, { periodStart, months }, idem());

  it('the command makes everyone manual and removes only that month; paid money becomes advance', async () => {
    const { customer: a } = await customerWithSubscription(h, society, { monthlyRate: '300', startDate: monthStart(-1) });
    const { customer: b } = await customerWithSubscription(h, society, { monthlyRate: '200', startDate: monthStart(0) });
    await runBilling(h);
    await pay(h, h.superAdminToken, b.id, '200').expect(201);

    const svc = h.app.get(ManualBillingService);
    const plan = await svc.plan(monthStart(0));
    expect(plan).toMatchObject({ toManual: 2, total: '500.00', paid: '200.00' });
    expect(await live(a.id)).toHaveLength(2); // a report changes nothing

    const admin = await h.db.selectFrom('users').select('id').where('role', '=', 'SUPER_ADMIN').executeTakeFirstOrThrow();
    const actor = { id: admin.id, role: 'SUPER_ADMIN' as const, fullName: 'Owner', sessionId: randomUUID(), deviceId: null, mustChangePassword: false };
    expect(await svc.apply(monthStart(0), actor)).toEqual({ switched: 2, cancelled: 2, errors: [] });

    expect(await live(a.id)).toEqual([monthStart(-1)]);
    expect(await live(b.id)).toEqual([]);
    expect(await balance(h, b.id)).toMatchObject({ advance: '200.00' });
    // Neither today's run nor next month's makes a bill.
    await runBilling(h);
    await runBilling(h, monthStart(1));
    expect(await live(a.id)).toEqual([monthStart(-1)]);

    // A new rate starts with the month that is free again, and the bill made by hand uses it.
    await h.as(h.superAdminToken).post(`/api/v1/customers/${a.id}/monthly-charge`, { monthlyRate: '350' }).expect(200);
    expect((await bill(a.id, monthStart(0))).body.data).toMatchObject({ total: '350.00' });
    // The advance settles b's bill.
    expect((await bill(b.id, monthStart(0))).body.data).toMatchObject({ status: 'PAID' });
    await expectBooksBalance(h);
  });

  it('back to automatic: from next month, or from this month; billed months and old gaps are left alone', async () => {
    const make = async () => customerWithSubscription(h, society, { monthlyRate: '100', billingMode: 'MANUAL' });
    const next = await make();
    await terms(next.subscription.id, { billingMode: 'AUTO' });
    const current = await make();
    await terms(current.subscription.id, { billingMode: 'AUTO', autoFrom: 'CURRENT' });
    const billed = await make();
    await bill(billed.customer.id, monthStart(0)).expect(201);
    await terms(billed.subscription.id, { billingMode: 'AUTO', autoFrom: 'CURRENT' });
    await runBilling(h);
    expect(await live(next.customer.id)).toEqual([]);
    expect(await live(current.customer.id)).toEqual([monthStart(0)]);
    expect(await live(billed.customer.id)).toEqual([monthStart(0)]);
    await runBilling(h, monthStart(1));
    for (const c of [current, billed]) expect(await live(c.customer.id)).toEqual([monthStart(0), monthStart(1)]);
    expect(await live(next.customer.id)).toEqual([monthStart(1)]);

    // This month's bill cancelled, then manual and back: "this month" bills it again.
    const again = await customerWithSubscription(h, society, { monthlyRate: '100', startDate: monthStart(0) });
    await runBilling(h);
    const [inv] = await invoicesOf(h, again.customer.id);
    await h.as(h.superAdminToken).post(`/api/v1/invoices/${inv!.id}/cancel`, { reason: 'Mistake' }, idem()).expect(200);
    await terms(again.subscription.id, { billingMode: 'MANUAL' });
    await terms(again.subscription.id, { billingMode: 'AUTO', autoFrom: 'CURRENT' });
    await runBilling(h);
    expect(await live(again.customer.id)).toEqual([monthStart(0)]);
  });

  it('re-bill raises the bills of a manual customer again, from the chosen month only', async () => {
    const { customer, subscription } = await customerWithSubscription(h, society, { monthlyRate: '100', billingMode: 'MANUAL' });
    await bill(customer.id, monthStart(-1), 2).expect(201);
    const inside = await h.as(h.superAdminToken).post(`/api/v1/subscriptions/${subscription.id}/rebill`, { effectiveFrom: monthStart(0), monthlyRate: '150', reason: 'New rate' }, idem());
    expect(inside.body.error.code).toBe('PERIOD_ALREADY_BILLED');
    const res = await h.as(h.superAdminToken).post(`/api/v1/subscriptions/${subscription.id}/rebill`, { effectiveFrom: monthStart(-1), monthlyRate: '150', reason: 'New rate' }, idem());
    expect(res.body.data).toMatchObject({ cancelled: 1, created: 2 });
    expect(await live(customer.id)).toEqual([monthStart(-1), monthStart(0)]); // month -2 was never billed and stays so
    expect(await balance(h, customer.id)).toMatchObject({ outstanding: '300.00' });
    expect(res.body.data.subscription).toMatchObject({ billingMode: 'MANUAL' });
    expect((await bill(customer.id, monthStart(1))).status).toBe(201);
    await expectBooksBalance(h);
  });
});
