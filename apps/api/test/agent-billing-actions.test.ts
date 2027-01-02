import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, createHarness, Harness } from './support/harness';
import { customerWithSubscription, expectBooksBalance, idem, invoicesOf, monthStart, setupSociety } from './support/finance';

/** Owner's request 2027-01-02: agents deactivate, switch automatic/manual and make bills in the app. */
describe('agent: billing mode, make bill, deactivate', () => {
  let h: Harness;
  let agent: Awaited<ReturnType<typeof createAgent>>;
  let other: Awaited<ReturnType<typeof createAgent>>;
  let society: string;
  beforeAll(async () => {
    h = await createHarness();
    agent = await createAgent(h, 'AB1', 'Suresh Field');
    other = await createAgent(h, 'AB2', 'Other Field');
    society = await setupSociety(h, 'Agent Billing', agent.id);
  });
  afterAll(() => h.close());

  const notes = async () => (await h.as(h.superAdminToken).get('/api/v1/notifications?pageSize=100').expect(200)).body.data as { type: string; body: string }[];
  const onPhone = async (id: string) => (await h.as(agent.token).get('/api/v1/sync/pull').expect(200)).body.data.customers.find((c: { id: string }) => c.id === id);

  it('switches the mode, makes a bill once, and the phone and the office see it', async () => {
    const { customer } = await customerWithSubscription(h, society, { monthlyRate: '300', startDate: monthStart(0) });
    const as = h.as(agent.token);
    expect((await onPhone(customer.id)).billing).toEqual({ mode: 'AUTO', anchorDay: 1, intervalMonths: 1 });
    const bill = () => as.post(`/api/v1/customers/${customer.id}/invoices`, { periodStart: monthStart(0), months: 1 }, idem());
    expect((await bill()).body.error.code).toBe('SUBSCRIPTION_IS_AUTO');

    await as.post(`/api/v1/customers/${customer.id}/billing-mode`, { billingMode: 'MANUAL' }).expect(200);
    expect((await onPhone(customer.id)).billing.mode).toBe('MANUAL');
    expect((await bill()).body.data).toMatchObject({ total: '300.00' });
    expect((await bill()).body.error.code).toBe('PERIOD_ALREADY_BILLED');
    expect(await invoicesOf(h, customer.id)).toHaveLength(1);

    const back = await as.post(`/api/v1/customers/${customer.id}/billing-mode`, { billingMode: 'AUTO', autoFrom: 'CURRENT' }).expect(200);
    expect(back.body.data).toMatchObject({ billingMode: 'AUTO', nextPeriodStart: monthStart(1) });
    const mine = (await notes()).filter((n) => n.body.includes(customer.customerCode)).map((n) => n.type).sort();
    expect(mine).toEqual(['BILLING_MODE_CHANGED_BY_AGENT', 'BILLING_MODE_CHANGED_BY_AGENT', 'BILL_MADE_BY_AGENT']);
    await expectBooksBalance(h);
  });

  it('deactivates: billing ends, the customer stays on the phone as inactive; only the office reactivates', async () => {
    const { customer } = await customerWithSubscription(h, society, { monthlyRate: '300' });
    await h.as(agent.token).post(`/api/v1/customers/${customer.id}/deactivate`, { reason: 'Moved away' }).expect(200);
    expect(await onPhone(customer.id)).toMatchObject({ status: 'INACTIVE', billing: null });
    expect((await notes()).find((n) => n.type === 'CUSTOMER_DEACTIVATED_BY_AGENT')?.body).toContain('Moved away');
    expect((await h.as(agent.token).post(`/api/v1/customers/${customer.id}/billing-mode`, { billingMode: 'MANUAL' })).body.error.code).toBe('NO_SUBSCRIPTION');
    expect((await h.as(agent.token).post(`/api/v1/customers/${customer.id}/reactivate`, { reason: 'Came back' })).status).toBe(403);
  });

  it("refuses another agent's customer", async () => {
    const { customer } = await customerWithSubscription(h, society, { monthlyRate: '300', billingMode: 'MANUAL' });
    const as = h.as(other.token);
    expect((await as.post(`/api/v1/customers/${customer.id}/deactivate`, { reason: 'Moved away' })).status).toBe(404);
    expect((await as.post(`/api/v1/customers/${customer.id}/billing-mode`, { billingMode: 'AUTO' })).status).toBe(404);
    expect((await as.post(`/api/v1/customers/${customer.id}/invoices`, { periodStart: monthStart(0), months: 1 }, idem())).status).toBe(404);
  });
});
