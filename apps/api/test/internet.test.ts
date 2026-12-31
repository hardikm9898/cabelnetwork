import { randomUUID } from 'node:crypto';
import { addDays, internetEndDate } from '@cablenet/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JobsService } from '../src/modules/finance/jobs.service';
import { createAgent, createCustomer, createHarness, Harness } from './support/harness';
import { balance, customerWithSubscription, expectBooksBalance, idem, invoicesOf, pay, runBilling, setupSociety, today } from './support/finance';

interface Term {
  id: string;
  status: string;
  price: string;
  listPrice: string;
  startDate: string;
  endDate: string;
  amountPaid: string;
  balance: string;
  autoRenew: boolean;
  invoiceId: string;
}

/** Internet plans (owner's request 2026-12-30). */
describe('internet plans', () => {
  let h: Harness;
  let society: string;
  let plan6: string;
  let plan12: string;
  let agent: Awaited<ReturnType<typeof createAgent>>;

  beforeAll(async () => {
    h = await createHarness();
    agent = await createAgent(h, 'NET1');
    society = await setupSociety(h, 'Net Nagar', agent.id);
    const res = await sa()
      .post('/api/v1/internet/plans', { name: 'Fiber', speedMbps: 100, prices: [{ durationMonths: 6, price: '3000' }, { durationMonths: 12, price: '5500' }] })
      .expect(201);
    [plan6, plan12] = res.body.data.map((p: { id: string }) => p.id);
  });
  afterAll(() => h.close());

  const sa = () => h.as(h.superAdminToken);
  const a = () => h.as(agent.token);
  const sell = (customerId: string, body: Record<string, unknown> = {}) =>
    // Plans here stop at their end unless a test is about renewal.
    sa().post(`/api/v1/customers/${customerId}/internet`, { planId: plan6, startDate: today(), autoRenew: false, ...body }, idem());
  const sold = async (customerId: string, body: Record<string, unknown> = {}) => (await sell(customerId, body).expect(201)).body.data as Term;
  const edit = (id: string, body: Record<string, unknown>) => sa().post(`/api/v1/internet/subscriptions/${id}/edit`, { reason: 'Correction', ...body }, idem());
  const terms = async (customerId: string) => (await sa().get(`/api/v1/customers/${customerId}/internet`).expect(200)).body.data as Term[];
  const dues = async (customerId: string) => ((await balance(h, customerId)) as unknown as { dues: { cable: string; internet: string } }).dues;
  const internetOnly = async () => (await createCustomer(h, society)).id as string;
  /** Cable at ₹300 a month, three months due (₹900). */
  const cableCustomer = async () => {
    const { customer } = await customerWithSubscription(h, society, { monthlyRate: '300' });
    await runBilling(h);
    return customer.id as string;
  };

  describe('price list', () => {
    it('refuses a duplicate, can be edited, switched off and deleted; sold plans keep their price', async () => {
      const create = (body: object) => sa().post('/api/v1/internet/plans', body);
      const one = (await create({ name: 'Basic', speedMbps: 30, prices: [{ durationMonths: 1, price: '400' }] }).expect(201)).body.data[0];
      expect((await create({ name: 'basic', speedMbps: 30, prices: [{ durationMonths: 1, price: '450' }] })).body.error.code).toBe('INTERNET_PLAN_EXISTS');

      const c = await internetOnly();
      await sold(c, { planId: one.id });
      await sa().patch(`/api/v1/internet/plans/${one.id}`, { price: '450' }).expect(200);
      expect((await terms(c))[0]).toMatchObject({ price: '400.00', listPrice: '400.00' });
      const list = (await sa().get('/api/v1/internet/plans').expect(200)).body.data;
      expect(list.find((p: { id: string }) => p.id === one.id)).toMatchObject({ price: '450.00', customers: 1, active: true });

      await sa().patch(`/api/v1/internet/plans/${one.id}`, { active: false }).expect(200);
      expect((await sell(await internetOnly(), { planId: one.id })).body.error.code).toBe('INTERNET_PLAN_OFF');
      await sa().post(`/api/v1/internet/plans/${one.id}/delete`, { reason: 'Not sold any more' }).expect(200);
      expect((await sa().get('/api/v1/internet/plans')).body.data.some((p: { id: string }) => p.id === one.id)).toBe(false);
      expect((await terms(c))[0]!.status).toBe('ACTIVE');
      // The same plan can be added again after deleting it.
      await create({ name: 'Basic', speedMbps: 30, prices: [{ durationMonths: 1, price: '500' }] }).expect(201);
    });

    it('agents see only plans on sale and cannot change the price list', async () => {
      const off = (await sa().post('/api/v1/internet/plans', { name: 'Old', speedMbps: 10, prices: [{ durationMonths: 1, price: '200' }] }).expect(201)).body.data[0].id as string;
      await sa().patch(`/api/v1/internet/plans/${off}`, { active: false }).expect(200);
      const ids = (await a().get('/api/v1/internet/plans').expect(200)).body.data.map((p: { id: string }) => p.id);
      expect(ids).toEqual(expect.arrayContaining([plan6, plan12]));
      expect(ids).not.toContain(off);
      await a().post('/api/v1/internet/plans', { name: 'Mine', speedMbps: 10, prices: [{ durationMonths: 1, price: '1' }] }).expect(403);
      await a().patch(`/api/v1/internet/plans/${plan6}`, { price: '1' }).expect(403);
      await a().post(`/api/v1/internet/plans/${plan6}/delete`, { reason: 'Nope' }).expect(403);
    });
  });

  describe('agents sell and change plans', () => {
    const notices = async () => (await sa().get('/api/v1/notifications?pageSize=100').expect(200)).body.data as { type: string; body: string }[];
    const agentSell = (customerId: string, body: Record<string, unknown> = {}) => a().post(`/api/v1/customers/${customerId}/internet`, { planId: plan6, startDate: today(), ...body }, idem());
    const agentEdit = (id: string, body: Record<string, unknown>) => a().post(`/api/v1/internet/subscriptions/${id}/edit`, { reason: 'Customer changed the plan', ...body }, idem());

    it('sells to an own customer, and changing the plan makes the bill again with the money paid; the office is told', async () => {
      const c = await createCustomer(h, society);
      const t = (await agentSell(c.id, { price: '2800' }).expect(201)).body.data as Term;
      // Without a choice, the next bill comes by itself when the plan ends.
      expect(t).toMatchObject({ price: '2800.00', autoRenew: true, status: 'ACTIVE' });
      await pay(h, h.superAdminToken, c.id, '1000').expect(201);
      const year = (await agentEdit(t.id, { planId: plan12 }).expect(200)).body.data as Term;
      expect(year).toMatchObject({ price: '5500.00', amountPaid: '1000.00', balance: '4500.00', autoRenew: true });
      expect((await invoicesOf(h, c.id)).filter((i) => i.status !== 'CANCELLED').map((i) => i.total)).toEqual(['5500.00']);

      const mine = (await notices()).filter((n) => n.body.includes(c.customerCode));
      expect(mine.find((n) => n.type === 'INTERNET_SOLD_BY_AGENT')?.body).toContain('at ₹2800.00 (price list ₹3000.00)');
      expect(mine.find((n) => n.type === 'INTERNET_CHANGED_BY_AGENT')?.body).toMatch(/6 months\) at ₹2800\.00.* to Fiber \(100 Mbps, 1 year\) at ₹5500\.00/);
      await expectBooksBalance(h);
    });

    it('lowering a sold price by more than the admin limit needs the super admin', async () => {
      const c = await internetOnly();
      const t = (await agentSell(c).expect(201)).body.data as Term;
      expect((await agentEdit(t.id, { price: '1900' })).body.error.code).toBe('APPROVAL_REQUIRED');
      expect((await terms(c))[0]).toMatchObject({ price: '3000.00', invoiceId: t.invoiceId });
      expect((await agentEdit(t.id, { price: '2500' }).expect(200)).body.data.price).toBe('2500.00');
      expect((await edit(t.id, { price: '100' }).expect(200)).body.data.price).toBe('100.00');
    });

    it("cannot touch another agent's customer, and stopping or deleting stays with the office", async () => {
      const other = await createAgent(h, 'NET2');
      const theirs = (await createCustomer(h, await setupSociety(h, 'Other Nagar', other.id))).id as string;
      const t = await sold(theirs);
      await agentSell(theirs, { startDate: addDays(t.endDate, 1) }).expect(404);
      await agentEdit(t.id, { price: '2900' }).expect(404);
      const own = await sold(await internetOnly());
      await a().post(`/api/v1/internet/subscriptions/${own.id}/stop`, { endDate: today(), reason: 'Nope' }).expect(403);
      await a().post(`/api/v1/internet/subscriptions/${own.id}/delete`, { reason: 'Nope' }, idem()).expect(403);
    });
  });

  it('sells to an internet-only customer at the list price or a special price, with one bill for the term', async () => {
    const a = await internetOnly();
    const start = addDays(today(), -10);
    expect(await sold(a, { startDate: start })).toMatchObject({ price: '3000.00', startDate: start, endDate: internetEndDate(start, 6), status: 'ACTIVE' });
    expect(await dues(a)).toEqual({ cable: '0.00', internet: '3000.00' });
    expect(await invoicesOf(h, a)).toMatchObject([{ kind: 'INTERNET', total: '3000.00', periodStart: start }]);

    const b = await internetOnly();
    expect(await sold(b, { planId: plan12, price: '5000' })).toMatchObject({ price: '5000.00', listPrice: '5500.00' });
    const free = await internetOnly();
    expect(await sold(free, { price: '0' })).toMatchObject({ balance: '0.00' });
    expect(await balance(h, free)).toMatchObject({ outstanding: '0.00' });
    await expectBooksBalance(h);
  });

  it('allows the next plan after the running one, but never two at the same time', async () => {
    const c = await internetOnly();
    const first = await sold(c, { autoRenew: true });
    const clash = await sell(c, { startDate: addDays(today(), 30) });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('INTERNET_OVERLAP');
    const next = await sold(c, { startDate: addDays(first.endDate, 1), autoRenew: true });
    expect(next.status).toBe('UPCOMING');
    const list = await terms(c);
    expect(list.map((t) => [t.id, t.autoRenew])).toEqual([[next.id, true], [first.id, false]]);
    expect((await edit(first.id, { autoRenew: true })).body.error.code).toBe('INTERNET_LATER_PLAN');
    // Entering an older plan afterwards does not take the automatic next bill away from the newest.
    const older = await sold(c, { startDate: addDays(today(), -300), autoRenew: true });
    expect(older.autoRenew).toBe(false);
    expect((await terms(c))[0]).toMatchObject({ id: next.id, autoRenew: true });
  });

  it('refuses a deactivated customer, and deactivation stops automatic renewal', async () => {
    const c = await internetOnly();
    await sold(c, { autoRenew: true });
    const res = await sa().post(`/api/v1/customers/${c}/deactivate`, { reason: 'Moved away' });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect((await terms(c))[0]!.autoRenew).toBe(false);
    expect((await sell(c, { startDate: addDays(today(), 400) })).body.error.code).toBe('CUSTOMER_NOT_ACTIVE');
  });

  describe('cable and internet dues of one customer', () => {
    it('a payment for internet settles the internet bill first; without a choice the oldest bill', async () => {
      const c = await cableCustomer();
      await sold(c);
      expect(await dues(c)).toEqual({ cable: '900.00', internet: '3000.00' });
      await pay(h, h.superAdminToken, c, '1000', { service: 'INTERNET' }).expect(201);
      expect(await dues(c)).toEqual({ cable: '900.00', internet: '2000.00' });
      await pay(h, h.superAdminToken, c, '300').expect(201);
      expect(await dues(c)).toEqual({ cable: '600.00', internet: '2000.00' });
      const history = (await sa().get(`/api/v1/customers/${c}/payments`).expect(200)).body.data;
      expect(history.map((p: { service: string | null; cableAmount: string; internetAmount: string }) => [p.service, p.cableAmount, p.internetAmount])).toEqual(
        expect.arrayContaining([['INTERNET', '0.00', '1000.00'], [null, '300.00', '0.00']]),
      );
      await expectBooksBalance(h);
    });

    it('cable money that went to internet comes back when a cable bill opens', async () => {
      const { customer } = await customerWithSubscription(h, society, { monthlyRate: '300' });
      const c = customer.id as string;
      await sold(c);
      // Paid for cable before the cable bill was made: uses the only open bill for now.
      await pay(h, h.superAdminToken, c, '900', { service: 'CABLE' }).expect(201);
      expect(await dues(c)).toEqual({ cable: '0.00', internet: '2100.00' });
      await runBilling(h);
      expect(await dues(c)).toEqual({ cable: '0.00', internet: '3000.00' });
      await expectBooksBalance(h);
    });

    it('an extra charge can be for internet', async () => {
      const c = await internetOnly();
      await sa().post(`/api/v1/customers/${c}/debits`, { amount: '500', description: 'Router', service: 'INTERNET', reason: 'New router' }, idem()).expect(201);
      expect(await dues(c)).toEqual({ cable: '0.00', internet: '500.00' });
    });
  });

  describe('corrections', () => {
    it('changing price, plan or start date makes the bill again and keeps the money paid', async () => {
      const c = await internetOnly();
      const t = await sold(c);
      await pay(h, h.superAdminToken, c, '1000').expect(201);
      const cheaper = (await edit(t.id, { price: '2500' }).expect(200)).body.data as Term;
      expect(cheaper).toMatchObject({ price: '2500.00', amountPaid: '1000.00', balance: '1500.00' });
      expect(cheaper.invoiceId).not.toBe(t.invoiceId);
      const start = addDays(today(), -5);
      const year = (await edit(t.id, { planId: plan12, startDate: start }).expect(200)).body.data as Term;
      expect(year).toMatchObject({ price: '5500.00', startDate: start, endDate: internetEndDate(start, 12), amountPaid: '1000.00' });
      expect((await balance(h, c)).outstanding).toBe('4500.00');
      expect((await invoicesOf(h, c)).filter((i) => i.status !== 'CANCELLED')).toHaveLength(1);

      const same = (await edit(t.id, { autoRenew: true, notes: 'Second floor' }).expect(200)).body.data as Term;
      expect(same).toMatchObject({ invoiceId: year.invoiceId, autoRenew: true });
      await expectBooksBalance(h);
    });

    it('deleting cancels the bill and frees the money; the bill cannot be cancelled on its own', async () => {
      const c = await internetOnly();
      const t = await sold(c);
      await pay(h, h.superAdminToken, c, '1000').expect(201);
      expect((await sa().post(`/api/v1/invoices/${t.invoiceId}/cancel`, { reason: 'Wrong bill' }, idem())).body.error.code).toBe('INTERNET_BILL');
      const res = await sa().post(`/api/v1/internet/subscriptions/${t.id}/delete`, { reason: 'Entered by mistake' }, idem()).expect(200);
      expect(res.body.data.status).toBe('CANCELLED');
      expect(await balance(h, c)).toMatchObject({ outstanding: '0.00', advance: '1000.00' });
      expect((await edit(t.id, { price: '1' })).body.error.code).toBe('INTERNET_CANCELLED');
      // The same dates are free again.
      expect(await sold(c)).toMatchObject({ amountPaid: '1000.00' });
      await expectBooksBalance(h);
    });

    it('stopping ends the service early and leaves the bill as it is', async () => {
      const c = await internetOnly();
      const t = await sold(c, { startDate: addDays(today(), -20), autoRenew: true });
      const stop = (endDate: string) => sa().post(`/api/v1/internet/subscriptions/${t.id}/stop`, { endDate, reason: 'Shifted' });
      expect((await stop(addDays(t.endDate, 1))).status).toBe(422);
      expect((await stop(addDays(today(), -1)).expect(200)).body.data).toMatchObject({ status: 'EXPIRED', autoRenew: false, price: '3000.00' });
      // A price change afterwards does not bring the old end date back.
      expect((await edit(t.id, { price: '1000' }).expect(200)).body.data.endDate).toBe(addDays(today(), -1));
      await sold(c);
    });
  });

  it('renews by itself when asked to, once per term, and warns about plans that end soon', async () => {
    const start = addDays(today(), -200);
    const c = await internetOnly();
    const old = await sold(c, { startDate: start, price: '2800', autoRenew: true });
    const plain = await internetOnly();
    await sold(plain, { startDate: start });
    const soon = await internetOnly();
    const s = await sold(soon, { startDate: addDays(today(), -30) });
    await sa().post(`/api/v1/internet/subscriptions/${s.id}/stop`, { endDate: addDays(today(), 3), reason: 'Short test' }).expect(200);

    const jobs = h.app.get(JobsService);
    const out = await jobs.tick();
    expect(out).toMatchObject({ internetRenewals: { renewed: 1, failed: 0 } });
    expect((out.internetExpiry as { expiring: number }).expiring).toBeGreaterThanOrEqual(1);
    expect(await jobs.tick()).toMatchObject({ internetRenewals: { renewed: 0 }, internetExpiry: 'already ran today' });

    const list = await terms(c);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ startDate: addDays(old.endDate, 1), price: '2800.00', autoRenew: true, status: 'ACTIVE' });
    expect(list[1]!.autoRenew).toBe(false);
    expect(await terms(plain)).toHaveLength(1);
    expect((await balance(h, c)).outstanding).toBe('5600.00');

    // Deleting the renewed term must not bring it back.
    await sa().post(`/api/v1/internet/subscriptions/${list[0]!.id}/delete`, { reason: 'Customer left' }, idem()).expect(200);
    expect(await jobs.tick()).toMatchObject({ internetRenewals: { renewed: 0 } });

    const ids = async (status: string) =>
      (await sa().get(`/api/v1/internet/subscriptions?status=${status}&pageSize=100`).expect(200)).body.data.map((r: { customerId: string }) => r.customerId);
    expect(await ids('EXPIRING')).toContain(soon);
    expect(await ids('EXPIRED')).toEqual(expect.arrayContaining([c, plain]));
    expect(await ids('ACTIVE')).not.toContain(plain);
    await expectBooksBalance(h);
  });

  it('dashboard, reports and customer list tell cable and internet apart', async () => {
    const own = await setupSociety(h, 'Split Society');
    const { customer } = await customerWithSubscription(h, own, { monthlyRate: '300', startDate: `${today().slice(0, 8)}01` });
    const c = customer.id as string;
    await runBilling(h);
    const t = await sold(c, { price: '3000' });
    await edit(t.id, { price: '2000' }).expect(200); // the cancelled ₹3000 bill must not count
    await pay(h, h.superAdminToken, c, '1200', { service: 'INTERNET' }).expect(201);
    await pay(h, h.superAdminToken, c, '100', { service: 'CABLE' }).expect(201);

    const d = (await sa().get(`/api/v1/dashboard?societyId=${own}`).expect(200)).body.data;
    expect(d.services).toMatchObject({
      cable: { billed: '300.00', collected: '100.00', todayCollected: '100.00', outstanding: '200.00', customers: 1 },
      internet: { billed: '2000.00', collected: '1200.00', todayCollected: '1200.00', outstanding: '800.00', customers: 1, expiring: 0, expired: 0 },
      advance: { collected: '0.00', todayCollected: '0.00' },
    });
    expect(d.kpis).toMatchObject({ periodBilled: '2300.00', totalOutstanding: '1000.00', periodCollection: '1300.00' });
    expect(d.monthlyTrend.at(-1)).toMatchObject({ billed: '2300.00', collected: '1300.00', cable: '100.00', internet: '1200.00', advance: '0.00' });

    const report = async (key: string, q = '') => (await sa().get(`/api/v1/reports/${key}?societyId=${own}${q}`).expect(200)).body.data;
    const row = async (key: string, q = '') => {
      const data = await report(key, q);
      const rows = data.rows ?? data;
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    expect(await row('service-customer')).toMatchObject({ cableBilled: '300.00', cableCollected: '100.00', cableDue: '200.00', internetBilled: '2000.00', internetCollected: '1200.00', internetDue: '800.00', collected: '1300.00' });
    await row('service-customer', '&status=BOTH');
    expect(await row('service-collection', `&from=${today().slice(0, 8)}01&to=${today()}`)).toMatchObject({ cableCollected: '100.00', internetCollected: '1200.00', collected: '1300.00' });
    expect(await row('internet-customers')).toMatchObject({ plan: 'Fiber', price: '2000.00', paid: '1200.00', due: '800.00', duration: '6 months' });
    expect(await row('internet-plan-sales')).toMatchObject({ amount: '2000.00', paid: '1200.00' });
    expect(await row('outstanding')).toMatchObject({ outstanding: '1000.00', cableDue: '200.00', internetDue: '800.00' });

    for (const [service, n] of [['CABLE', 1], ['INTERNET', 1], ['BOTH', 1]] as const) {
      const list = (await sa().get(`/api/v1/customers?societyId=${own}&service=${service}`).expect(200)).body.data;
      expect(list).toHaveLength(n);
      expect(list[0]).toMatchObject({ outstanding: '1000.00', internetOutstanding: '800.00', internet: { planName: 'Fiber', speedMbps: 100 } });
    }
    await expectBooksBalance(h);
  });

  it('agent phone gets the plan and split dues, and can say what a payment is for', async () => {
    const c = await cableCustomer();
    await sold(c);
    const pull = async () => (await h.as(agent.token).get('/api/v1/sync/pull').expect(200)).body.data.customers.find((x: { id: string }) => x.id === c);
    expect(await pull()).toMatchObject({ outstanding: '3900.00', internetOutstanding: '3000.00', internet: { planName: 'Fiber', durationMonths: 6 } });
    const res = await h.as(agent.token).post('/api/v1/sync/push', {
      deviceTime: new Date().toISOString(),
      ops: [
        {
          opId: randomUUID(),
          type: 'PAYMENT_CREATE',
          seq: 1,
          createdAt: new Date().toISOString(),
          offline: true,
          payload: { customerId: c, amount: '3000', mode: 'CASH', service: 'INTERNET', provisionalRef: `P-${agent.code}-000001`, visitId: randomUUID() },
        },
      ],
    });
    expect(res.body.data.results[0].status, JSON.stringify(res.body)).toBe('APPLIED');
    const after = await pull();
    expect(after).toMatchObject({ outstanding: '900.00', internetOutstanding: '0.00' });
    expect(after.openInvoices.every((i: { service: string }) => i.service === 'CABLE')).toBe(true);
  });
});
