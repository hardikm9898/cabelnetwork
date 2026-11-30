import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent, createCustomer, createHarness, Harness } from './support/harness';
import { balance, customerWithSubscription, expectBooksBalance, idem, invoicesOf, monthStart, pay, runBilling, setupSociety } from './support/finance';

const live = (bills: { status: string; periodStart: string; total: string; amountPaid: string }[]) =>
  bills.filter((b) => b.status !== 'CANCELLED').map((b) => [b.periodStart, b.total, b.amountPaid]);

/**
 * From the agent app (owner's request 2026-11-30): add customers, societies and areas, and
 * re-bill their own customers from a month. Agents' customers are assigned to themselves; an
 * agent who adds an area becomes its default agent; the office is told about every addition.
 */
describe('agent adds customers, societies, areas; re-bills from a month', () => {
  let h: Harness;
  let agent: Awaited<ReturnType<typeof createAgent>>;
  let other: Awaited<ReturnType<typeof createAgent>>;
  let mine: string;
  let theirs: string;
  let code = 9000;

  const notes = async () => (await h.as(h.superAdminToken).get('/api/v1/notifications?pageSize=100').expect(200)).body.data as { type: string; body: string }[];
  const pull = async () => (await h.as(agent.token).get('/api/v1/sync/pull').expect(200)).body.data;
  const newCustomer = (societyId: string, extra: Record<string, unknown> = {}) =>
    h.as(agent.token).post('/api/v1/customers', { customerCode: `AG${++code}`, name: `Agent Added ${code}`, addressLine: `${code} New Flats`, societyId, acknowledgeWarnings: true, ...extra });

  beforeAll(async () => {
    h = await createHarness();
    agent = await createAgent(h, 'AA1', 'Suresh Field');
    other = await createAgent(h, 'AA2', 'Other Field');
    mine = await setupSociety(h, 'Agent Adds Mine', agent.id);
    theirs = await setupSociety(h, 'Agent Adds Theirs', other.id);
  });
  afterAll(() => h.close());

  describe('areas and societies', () => {
    it('the agent adds an area, becomes its default agent, and adds a society in it', async () => {
      const area = await h.as(agent.token).post('/api/v1/areas', { name: 'Vastral New' }).expect(201);
      expect(area.body.data).toMatchObject({ name: 'Vastral New', ownerAgentId: agent.id });
      const areas = (await h.as(agent.token).get('/api/v1/areas').expect(200)).body.data as { id: string; ownerAgentId: string | null }[];
      expect(areas.find((a) => a.id === area.body.data.id)?.ownerAgentId).toBe(agent.id);

      const society = await h.as(agent.token).post('/api/v1/societies', { name: 'Shivam Park', areaId: area.body.data.id }).expect(201);
      expect(society.body.data).toMatchObject({ name: 'Shivam Park', areaId: area.body.data.id });

      // A customer added by the office in that society goes to the agent (area default).
      const c = await createCustomer(h, society.body.data.id);
      expect((await pull()).customers.map((x: { id: string }) => x.id)).toContain(c.id);

      const n = await notes();
      expect(n.find((x) => x.type === 'AREA_ADDED_BY_AGENT')?.body).toContain('Vastral New');
      expect(n.find((x) => x.type === 'SOCIETY_ADDED_BY_AGENT')?.body).toContain('Shivam Park');
    });

    it('a society name already used is refused', async () => {
      await h.as(agent.token).post('/api/v1/societies', { name: 'Twice Society' }).expect(201);
      const again = await h.as(agent.token).post('/api/v1/societies', { name: 'twice society' });
      expect(again.status).toBe(409);
    });

    it('the agent cannot change or delete areas and societies (office only)', async () => {
      const area = (await h.as(agent.token).post('/api/v1/areas', { name: 'Agent Only Add' }).expect(201)).body.data;
      expect((await h.as(agent.token).patch(`/api/v1/areas/${area.id}`, { name: 'Renamed' })).status).toBe(403);
      expect((await h.as(agent.token).post(`/api/v1/areas/${area.id}/delete`, { reason: 'Not needed' })).status).toBe(403);
      const soc = (await h.as(agent.token).post('/api/v1/societies', { name: 'Agent Only Soc' }).expect(201)).body.data;
      expect((await h.as(agent.token).patch(`/api/v1/societies/${soc.id}`, { name: 'Renamed' })).status).toBe(403);
    });
  });

  describe('customers', () => {
    it("the agent's new customer is the agent's, even in another agent's society, and is on the phone at once", async () => {
      const res = await newCustomer(theirs, { mobile: '9898012345', stbNumber: '307070260799990001', agentId: other.id }).expect(201);
      const c = res.body.data.customer;
      expect(c.currentAgent).toMatchObject({ agentId: agent.id });
      expect(res.body.data.warnings.map((w: { code: string }) => w.code)).not.toContain('UNASSIGNED');
      const onPhone = (await pull()).customers.find((x: { id: string }) => x.id === c.id);
      expect(onPhone).toMatchObject({ name: c.name, stbNumbers: ['307070260799990001'] });
      expect((await notes()).find((x) => x.type === 'CUSTOMER_ADDED_BY_AGENT' && x.body.includes(c.customerCode))?.body).toContain('Suresh Field');
    });

    it('a Customer ID already used is refused', async () => {
      const first = (await newCustomer(mine).expect(201)).body.data.customer;
      const again = await h.as(agent.token).post('/api/v1/customers', { customerCode: first.customerCode, name: 'Dup', addressLine: 'X', societyId: mine });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('CUSTOMER_CODE_EXISTS');
    });
  });

  describe('re-bill from a month', () => {
    it('a new customer starts billing from an earlier month: those months are billed at once', async () => {
      const c = (await newCustomer(mine).expect(201)).body.data.customer;
      const res = await h.as(agent.token).post(`/api/v1/customers/${c.id}/rebill`, { effectiveFrom: monthStart(-2), monthlyRate: '250', reason: 'New customer' }, idem()).expect(200);
      expect(res.body.data).toMatchObject({ from: monthStart(-2), cancelled: 0, created: 3 });
      expect(live(await invoicesOf(h, c.id))).toEqual([
        [monthStart(-2), '250.00', '0.00'],
        [monthStart(-1), '250.00', '0.00'],
        [monthStart(0), '250.00', '0.00'],
      ]);
      expect((await balance(h, c.id, agent.token)).outstanding).toBe('750.00');
      expect((await notes()).find((x) => x.type === 'REBILLED_BY_AGENT' && x.body.includes(c.customerCode))?.body).toContain('₹250.00/month');
      await expectBooksBalance(h);
    });

    it('a new customer billed from next month gets no bill yet', async () => {
      const c = (await newCustomer(mine).expect(201)).body.data.customer;
      const res = await h.as(agent.token).post(`/api/v1/customers/${c.id}/rebill`, { effectiveFrom: monthStart(1), monthlyRate: '300', reason: 'New customer' }, idem()).expect(200);
      expect(res.body.data).toMatchObject({ from: monthStart(1), created: 0 });
      expect(live(await invoicesOf(h, c.id))).toEqual([]);
      const late = await newCustomer(mine).expect(201);
      const tooLate = await h.as(agent.token).post(`/api/v1/customers/${late.body.data.customer.id}/rebill`, { effectiveFrom: monthStart(2), monthlyRate: '300', reason: 'New customer' }, idem());
      expect(tooLate.status).toBe(422);
    });

    it("the agent re-bills their own customer's billed months; what was paid is applied again", async () => {
      const { customer } = await customerWithSubscription(h, mine, { monthlyRate: '400', startDate: monthStart(-1) });
      await runBilling(h);
      await pay(h, h.superAdminToken, customer.id, '400').expect(201);
      const res = await h.as(agent.token).post(`/api/v1/customers/${customer.id}/rebill`, { effectiveFrom: monthStart(-1), monthlyRate: '300', reason: 'Agreed rate is 300' }, idem()).expect(200);
      expect(res.body.data).toMatchObject({ cancelled: 2, created: 2 });
      expect(live(await invoicesOf(h, customer.id))).toEqual([
        [monthStart(-1), '300.00', '300.00'],
        [monthStart(0), '300.00', '100.00'],
      ]);
      expect((await notes()).find((x) => x.type === 'REBILLED_BY_AGENT' && x.body.includes(customer.customerCode))?.body).toContain('2 old bill(s) of ₹800.00 cancelled');
      await expectBooksBalance(h);
    });

    it('cancelling more than the admin limit (₹1,000 per customer per day) is refused for agents', async () => {
      const { customer } = await customerWithSubscription(h, mine, { monthlyRate: '400' });
      await runBilling(h);
      const res = await h.as(agent.token).post(`/api/v1/customers/${customer.id}/rebill`, { effectiveFrom: monthStart(-2), monthlyRate: '300', reason: 'Agreed rate' }, idem());
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('APPROVAL_REQUIRED');
      expect(live(await invoicesOf(h, customer.id))).toHaveLength(3); // nothing changed
    });

    it("another agent's customer cannot be re-billed", async () => {
      const { customer, subscription } = await customerWithSubscription(h, theirs, { monthlyRate: '400' });
      expect((await h.as(agent.token).post(`/api/v1/customers/${customer.id}/rebill`, { effectiveFrom: monthStart(0), monthlyRate: '1', reason: 'Nope' }, idem())).status).toBe(404);
      expect((await h.as(agent.token).post(`/api/v1/subscriptions/${subscription.id}/rebill`, { effectiveFrom: monthStart(0), monthlyRate: '1', reason: 'Nope' }, idem())).status).toBe(404);
    });

    it('a customer whose billing ended is left to the office', async () => {
      const { customer, subscription } = await customerWithSubscription(h, mine, { monthlyRate: '200', startDate: monthStart(0) });
      const end = await h.as(h.superAdminToken).post(`/api/v1/subscriptions/${subscription.id}/end`, { endDate: monthStart(1), reason: 'Disconnected' });
      expect(end.status, JSON.stringify(end.body)).toBe(200);
      const res = await h.as(agent.token).post(`/api/v1/customers/${customer.id}/rebill`, { effectiveFrom: monthStart(0), monthlyRate: '200', reason: 'Again' }, idem());
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SUBSCRIPTION_ENDED');
    });
  });
});
