import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, Page, test } from '@playwright/test';
import { Client } from 'pg';

interface State {
  apiBase: string;
  databaseUrl: string;
  adminPassword: string;
  agents: { id: string; mobile: string; code: string }[];
  agentPassword: string;
  newAgent: { mobile: string; tempPassword: string };
}
const state = JSON.parse(readFileSync(join(__dirname, '.state.json'), 'utf8')) as State;
const PIN = '2580';
const DOT = '·'; // "·" separator used in the UI
const GUJARATI_TODAYS_LIST = 'આજની યાદી'; // "આજની યાદી"

async function enterPin(page: Page, pin = PIN) {
  for (const d of pin) await page.getByTestId(`pin-${d}`).click();
}

async function signIn(page: Page, mobile: string, password: string) {
  await page.goto('/');
  await page.getByLabel('Mobile number').fill(mobile);
  await page.getByLabel('Password').fill(password);
  await page.getByTestId('sign-in').click();
}

/** Sign in, set the PIN, land on home with the customer list downloaded. */
async function start(page: Page, agentIndex = 0) {
  await signIn(page, state.agents[agentIndex]!.mobile, state.agentPassword);
  await expect(page.getByText('Set a 4-digit PIN').first()).toBeVisible();
  await enterPin(page);
  await expect(page.getByText('Enter the PIN again')).toBeVisible();
  await enterPin(page);
  await expect(page.getByTestId('collected-today')).toBeVisible();
}

/** Screens stay mounted under the current one; only assert on what is actually shown. */
const visibleText = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first();

async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: state.databaseUrl });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

/** Opens the first pending "Demo Customer" of the signed-in agent; returns its name and id. */
async function openPendingCustomer(page: Page) {
  await page.getByTestId('go-list').click();
  await page.getByTestId('filter-pending').click();
  const card = page.getByRole('button', { name: /Demo Customer/ }).first();
  const name = (await card.getAttribute('aria-label'))!.split(',')[0]!;
  await card.click();
  const [row] = await query<{ id: string }>('SELECT id FROM customers WHERE name = $1', [name]);
  return { name, id: row!.id };
}

async function collectFullDue(page: Page) {
  await page.getByTestId('collect').click();
  await page.getByTestId('amount-full').click();
  await page.getByTestId('save-payment').click();
}

/** Records URLs the app opens (WhatsApp links) instead of opening them. */
async function captureOpenedUrls(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __opened: string[] };
    w.__opened = [];
    window.open = ((u: string | URL) => {
      w.__opened.push(String(u));
      return null;
    }) as typeof window.open;
  });
  return async () => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened);
}

async function adminToken() {
  const res = await fetch(`${state.apiBase}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mobile: '9000000001', password: state.adminPassword }) });
  return ((await res.json()) as { data: { accessToken: string } }).data.accessToken;
}

const paymentsByRef = (ref: string) =>
  query<{ id: string; recorded_offline: boolean; review_flags: string[]; collected_by: string; status: string }>('SELECT id, recorded_offline, review_flags, collected_by, status FROM payments WHERE provisional_ref = $1', [ref]);

const istMonth = (n: number) => {
  const d = new Date(Date.now() + 5.5 * 3_600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};

test.describe.serial('agent app', () => {
  test('first sign-in: replace the temporary password, then set a PIN', async ({ page }) => {
    await signIn(page, state.newAgent.mobile, state.newAgent.tempPassword);
    await expect(page.getByText('Your password is temporary')).toBeVisible();
    await page.getByLabel('Temporary password').fill(state.newAgent.tempPassword);
    await page.getByLabel('New password', { exact: true }).fill('Field2026');
    await page.getByLabel('New password again').fill('Field2026');
    await page.getByTestId('save-password').click();
    await expect(page.getByText('Set a 4-digit PIN').first()).toBeVisible();
    await enterPin(page);
    await enterPin(page);
    await expect(page.getByText('Hello, New Agent')).toBeVisible();
  });

  test('change password from Profile; the new password works at the next sign-in', async ({ page }) => {
    await signIn(page, state.newAgent.mobile, 'Field2026');
    await enterPin(page);
    await enterPin(page);
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.getByTestId('change-password').click();
    await page.getByLabel('Current password').fill('Field2026');
    await page.getByLabel('New password', { exact: true }).fill('Field2027');
    await page.getByLabel('New password again').fill('Field2027');
    page.once('dialog', (d) => void d.accept());
    await page.getByTestId('save-password').click();
    await expect(page.getByTestId('sign-out')).toBeVisible();
    await page.getByTestId('sign-out').click();
    await signIn(page, state.newAgent.mobile, 'Field2027');
    await expect(page.getByText('Set a 4-digit PIN').first()).toBeVisible();
  });

  test('office staff cannot use the agent app', async ({ page }) => {
    await signIn(page, '9000000001', state.adminPassword);
    await expect(page.getByText('This app is for field agents')).toBeVisible();
  });

  test('the list shows only the signed-in agent customers', async ({ page }) => {
    await start(page, 0);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-all').click();
    const mine = await query<{ customer_code: string }>(
      `SELECT c.customer_code FROM customer_current_agent ca JOIN customers c ON c.id = ca.customer_id WHERE ca.agent_id = $1`,
      [state.agents[0]!.id],
    );
    const theirs = await query<{ customer_code: string }>(
      `SELECT c.customer_code FROM customer_current_agent ca JOIN customers c ON c.id = ca.customer_id WHERE ca.agent_id = $1`,
      [state.agents[1]!.id],
    );
    await expect(page.getByText(`All (${mine.length})`)).toBeVisible();
    const body = await page.locator('body').innerText();
    for (const c of theirs) expect(body).not.toContain(c.customer_code);
    // The phone's own copy holds nothing else either.
    const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('cc.kv:customer:')).length);
    expect(stored).toBe(mine.length);
  });

  test('collect a payment: full due to receipt within 15 seconds', async ({ page }) => {
    await start(page, 0);
    const { name } = await openPendingCustomer(page);
    const due = (await page.getByTestId('customer-due').innerText()).trim();

    const started = Date.now();
    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Payment saved');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(15_000);
    await expect(page.getByTestId('receipt-number')).toContainText(/RCPT\/\d{4}-\d{2}\/\d{6}/);
    await expect(visibleText(page, 'All dues cleared')).toBeVisible();
    await expect(page.getByText(due, { exact: true }).filter({ visible: true }).first()).toBeVisible();

    // The payment also recorded the visit (outcome decided by the server).
    const visits = await query<{ outcome: string }>(
      `SELECT v.outcome FROM visits v JOIN customers c ON c.id = v.customer_id WHERE c.name = $1 ORDER BY v.created_at DESC LIMIT 1`,
      [name],
    );
    expect(visits[0]?.outcome).toBe('PAYMENT_COLLECTED');
    console.log(`payment entry (automated): ${elapsed} ms`);
  });

  test('record a visit: not available, come back tomorrow', async ({ page }) => {
    await start(page, 0);
    await openPendingCustomer(page);
    await page.getByRole('button', { name: 'Record visit' }).click();
    await page.getByTestId('outcome-NOT_AVAILABLE').click();
    await page.getByRole('button', { name: 'Tomorrow' }).last().click();
    await page.getByTestId('save-visit').click();
    await expect(visibleText(page, new RegExp(`${DOT} Not available`))).toBeVisible();
    await expect
      .poll(async () => Number((await query<{ n: string }>(`SELECT count(*)::text n FROM follow_up_tasks WHERE assigned_to = $1 AND status = 'OPEN'`, [state.agents[0]!.id]))[0]!.n))
      .toBeGreaterThan(0);
  });

  test('cash handover from the phone', async ({ page }) => {
    await start(page, 1);
    await page.getByTestId('go-cash').click();
    const expected = (await page.getByTestId('cash-to-hand-over').innerText()).split(DOT)[0]!.trim();
    await page.getByRole('button', { name: /Full due/ }).click();
    await page.getByTestId('submit-handover').click();
    await expect(visibleText(page, 'Handover submitted')).toBeVisible();
    await expect(visibleText(page, 'Waiting for the office to confirm')).toBeVisible();
    const h = await query<{ expected_amount: string }>(`SELECT expected_amount::text FROM cash_handovers WHERE agent_id = $1 AND status = 'SUBMITTED'`, [state.agents[1]!.id]);
    expect(expected.replace(/[^0-9.]/g, '')).toBe(h[0]!.expected_amount);
  });

  test('reopening the app asks for the PIN; wrong PINs are counted', async ({ page }) => {
    await start(page, 0);
    await page.reload();
    await expect(page.getByText('Enter your PIN')).toBeVisible();
    await enterPin(page, '1111');
    await expect(page.getByText('Wrong PIN (4)')).toBeVisible();
    await enterPin(page);
    await expect(page.getByTestId('collected-today')).toBeVisible();
  });

  test('overdue customers show how long the due has been open', async ({ page }) => {
    await start(page, 0);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-overdue').click();
    await expect(visibleText(page, /Due since \d{2}-\d{2}-\d{4}/)).toBeVisible();
  });

  // ---------------------------------------------------------------------------
  // Phase 6 gate: offline
  // ---------------------------------------------------------------------------

  test('airplane mode: collect offline, share a provisional receipt, post exactly once after reconnecting', async ({ page }) => {
    await start(page, 0);
    const { name } = await openPendingCustomer(page);
    await page.context().setOffline(true);
    await expect(visibleText(page, 'No internet. Entries are saved on the phone')).toBeVisible();

    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Provisional receipt');
    const ref = (await page.getByTestId('provisional-ref').innerText()).trim();
    expect(ref).toMatch(new RegExp(`^P-${state.agents[0]!.code}-\\d{6}$`));
    expect(await paymentsByRef(ref)).toHaveLength(0); // nothing reached the office

    const opened = await captureOpenedUrls(page);
    await page.getByTestId('share-provisional').click();
    const [url] = await opened();
    const text = decodeURIComponent(new URL(url!).searchParams.get('text') ?? '');
    expect(text).toContain(`PROVISIONAL receipt ${ref}`);
    expect(text).toContain(name);
    expect(text).not.toMatch(/Balance due/); // the phone never states a balance on its own

    // Back online: sent automatically, the same screen turns into the final receipt.
    await page.context().setOffline(false);
    await expect(page.getByTestId('payment-result')).toHaveText('Payment saved', { timeout: 30_000 });
    await expect(page.getByTestId('receipt-number')).toContainText(/RCPT\//);

    const rows = await paymentsByRef(ref);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recorded_offline: true, collected_by: state.agents[0]!.id, status: 'CONFIRMED' });
    expect(await query('SELECT op_id FROM sync_operations WHERE payment_id = $1', [rows[0]!.id])).toHaveLength(1);
  });

  test('a lost server answer does not post twice', async ({ page }) => {
    await start(page, 0);
    await openPendingCustomer(page);
    // The office receives the first send, but the phone never hears back.
    let lost = 0;
    await page.route('**/api/v1/sync/push', async (route) => {
      if (lost++ === 0) {
        await route.fetch();
        await route.abort('failed');
      } else {
        await route.continue();
      }
    });
    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Provisional receipt');
    const ref = (await page.getByTestId('provisional-ref').innerText()).trim();
    expect(await paymentsByRef(ref)).toHaveLength(1); // already posted on the server

    // The automatic retry gets "already received" with the original receipt.
    await expect(page.getByTestId('payment-result')).toHaveText('Payment saved', { timeout: 30_000 });
    expect(lost).toBeGreaterThanOrEqual(2);
    expect(await paymentsByRef(ref)).toHaveLength(1);
  });

  test('reassigned while offline: the payment is posted, flagged for the office, and the customer leaves the list', async ({ page }) => {
    await start(page, 0);
    const { name, id } = await openPendingCustomer(page);
    await page.context().setOffline(true);
    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Provisional receipt');
    const ref = (await page.getByTestId('provisional-ref').innerText()).trim();

    // Meanwhile the office moves the customer to the other agent.
    const res = await fetch(`${state.apiBase}/api/v1/assignments/permanent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await adminToken()}` },
      body: JSON.stringify({ agentId: state.agents[1]!.id, customerIds: [id], reason: 'Route change (e2e)' }),
    });
    expect(res.status).toBe(200);

    await page.context().setOffline(false);
    // Held for the office: recorded against this agent, counted once the office verifies it.
    await expect(page.getByTestId('payment-result')).toHaveText('Saved — waiting for office check', { timeout: 30_000 });
    await expect(page.getByTestId('office-will-check')).toBeVisible();
    await expect(visibleText(page, 'moved to another agent')).toBeVisible();
    const [p] = await paymentsByRef(ref);
    expect(p).toMatchObject({ collected_by: state.agents[0]!.id, review_flags: ['REASSIGNED_BEFORE_SYNC'], status: 'PENDING_VERIFICATION' });

    await page.getByTestId('done').click();
    await page.getByTestId('filter-all').click();
    await expect(page.getByRole('button', { name: new RegExp(`^${name},`) })).toHaveCount(0);
  });

  test('old data warns that balances may be out of date', async ({ page }) => {
    await page.clock.install();
    await start(page, 0);
    await expect(page.getByTestId('stale-banner')).toHaveCount(0);
    await page.context().setOffline(true);
    await page.clock.fastForward('13:00:00');
    await expect(page.getByTestId('stale-banner')).toBeVisible();
    await expect(page.getByTestId('stale-banner')).toContainText('Balances may be out of date');
  });

  test('signing out with unsent entries warns, keeps them, and sends them at the next sign-in', async ({ page }) => {
    await start(page, 0);
    await openPendingCustomer(page);
    await page.route('**/api/v1/sync/push', (route) => route.abort('failed')); // no signal for sending
    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Provisional receipt');
    const ref = (await page.getByTestId('provisional-ref').innerText()).trim();

    // Reopen the app (PIN) to reach Profile from home.
    await page.reload();
    await enterPin(page);
    await expect(page.getByTestId('sync-status')).toContainText('Waiting to send: 1');
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('unsent-warning')).toContainText('not sent yet');
    await page.getByTestId('sign-out').click();
    await expect(page.getByLabel('Mobile number')).toBeVisible();
    // Customer data left the phone; the unsent entry did not.
    const keys = await page.evaluate(() => Object.keys(localStorage));
    expect(keys.filter((k) => k.startsWith('cc.kv:customer:'))).toHaveLength(0);
    expect(keys.filter((k) => k.startsWith('cc.kv:op:')).length).toBeGreaterThan(0);
    expect(await paymentsByRef(ref)).toHaveLength(0);

    await page.unroute('**/api/v1/sync/push');
    await page.getByLabel('Mobile number').fill(state.agents[0]!.mobile);
    await page.getByLabel('Password').fill(state.agentPassword);
    await page.getByTestId('sign-in').click();
    await enterPin(page);
    await enterPin(page);
    await expect.poll(async () => (await paymentsByRef(ref)).length, { timeout: 30_000 }).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // Full access to the agent's own customers (owner's request 2026-11-24)
  // ---------------------------------------------------------------------------

  test('search finds a customer by STB, MQ, Customer ID or name', async ({ page }) => {
    await start(page, 0);
    const [c] = await query<{ id: string; name: string; customer_code: string; stb: string }>(
      `SELECT c.id, c.name, c.customer_code, cc.stb_number AS stb FROM customer_current_agent ca
         JOIN customers c ON c.id = ca.customer_id JOIN customer_connections cc ON cc.customer_id = c.id AND cc.active_to IS NULL
        WHERE ca.agent_id = $1 ORDER BY c.customer_code DESC LIMIT 1`,
      [state.agents[0]!.id],
    );
    await query(`UPDATE customer_connections SET mq_number = '91089999' WHERE customer_id = $1 AND active_to IS NULL`, [c!.id]);
    await page.reload();
    await enterPin(page);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-all').click();
    const search = page.getByTestId('search');
    for (const q of [c!.stb.slice(-7), '91089999', c!.customer_code, c!.name]) {
      await search.fill(q);
      await expect(page.getByRole('button', { name: new RegExp(`^${c!.name}, `) }).first()).toBeVisible();
    }
    await search.fill(c!.stb.slice(-7));
    await expect(visibleText(page, `STB ${c!.stb}`)).toBeVisible();
    await page.screenshot({ path: 'test-results/new-search.png' });
  });

  test('customer page: month calendar, all details, edit details and the monthly charge', async ({ page }) => {
    await start(page, 0);
    const { id } = await openPendingCustomer(page);
    await expect(page.getByTestId('month-grid')).toBeVisible();
    const thisMonth = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);
    await page.getByTestId(`month-${thisMonth}`).click();
    await expect(page.getByTestId('month-detail')).toContainText(/Bill/);
    await page.screenshot({ path: 'test-results/new-customer.png', fullPage: true });

    await page.getByTestId('edit-customer-button').click();
    await page.getByTestId('edit-mq').fill('91081142');
    await page.getByTestId('edit-rate').fill('450');
    await page.screenshot({ path: 'test-results/new-edit.png', fullPage: true });
    await page.getByTestId('save-customer').click();
    await expect(visibleText(page, '91081142')).toBeVisible();
    await expect(visibleText(page, /₹450\.00\/month from/)).toBeVisible();
    const [box] = await query<{ mq_number: string }>(`SELECT mq_number FROM customer_connections WHERE customer_id = $1 AND active_to IS NULL`, [id]);
    expect(box!.mq_number).toBe('91081142');
    const rates = await query<{ monthly_rate: string }>(
      `SELECT r.monthly_rate::text FROM subscription_rates r JOIN customer_subscriptions s ON s.id = r.subscription_id WHERE s.customer_id = $1 ORDER BY r.effective_from DESC LIMIT 1`,
      [id],
    );
    expect(rates[0]!.monthly_rate).toBe('450.00');
  });

  test('delete a payment entered by mistake: the dues come back and the office gets an alert', async ({ page }) => {
    await start(page, 0);
    const { id, name } = await openPendingCustomer(page);
    const due = (await page.getByTestId('customer-due').innerText()).trim();
    await collectFullDue(page);
    await expect(page.getByTestId('payment-result')).toHaveText('Payment saved');
    await page.getByTestId('delete-this-payment').click();
    await page.getByTestId('reason-reasonWrongAmount').click();
    await page.screenshot({ path: 'test-results/new-delete.png', fullPage: true });
    await page.getByTestId('confirm-delete').click();
    await expect(page.getByTestId('payment-deleted')).toBeVisible();
    await expect
      .poll(async () => (await query<{ status: string }>(`SELECT status FROM payments WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1`, [id]))[0]?.status)
      .toBe('REVERSED');
    const alerts = await query<{ message: string }>(`SELECT message FROM system_alerts WHERE type = 'PAYMENT_DELETED_BY_AGENT'`);
    expect(alerts.some((a) => a.message.includes('Wrong amount'))).toBe(true);
    await page.getByTestId('done').click();
    await page.getByTestId('filter-all').click();
    await page.getByTestId('search').fill(name);
    await page.getByRole('button', { name: new RegExp(`^${name}, `) }).first().click();
    await expect(page.getByTestId('customer-due').filter({ visible: true })).toHaveText(due);
    await expect(visibleText(page, 'Deleted')).toBeVisible();
  });

  test('add a customer in a new society of a new area, billed from last month', async ({ page }) => {
    await start(page, 0);
    const code = `E2E${Date.now() % 1_000_000}`;
    await page.getByTestId('go-add-customer').click();
    await page.getByTestId('add-name').fill('Kiran Patel');
    await page.getByTestId('add-code').fill(code);
    await page.getByTestId('add-mobile').fill('9898123450');
    await page.getByTestId('society-search').fill('Shivalik Heights');
    await page.getByTestId('add-society').click();
    await expect(page.getByTestId('new-society-name')).toHaveValue('Shivalik Heights');
    await page.getByTestId('area-new').click();
    await page.getByTestId('new-area-name').fill(`Bopal ${code}`);
    await page.getByTestId('save-area').click();
    await expect(page.getByTestId('new-area-form')).toHaveCount(0);
    await page.getByTestId('save-society').click();
    await expect(page.getByTestId('picked-society')).toContainText('Shivalik Heights');
    await page.getByTestId('add-address').fill('C-12 Shivalik Heights');
    await page.getByTestId('add-stb').fill('307070260712340001');
    await page.getByTestId('add-rate').fill('300');
    await page.getByTestId(`bill-from-${istMonth(-1)}`).click();
    await page.screenshot({ path: 'test-results/new-add-customer.png', fullPage: true });
    await page.getByTestId('save-new-customer').click();
    // Lands on the new customer, with both months billed.
    await expect(page.getByTestId('customer-due').filter({ visible: true })).toHaveText('₹600.00');
    const [row] = await query<{ id: string; agent_id: string; area_owner: string }>(
      `SELECT c.id, ca.agent_id, aa.agent_id AS area_owner FROM customers c
         JOIN customer_current_agent ca ON ca.customer_id = c.id
         JOIN societies s ON s.id = c.society_id
         JOIN area_agent_assignments aa ON aa.area_id = s.area_id AND aa.valid_during @> now()
        WHERE c.customer_code = $1`,
      [code],
    );
    expect(row!.agent_id).toBe(state.agents[0]!.id);
    expect(row!.area_owner).toBe(state.agents[0]!.id);
    const bills = await query<{ period_start: string }>(`SELECT to_char(period_start, 'YYYY-MM') AS period_start FROM invoices WHERE customer_id = $1 AND status <> 'CANCELLED' ORDER BY period_start`, [row!.id]);
    expect(bills.map((b) => b.period_start)).toEqual([istMonth(-1), istMonth(0)]);
    // The new society and area are listed.
    await page.goto('/');
    await enterPin(page); // reloading the app locks it
    await page.getByTestId('go-places').click();
    await expect(visibleText(page, `Bopal ${code}`)).toBeVisible();
    await expect(visibleText(page, 'Shivalik Heights')).toBeVisible();
  });

  test('re-bill a customer from this month at a new charge', async ({ page }) => {
    await start(page, 0);
    const { id } = await openPendingCustomer(page);
    await page.getByTestId('rebill-button').click();
    await page.getByTestId('rebill-rate').fill('275');
    await page.getByTestId('rebill-reason-reasonAgreedRate').click();
    await page.screenshot({ path: 'test-results/new-rebill.png', fullPage: true });
    await page.getByTestId('confirm-rebill').click();
    await expect(page.getByTestId('rebill-done')).toContainText('₹275.00/month');
    const live = await query<{ total: string }>(
      `SELECT total::text FROM invoices WHERE customer_id = $1 AND kind = 'SUBSCRIPTION' AND status <> 'CANCELLED' ORDER BY period_start DESC LIMIT 1`,
      [id],
    );
    expect(live[0]!.total).toBe('275.00');
    const cancelled = await query<{ cancel_reason: string }>(`SELECT cancel_reason FROM invoices WHERE customer_id = $1 AND status = 'CANCELLED'`, [id]);
    expect(cancelled.some((c) => c.cancel_reason.includes('Agreed a different charge'))).toBe(true);
    await page.getByTestId('rebill-back').click();
    await expect(page.getByTestId('rebill-button')).toBeVisible();
  });

  test('manual bill, make bill, back to automatic, then deactivate', async ({ page }) => {
    const [c] = await query<{ id: string; code: string }>(
      `SELECT c.id, c.customer_code AS code FROM customers c JOIN customer_current_agent ca ON ca.customer_id = c.id
         JOIN customer_subscriptions s ON s.customer_id = c.id AND s.status = 'ACTIVE' AND s.billing_mode = 'AUTO'
        WHERE ca.agent_id = $1 AND c.status = 'ACTIVE' ORDER BY c.customer_code DESC OFFSET 2 LIMIT 1`,
      [state.agents[0]!.id],
    );
    const sub = async () => (await query<{ mode: string; status: string }>(`SELECT billing_mode::text AS mode, status::text AS status FROM customer_subscriptions WHERE customer_id = $1`, [c!.id]))[0];
    await start(page, 0);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-all').click();
    await page.getByTestId('search').fill(c!.code);
    await page.getByRole('button', { name: new RegExp(c!.code) }).first().click();

    await expect(page.getByTestId('make-bill-button')).toHaveCount(0);
    await page.getByTestId('billing-mode-button').click();
    await page.getByTestId('confirm-mode').click();
    await expect(page.getByTestId('mode-changed')).toContainText('Manual');
    expect(await sub()).toEqual({ mode: 'MANUAL', status: 'ACTIVE' });
    await page.getByTestId('action-back').click();

    await expect(page.getByTestId('billing-mode-button')).toContainText('Manual');
    await page.screenshot({ path: 'test-results/agent-buttons.png', fullPage: true });
    await page.getByTestId('make-bill-button').click();
    await page.getByTestId(`bill-month-${istMonth(1)}`).click();
    await page.screenshot({ path: 'test-results/agent-make-bill.png', fullPage: true });
    await page.getByTestId('confirm-bill').click();
    await expect(page.getByTestId('bill-made')).toBeVisible();
    const bills = await query(`SELECT 1 FROM invoices WHERE customer_id = $1 AND kind = 'SUBSCRIPTION' AND status <> 'CANCELLED' AND to_char(period_start, 'YYYY-MM') = $2`, [c!.id, istMonth(1)]);
    expect(bills).toHaveLength(1);
    await page.getByTestId('action-back').click();

    await page.getByTestId('billing-mode-button').click();
    await page.screenshot({ path: 'test-results/agent-billing-mode.png', fullPage: true });
    await page.getByTestId('confirm-mode').click();
    await expect(page.getByTestId('mode-changed')).toContainText('Automatic');
    await page.getByTestId('action-back').click();

    await page.getByTestId('deactivate-button').click();
    await expect(page.getByTestId('confirm-deactivate')).toBeDisabled();
    await page.getByTestId('deactivate-reasonLeftArea').click();
    await page.screenshot({ path: 'test-results/agent-deactivate.png', fullPage: true });
    await page.getByTestId('confirm-deactivate').click();
    await expect(page.getByTestId('deactivated')).toBeVisible();
    await page.getByTestId('action-back').click();
    await expect(page.getByTestId('deactivate-button')).toHaveCount(0);
    await expect(page.getByTestId('billing-mode-button')).toHaveCount(0);
    expect(await sub()).toMatchObject({ status: 'ENDED' });
    expect(await query(`SELECT status::text AS status, status_reason AS reason FROM customers WHERE id = $1`, [c!.id])).toEqual([{ status: 'INACTIVE', reason: 'Moved away' }]);
  });

  test('internet: the plan and split dues are shown, and money can be collected for internet only', async ({ page }) => {
    const [c] = await query<{ id: string; code: string; cable: string }>(
      `SELECT c.id, c.customer_code AS code, b.outstanding::text AS cable FROM customers c JOIN customer_current_agent ca ON ca.customer_id = c.id JOIN customer_balances b ON b.customer_id = c.id
        WHERE ca.agent_id = $1 AND c.status = 'ACTIVE' AND b.outstanding > 0 ORDER BY c.customer_code LIMIT 1`,
      [state.agents[0]!.id],
    );
    const token = await adminToken();
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${state.apiBase}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) });
      expect(r.status, await r.clone().text()).toBe(201);
      return ((await r.json()) as { data: unknown }).data;
    };
    const plans = (await post('/internet/plans', { name: 'Fiber', speedMbps: 50, prices: [{ durationMonths: 6, price: '2400' }] })) as { id: string }[];
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await post(`/customers/${c!.id}/internet`, { planId: plans[0]!.id, startDate: today });

    await start(page, 0);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-all').click();
    await page.getByTestId('search').fill(c!.code);
    await page.getByRole('button', { name: new RegExp(c!.code) }).first().click();
    await expect(page.getByTestId('internet-plan').filter({ visible: true })).toContainText('50 Mbps');
    await expect(page.getByTestId('due-split').filter({ visible: true })).toContainText('Internet ₹2,400.00');
    await page.screenshot({ path: 'test-results/agent-internet-customer.png' });
    await page.getByTestId('collect').click();
    await page.getByTestId('service-INTERNET').click();
    await page.getByTestId('amount-full').filter({ visible: true }).click();
    await expect(page.getByTestId('save-payment')).toContainText('₹2,400.00');
    await page.screenshot({ path: 'test-results/agent-internet-collect.png' });
    await page.getByTestId('save-payment').click();
    await expect(page.getByTestId('payment-result')).toHaveText('Payment saved');
    const [after] = await query<{ due: string; service: string }>(
      `SELECT b.outstanding::text AS due, (SELECT service FROM payments WHERE customer_id = b.customer_id ORDER BY created_at DESC LIMIT 1) AS service FROM customer_balances b WHERE b.customer_id = $1`,
      [c!.id],
    );
    expect(after).toEqual({ due: c!.cable, service: 'INTERNET' });
  });

  test('internet: the agent sells a plan, then changes it; the bill changes by itself', async ({ page }) => {
    const r = await fetch(`${state.apiBase}/api/v1/internet/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await adminToken()}` },
      body: JSON.stringify({ name: 'Turbo', speedMbps: 200, prices: [{ durationMonths: 1, price: '700' }, { durationMonths: 6, price: '3600' }] }),
    });
    expect(r.status).toBe(201);
    const [month, half] = ((await r.json()) as { data: { id: string }[] }).data;
    const [c] = await query<{ id: string; code: string }>(
      `SELECT c.id, c.customer_code AS code FROM customers c JOIN customer_current_agent ca ON ca.customer_id = c.id
        WHERE ca.agent_id = $1 AND c.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM internet_subscriptions t WHERE t.customer_id = c.id) ORDER BY c.customer_code DESC LIMIT 1`,
      [state.agents[0]!.id],
    );
    const term = async () =>
      (
        await query<{ price: string; months: number; auto: boolean; bill: string; bills: number }>(
          `SELECT t.price::text, t.duration_months AS months, t.auto_renew AS auto, i.total::text AS bill,
                  (SELECT count(*)::int FROM invoices x WHERE x.customer_id = t.customer_id AND x.kind = 'INTERNET' AND x.status <> 'CANCELLED') AS bills
             FROM internet_subscriptions t JOIN invoices i ON i.id = t.invoice_id WHERE t.customer_id = $1`,
          [c!.id],
        )
      )[0];

    await start(page, 0);
    await page.getByTestId('go-list').click();
    await page.getByTestId('filter-all').click();
    await page.getByTestId('search').fill(c!.code);
    await page.getByRole('button', { name: new RegExp(c!.code) }).first().click();
    await page.getByTestId('sell-internet').click();
    await expect(page.getByTestId('save-internet')).toBeDisabled();
    await page.getByTestId(`plan-${half!.id}`).click();
    await expect(page.getByTestId('internet-price')).toHaveValue('3600');
    await page.getByTestId('internet-price').fill('3500');
    await page.getByTestId('internet-start').fill('31022026');
    await expect(page.getByTestId('save-internet')).toBeDisabled(); // no such date
    await page.getByTestId('internet-start').fill(new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10).split('-').reverse().join(''));
    await expect(page.getByTestId('internet-end')).not.toHaveText('—');
    await page.screenshot({ path: 'test-results/agent-internet-sell.png', fullPage: true });
    await page.getByTestId('save-internet').click();
    await expect(page.getByTestId('internet-done')).toContainText('₹3,500.00');
    expect(await term()).toEqual({ price: '3500.00', months: 6, auto: true, bill: '3500.00', bills: 1 });
    await page.getByTestId('internet-back').click();

    await expect(page.getByTestId('internet-plan').filter({ visible: true })).toContainText('200 Mbps');
    await page.screenshot({ path: 'test-results/agent-internet-card.png', fullPage: true });
    await page.getByTestId('change-internet').click();
    await expect(page.getByTestId('internet-price')).toHaveValue('3500');
    await page.getByTestId('internet-price').fill('3000');
    await page.getByTestId('auto-next').click();
    await page.getByTestId('internet-reason-reasonAgreedPrice').click();
    await page.screenshot({ path: 'test-results/agent-internet-change.png', fullPage: true });
    await page.getByTestId('save-internet').click();
    await expect(page.getByTestId('internet-done')).toContainText('₹3,000.00');
    expect(await term()).toEqual({ price: '3000.00', months: 6, auto: false, bill: '3000.00', bills: 1 });

    // A much cheaper plan waives more than the limit: refused with a clear message, nothing changes.
    await page.getByTestId('internet-back').click();
    await page.getByTestId('change-internet').click();
    await page.getByTestId(`plan-${month!.id}`).click();
    await page.getByTestId('internet-reason-reasonChangedPlan').click();
    await page.getByTestId('save-internet').click();
    await expect(visibleText(page, 'must be entered by the super admin')).toBeVisible();
    expect(await term()).toMatchObject({ price: '3000.00', bills: 1 });
  });

  test('switches to Gujarati', async ({ page }) => {
    await start(page, 0);
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.getByTestId('lang-gu').click();
    await page.goBack();
    await expect(page.getByTestId('go-list')).toHaveText(GUJARATI_TODAYS_LIST);
  });
});
