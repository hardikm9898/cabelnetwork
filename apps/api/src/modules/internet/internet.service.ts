import { Inject, Injectable, Logger } from '@nestjs/common';
import { Selectable, sql } from 'kysely';
import type {
  CreateInternetPlansRequest,
  InternetStatus,
  ListInternetQuery,
  SellInternetRequest,
  StopInternetRequest,
  UpdateInternetPlanRequest,
  UpdateInternetRequest,
} from '@cablenet/contracts';
import { addDays, businessDateOf, durationLabel, formatDateIN, fromPaise, internetEndDate, periodLabel, toPaise } from '@cablenet/domain';
import { DATABASE, Database } from '../../db/database';
import type { InternetSubscriptionsTable } from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../common/errors';
import { Page } from '../../common/http';
import type { AuthUser } from '../../common/request-context';
import { AuditService } from '../core/audit.service';
import { NotificationsService } from '../core/notifications.service';
import { SettingsService } from '../core/settings.service';
import { CustomerAccessService } from '../customers/customer-access.service';
import { AlertsService } from '../finance/alerts.service';
import { assertWithinApprovalLimit } from '../finance/approval-limits';
import { LedgerService } from '../finance/ledger.service';
import { EXPIRY_NOTICE_DAYS, internetRanked, isExpiring } from './internet-queries';

type Term = Selectable<InternetSubscriptionsTable>;
type PlanSnapshot = Pick<Term, 'planId' | 'planName' | 'speedMbps' | 'durationMonths' | 'listPrice'>;

const m = (v: unknown) => fromPaise(toPaise(String(v ?? '0')));

/** A sold plan in one line, for office notices. */
const termText = (t: Pick<Term, 'planName' | 'speedMbps' | 'durationMonths' | 'price' | 'listPrice' | 'startDate' | 'endDate'>) =>
  `${t.planName} (${t.speedMbps} Mbps, ${durationLabel(t.durationMonths)}) at ₹${m(t.price)}` +
  `${toPaise(t.price) !== toPaise(t.listPrice) ? ` (price list ₹${m(t.listPrice)})` : ''}, ${formatDateIN(t.startDate)} to ${formatDateIN(t.endDate)}`;

/**
 * Internet plans (FINANCIAL_LOGIC §11): the price list, and plans sold to customers. A sale is a
 * fixed term (e.g. 6 months) at a fixed price with one bill for the whole term, in the same
 * ledger as cable. Correcting or deleting a sale cancels its bill; nothing is erased.
 */
@Injectable()
export class InternetService {
  private readonly logger = new Logger(InternetService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly settings: SettingsService,
    private readonly access: CustomerAccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly alerts: AlertsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Price list
  // ---------------------------------------------------------------------------

  /** All plans that are not deleted, with how many customers are on each now. Agents: only those on sale. */
  async plans(user: AuthUser) {
    const today = businessDateOf(new Date());
    let q = this.db
      .selectFrom('internetPlans as p')
      .select(['p.id', 'p.name', 'p.speedMbps', 'p.durationMonths', 'p.price', 'p.description', 'p.active'])
      .select(
        sql<number>`(SELECT count(*)::int FROM internet_subscriptions t JOIN customers c ON c.id = t.customer_id AND c.deleted_at IS NULL
                     WHERE t.plan_id = p.id AND t.cancelled_at IS NULL AND ${today}::date BETWEEN t.start_date AND t.end_date)`.as('customers'),
      )
      .where('p.deletedAt', 'is', null)
      .orderBy('p.speedMbps')
      .orderBy('p.name')
      .orderBy('p.durationMonths');
    if (user.role === 'AGENT') q = q.where('p.active', '=', true);
    return q.execute();
  }

  async createPlans(input: CreateInternetPlansRequest, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const created = [];
      for (const { durationMonths, price } of input.prices) {
        await this.assertPlanFree(trx, input.name, input.speedMbps, durationMonths, null);
        const plan = await trx
          .insertInto('internetPlans')
          .values({ name: input.name, speedMbps: input.speedMbps, durationMonths, price, description: input.description ?? null, createdBy: actor.id, updatedBy: actor.id })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'internet_plan.create', entityType: 'internet_plan', entityId: plan.id, after: plan });
        created.push(plan);
      }
      return created;
    });
  }

  /** Changes the price list only; plans already sold keep what was agreed. */
  async updatePlan(id: string, input: UpdateInternetPlanRequest, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const before = await this.lockPlan(trx, id);
      const next = {
        name: input.name ?? before.name,
        speedMbps: input.speedMbps ?? before.speedMbps,
        durationMonths: input.durationMonths ?? before.durationMonths,
        price: input.price ?? before.price,
        description: input.description === undefined ? before.description : input.description,
        active: input.active ?? before.active,
      };
      await this.assertPlanFree(trx, next.name, next.speedMbps, next.durationMonths, id);
      const after = await trx.updateTable('internetPlans').set({ ...next, updatedBy: actor.id }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'internet_plan.update', entityType: 'internet_plan', entityId: id, before, after });
      return after;
    });
  }

  /** Off the price list. Customers who bought it keep it until it ends (and it can still renew). */
  async deletePlan(id: string, reason: string, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const before = await this.lockPlan(trx, id);
      await trx.updateTable('internetPlans').set({ active: false, deletedAt: sql<Date>`now()`, deletedBy: actor.id, updatedBy: actor.id }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'internet_plan.delete', entityType: 'internet_plan', entityId: id, before, reason });
      return { id };
    });
  }

  private async lockPlan(trx: Database, id: string) {
    const p = await trx.selectFrom('internetPlans').selectAll().where('id', '=', id).where('deletedAt', 'is', null).forUpdate().executeTakeFirst();
    if (!p) throw notFound('INTERNET_PLAN_NOT_FOUND', 'Internet plan not found');
    return p;
  }

  private async assertPlanFree(trx: Database, name: string, speedMbps: number, durationMonths: number, exceptId: string | null) {
    let q = trx
      .selectFrom('internetPlans')
      .select('id')
      .where(sql<boolean>`lower(name) = lower(${name})`)
      .where('speedMbps', '=', speedMbps)
      .where('durationMonths', '=', durationMonths)
      .where('deletedAt', 'is', null);
    if (exceptId) q = q.where('id', '!=', exceptId);
    if (await q.executeTakeFirst()) {
      throw conflict('INTERNET_PLAN_EXISTS', `${name} (${speedMbps} Mbps, ${durationLabel(durationMonths)}) is already in the list; edit that one`);
    }
  }

  // ---------------------------------------------------------------------------
  // Plans sold to a customer
  // ---------------------------------------------------------------------------

  /** Every plan this customer bought, newest first, with its bill (deleted ones included). */
  async forCustomer(customerId: string, user: AuthUser) {
    await this.access.assertCanAccess(user, customerId);
    const today = businessDateOf(new Date());
    const rows = await this.termRows(this.db)
      .where('t.customerId', '=', customerId)
      .orderBy('t.startDate', 'desc')
      .orderBy('t.createdAt', 'desc')
      .execute();
    const live = rows.filter((r) => !r.cancelledAt);
    const latest = live[0]?.id;
    return rows.map((r) => ({ ...this.withStatus(r, today), hasLater: !r.cancelledAt && r.id !== latest }));
  }

  private async term(db: Database, id: string) {
    return this.withStatus(await this.termRows(db).where('t.id', '=', id).executeTakeFirstOrThrow(), businessDateOf(new Date()));
  }

  private termRows(db: Database) {
    return db
      .selectFrom('internetSubscriptions as t')
      .innerJoin('invoices as i', 'i.id', 't.invoiceId')
      .select([
        't.id', 't.customerId', 't.planId', 't.planName', 't.speedMbps', 't.durationMonths', 't.listPrice', 't.price', 't.startDate', 't.endDate',
        't.autoRenew', 't.notes', 't.cancelledAt', 't.cancelReason', 't.createdAt', 't.invoiceId', 'i.invoiceNumber', 'i.amountPaid', 'i.dueDate',
      ]);
  }

  private withStatus<T extends { startDate: string; endDate: string; cancelledAt: Date | null; price: string; amountPaid: string }>(t: T, today: string) {
    const status: InternetStatus = t.cancelledAt ? 'CANCELLED' : t.startDate > today ? 'UPCOMING' : t.endDate < today ? 'EXPIRED' : 'ACTIVE';
    return {
      ...t,
      status,
      balance: t.cancelledAt ? '0.00' : fromPaise(toPaise(t.price) - toPaise(t.amountPaid)),
      daysLeft: status === 'ACTIVE' ? Math.round((Date.parse(t.endDate) - Date.parse(today)) / 86_400_000) : null,
    };
  }

  /** Sells a plan: the term starts on any date and its bill is made at once. Agents: their own customers; the office is told. */
  async sell(customerId: string, input: SellInternetRequest, actor: AuthUser) {
    const sold = await this.db.transaction().execute(async (trx) => {
      await this.access.assertCanAccess(actor, customerId, trx);
      const customer = await this.ledger.lockCustomer(trx, customerId);
      const { deletedAt } = await trx.selectFrom('customers').select('deletedAt').where('id', '=', customerId).executeTakeFirstOrThrow();
      if (deletedAt) throw conflict('CUSTOMER_DELETED', 'This customer is deleted; restore it first');
      if (customer.status === 'INACTIVE' || customer.status === 'DISCONNECTED') throw unprocessable('CUSTOMER_NOT_ACTIVE', 'Reactivate the customer before selling a plan');
      const plan = await this.sellablePlan(trx, input.planId);
      const id = await this.createTerm(
        trx,
        { ...plan, customerId, price: input.price ?? plan.listPrice, startDate: input.startDate, autoRenew: input.autoRenew, notes: input.notes ?? null },
        actor.id,
      );
      await this.ledger.allocate(trx, customerId, actor.id);
      const after = await this.term(trx, id);
      await this.audit.record(trx, { action: 'internet.sold', entityType: 'internet_subscription', entityId: id, after });
      return after;
    });
    if (actor.role === 'AGENT') await this.tellOffice('INTERNET_SOLD_BY_AGENT', actor, customerId, `sold ${termText(sold)}`);
    return sold;
  }

  /**
   * Corrects a sale (plan, price, start date) or its renewal setting. When the money or the dates
   * change, the bill is cancelled and made again; payments on it move to the new bill.
   * Agents: their own customers; the office is told.
   */
  async update(id: string, input: UpdateInternetRequest, actor: AuthUser) {
    const { before: old, after: now } = await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTerm(trx, id, actor);
      const before = await this.term(trx, id);
      const planChanged = input.planId !== undefined && input.planId !== t.planId;
      const startChanged = input.startDate !== undefined && input.startDate !== t.startDate;
      const plan: PlanSnapshot = planChanged ? await this.sellablePlan(trx, input.planId!) : t;
      const price = input.price ?? (planChanged ? plan.listPrice : t.price);
      const startDate = input.startDate ?? t.startDate;
      // A plan stopped early keeps its end unless the term itself changes.
      const endDate = planChanged || startChanged ? internetEndDate(startDate, plan.durationMonths) : t.endDate;
      if (input.autoRenew && (await this.laterTerm(trx, t.customerId, t.startDate, id))) {
        throw conflict('INTERNET_LATER_PLAN', 'A later plan is already sold to this customer; set automatic renewal on that one');
      }

      let invoiceId = t.invoiceId;
      if (planChanged || startChanged || toPaise(price) !== toPaise(t.price)) {
        await this.assertNoOverlap(trx, t.customerId, startDate, endDate, id);
        // Lowering the price waives money: same approval limit as a discount.
        const reduction = toPaise(t.price) - toPaise(price);
        if (reduction > 0n) await assertWithinApprovalLimit(trx, this.settings, actor, t.customerId, fromPaise(reduction));
        await this.cancelBill(trx, t.invoiceId, `Internet plan corrected: ${input.reason}`, actor);
        invoiceId = await this.issueBill(trx, { ...plan, customerId: t.customerId, price, startDate, endDate }, 'ADMIN', actor.id);
      }
      await trx
        .updateTable('internetSubscriptions')
        .set({
          planId: plan.planId,
          planName: plan.planName,
          speedMbps: plan.speedMbps,
          durationMonths: plan.durationMonths,
          listPrice: plan.listPrice,
          price,
          startDate,
          endDate,
          autoRenew: input.autoRenew ?? t.autoRenew,
          notes: input.notes === undefined ? t.notes : input.notes,
          invoiceId,
          updatedBy: actor.id,
        })
        .where('id', '=', id)
        .execute();
      await this.ledger.allocate(trx, t.customerId, actor.id);
      const after = await this.term(trx, id);
      await this.audit.record(trx, { action: 'internet.updated', entityType: 'internet_subscription', entityId: id, before, after, reason: input.reason });
      return { before, after };
    });
    if (actor.role === 'AGENT') await this.tellOffice('INTERNET_CHANGED_BY_AGENT', actor, now.customerId, `changed ${termText(old)} to ${termText(now)}: ${input.reason}`);
    return now;
  }

  /** Ends the service early and stops renewal. The bill stays: give a discount if money is to be returned. */
  async stop(id: string, input: StopInternetRequest, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const t = await this.lockTerm(trx, id, actor);
      if (input.endDate < t.startDate || input.endDate >= t.endDate) {
        throw unprocessable('INVALID_END_DATE', `Choose a last day between ${t.startDate} and ${addDays(t.endDate, -1)}`);
      }
      await trx.updateTable('internetSubscriptions').set({ endDate: input.endDate, autoRenew: false, updatedBy: actor.id }).where('id', '=', id).execute();
      await this.audit.record(trx, {
        action: 'internet.stopped',
        entityType: 'internet_subscription',
        entityId: id,
        before: { endDate: t.endDate, autoRenew: t.autoRenew },
        after: { endDate: input.endDate, autoRenew: false },
        reason: input.reason,
      });
      return this.term(trx, id);
    });
  }

  /** Deletes a sale made by mistake: its bill is cancelled and money on it becomes free again. */
  async cancel(id: string, reason: string, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const t = await this.lockTerm(trx, id, actor);
      const before = await this.term(trx, id);
      await assertWithinApprovalLimit(trx, this.settings, actor, t.customerId, t.price);
      await this.cancelBill(trx, t.invoiceId, `Internet plan deleted: ${reason}`, actor);
      await trx
        .updateTable('internetSubscriptions')
        .set({ autoRenew: false, cancelledAt: sql<Date>`now()`, cancelledBy: actor.id, cancelReason: reason, updatedBy: actor.id })
        .where('id', '=', id)
        .execute();
      await this.ledger.allocate(trx, t.customerId, actor.id);
      const after = await this.term(trx, id);
      await this.audit.record(trx, { action: 'internet.deleted', entityType: 'internet_subscription', entityId: id, before, after, reason });
      return after;
    });
  }

  // ---------------------------------------------------------------------------
  // Office list
  // ---------------------------------------------------------------------------

  async list(q: ListInternetQuery) {
    const today = businessDateOf(new Date());
    const where = [sql`c.deleted_at IS NULL`];
    // Without a filter: one row per customer (the plan that matters now).
    if (!q.status) where.push(sql`t.rank = 1`);
    else if (q.status === 'EXPIRING') where.push(isExpiring(today));
    else if (q.status === 'EXPIRED') where.push(sql`t.status = 'EXPIRED' AND NOT t.has_later`);
    else where.push(sql`t.status = ${q.status}`);
    if (q.planId) where.push(sql`t.plan_id = ${q.planId}::uuid`);
    if (q.agentId) where.push(sql`ca.agent_id = ${q.agentId}::uuid`);
    if (q.q) {
      const term = `%${q.q.replace(/[\\%_]/g, (x) => `\\${x}`)}%`;
      where.push(sql`(c.name ILIKE ${term} OR c.customer_code ILIKE ${term} OR c.mobile LIKE ${term} OR s.name ILIKE ${term})`);
    }
    const from = sql`
      FROM (${internetRanked(today)}) t
      JOIN customers c ON c.id = t.customer_id
      JOIN societies s ON s.id = c.society_id
      JOIN invoices i ON i.id = t.invoice_id
      LEFT JOIN customer_current_agent ca ON ca.customer_id = c.id
      LEFT JOIN users u ON u.id = ca.agent_id
      WHERE ${sql.join(where, sql` AND `)}`;
    const [rows, count] = await Promise.all([
      sql<Record<string, unknown>>`
        SELECT t.id, t.customer_id, c.customer_code, c.name AS customer_name, c.mobile, c.status::text AS customer_status, s.name AS society_name, u.full_name AS agent_name,
               t.plan_id, t.plan_name, t.speed_mbps, t.duration_months, t.price, t.start_date, t.end_date, t.auto_renew, t.has_later, t.status,
               i.amount_paid, t.price - i.amount_paid AS balance,
               CASE WHEN t.status = 'ACTIVE' THEN t.end_date - ${today}::date END AS days_left
        ${from}
        ORDER BY ${q.status === 'EXPIRED' ? sql`t.end_date DESC` : sql`t.end_date`}, c.name, t.id
        LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`.execute(this.db),
      sql<{ n: string }>`SELECT count(*) AS n ${from}`.execute(this.db),
    ]);
    return new Page(
      rows.rows.map((r) => ({ ...r, price: m(r.price), amountPaid: m(r.amountPaid), balance: m(r.balance) })),
      { page: q.page, pageSize: q.pageSize, total: Number(count.rows[0]?.n ?? 0) },
    );
  }

  // ---------------------------------------------------------------------------
  // Jobs
  // ---------------------------------------------------------------------------

  /** Plans set to renew that have ended: sells the same plan again at the same price, until caught up. */
  async renewDue(today: string): Promise<{ renewed: number; failed: number }> {
    const due = await this.db
      .selectFrom('internetSubscriptions as t')
      .innerJoin('customers as c', 'c.id', 't.customerId')
      .select(['t.id', 't.customerId'])
      .where('t.autoRenew', '=', true)
      .where('t.cancelledAt', 'is', null)
      .where('t.endDate', '<', today)
      .where('c.deletedAt', 'is', null)
      .where('c.status', 'in', ['ACTIVE', 'SUSPENDED'])
      .execute();
    let renewed = 0;
    let failed = 0;
    for (const { id, customerId } of due) {
      try {
        renewed += await this.db.transaction().execute((trx) => this.renewIn(trx, id, customerId, today));
        await this.alerts.resolveOpen(this.db, 'INTERNET_RENEWAL_FAILED', id, 'Renewed', null);
      } catch (err) {
        failed++;
        this.logger.error({ err, internetSubscriptionId: id }, 'internet renewal failed');
        await this.alerts.raise(this.db, {
          type: 'INTERNET_RENEWAL_FAILED',
          severity: 'WARNING',
          entityType: 'internet_subscription',
          entityId: id,
          message: `Automatic renewal of an internet plan failed: ${(err as Error).message}`.slice(0, 500),
          details: { customerId },
        });
      }
    }
    return { renewed, failed };
  }

  private async renewIn(trx: Database, id: string, customerId: string, today: string): Promise<number> {
    await this.ledger.lockCustomer(trx, customerId);
    let last = await trx.selectFrom('internetSubscriptions').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    let n = 0;
    while (!last.cancelledAt && last.autoRenew && last.endDate < today) {
      if (await this.laterTerm(trx, customerId, last.startDate, last.id)) {
        await trx.updateTable('internetSubscriptions').set({ autoRenew: false }).where('id', '=', last.id).execute();
        break;
      }
      const nextId = await this.createTerm(trx, { ...last, startDate: addDays(last.endDate, 1), autoRenew: true, notes: null }, null);
      await this.audit.record(trx, { action: 'internet.renewed', entityType: 'internet_subscription', entityId: nextId, after: { renewedFrom: last.id, price: last.price } });
      last = await trx.selectFrom('internetSubscriptions').selectAll().where('id', '=', nextId).executeTakeFirstOrThrow();
      n++;
    }
    if (n > 0) await this.ledger.allocate(trx, customerId, null);
    return n;
  }

  /** Once a day: tells the office how many plans end soon without a renewal. */
  async notifyExpiring(today: string): Promise<{ expiring: number }> {
    const r = await sql<{ n: string }>`
      SELECT count(*) AS n FROM (${internetRanked(today)}) t JOIN customers c ON c.id = t.customer_id
      WHERE c.deleted_at IS NULL AND c.status IN ('ACTIVE', 'SUSPENDED') AND ${isExpiring(today)}`.execute(this.db);
    const expiring = Number(r.rows[0]?.n ?? 0);
    if (expiring > 0) {
      await this.notifications.notifyOffice(this.db, {
        type: 'INTERNET_EXPIRING',
        title: 'Internet plans ending soon',
        body: `${expiring} internet plan(s) end within ${EXPIRY_NOTICE_DAYS} days. Open Internet → Ending soon to renew them.`,
      });
    }
    return { expiring };
  }

  private async tellOffice(type: 'INTERNET_SOLD_BY_AGENT' | 'INTERNET_CHANGED_BY_AGENT', actor: AuthUser, customerId: string, what: string) {
    const c = await this.db.selectFrom('customers').select(['name', 'customerCode']).where('id', '=', customerId).executeTakeFirstOrThrow();
    await this.notifications.notifyOffice(this.db, {
      type,
      title: type === 'INTERNET_SOLD_BY_AGENT' ? 'Internet plan sold by agent' : 'Internet plan changed by agent',
      body: `${actor.fullName}, ${c.name} (${c.customerCode}): ${what}`,
      data: { customerId },
    });
  }

  // ---------------------------------------------------------------------------
  // Building blocks (inside the customer-locked transaction)
  // ---------------------------------------------------------------------------

  private async lockTerm(trx: Database, id: string, actor: AuthUser): Promise<Term> {
    const head = await trx.selectFrom('internetSubscriptions').select('customerId').where('id', '=', id).executeTakeFirst();
    if (!head) throw notFound('INTERNET_NOT_FOUND', 'Internet plan not found');
    await this.access.assertCanAccess(actor, head.customerId, trx);
    await this.ledger.lockCustomer(trx, head.customerId);
    const t = await trx.selectFrom('internetSubscriptions').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    if (t.cancelledAt) throw conflict('INTERNET_CANCELLED', 'This internet plan was deleted');
    return t;
  }

  private async sellablePlan(trx: Database, planId: string): Promise<PlanSnapshot> {
    const p = await trx.selectFrom('internetPlans').selectAll().where('id', '=', planId).where('deletedAt', 'is', null).executeTakeFirst();
    if (!p) throw unprocessable('INTERNET_PLAN_NOT_FOUND', 'Internet plan not found');
    if (!p.active) throw unprocessable('INTERNET_PLAN_OFF', 'This plan is switched off; switch it on in the plan list first');
    return { planId: p.id, planName: p.name, speedMbps: p.speedMbps, durationMonths: p.durationMonths, listPrice: p.price };
  }

  private laterTerm(trx: Database, customerId: string, startDate: string, exceptId: string | null) {
    let q = trx
      .selectFrom('internetSubscriptions')
      .select('id')
      .where('customerId', '=', customerId)
      .where('cancelledAt', 'is', null)
      .where('startDate', '>', startDate);
    if (exceptId) q = q.where('id', '!=', exceptId);
    return q.executeTakeFirst();
  }

  private async assertNoOverlap(trx: Database, customerId: string, startDate: string, endDate: string, exceptId: string | null) {
    let q = trx
      .selectFrom('internetSubscriptions')
      .select(['planName', 'startDate', 'endDate'])
      .where('customerId', '=', customerId)
      .where('cancelledAt', 'is', null)
      .where('startDate', '<=', endDate)
      .where('endDate', '>=', startDate);
    if (exceptId) q = q.where('id', '!=', exceptId);
    const other = await q.orderBy('startDate').executeTakeFirst();
    if (other) {
      throw conflict(
        'INTERNET_OVERLAP',
        `This customer already has ${other.planName} from ${other.startDate} to ${other.endDate}. Start the new plan after it, or change, stop or delete that one first.`,
      );
    }
  }

  private async createTerm(
    trx: Database,
    t: PlanSnapshot & Pick<Term, 'customerId' | 'price' | 'startDate' | 'autoRenew' | 'notes'>,
    actorId: string | null,
  ): Promise<string> {
    const endDate = internetEndDate(t.startDate, t.durationMonths);
    await this.assertNoOverlap(trx, t.customerId, t.startDate, endDate, null);
    const invoiceId = await this.issueBill(trx, { ...t, endDate }, actorId ? 'ADMIN' : 'SCHEDULER', actorId);
    // Only the newest plan renews by itself; an older one must not come back after a new sale.
    const isNewest = !(await this.laterTerm(trx, t.customerId, t.startDate, null));
    if (isNewest) await trx.updateTable('internetSubscriptions').set({ autoRenew: false }).where('customerId', '=', t.customerId).where('autoRenew', '=', true).execute();
    const row = await trx
      .insertInto('internetSubscriptions')
      .values({
        customerId: t.customerId,
        planId: t.planId,
        planName: t.planName,
        speedMbps: t.speedMbps,
        durationMonths: t.durationMonths,
        listPrice: t.listPrice,
        price: t.price,
        startDate: t.startDate,
        endDate,
        autoRenew: t.autoRenew && isNewest,
        notes: t.notes,
        invoiceId,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** One bill for the whole term. A plan that starts later is billed today, so it can be paid now, but it is due only once it starts. */
  private async issueBill(
    trx: Database,
    t: PlanSnapshot & Pick<Term, 'customerId' | 'price' | 'startDate' | 'endDate'>,
    source: 'ADMIN' | 'SCHEDULER',
    actorId: string | null,
  ): Promise<string> {
    const today = businessDateOf(new Date());
    const billingDate = t.startDate < today ? t.startDate : today;
    const { dueDays } = await this.settings.get('billing.defaults', trx);
    const amount = toPaise(t.price);
    const what = `Internet ${t.planName} (${t.speedMbps} Mbps, ${durationLabel(t.durationMonths)}) ${periodLabel(t.startDate, t.endDate)}`;
    const number = await this.ledger.nextNumber(trx, 'INV', billingDate);
    const invoice = await trx
      .insertInto('invoices')
      .values({
        invoiceNumber: number,
        kind: 'INTERNET',
        service: 'INTERNET',
        customerId: t.customerId,
        periodStart: t.startDate,
        periodEnd: t.endDate,
        billingDate,
        dueDate: addDays(t.startDate, dueDays),
        subtotal: t.price,
        total: t.price,
        previousOutstandingSnapshot: fromPaise(await this.ledger.balance(trx, t.customerId)),
        status: amount === 0n ? 'PAID' : 'UNPAID',
        description: what,
        source,
        createdBy: actorId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('invoiceItems')
      .values({ invoiceId: invoice.id, itemType: 'SUBSCRIPTION', description: what, months: t.durationMonths, amount: t.price, periodStart: t.startDate, periodEnd: t.endDate })
      .execute();
    if (amount > 0n) {
      await this.ledger.post(trx, { customerId: t.customerId, entryDate: billingDate, type: 'CHARGE', amount, description: `${what} (${number})`, invoiceId: invoice.id, createdBy: actorId });
    }
    return invoice.id;
  }

  private async cancelBill(trx: Database, invoiceId: string, why: string, actor: AuthUser) {
    const inv = await trx.selectFrom('invoices').select('invoiceNumber').where('id', '=', invoiceId).executeTakeFirstOrThrow();
    await this.ledger.reverse(trx, { invoiceId }, businessDateOf(new Date()), `Invoice ${inv.invoiceNumber} cancelled: ${why}`, actor.id);
    await this.ledger.releaseAllocations(trx, { invoiceId }, actor.id);
    await trx
      .updateTable('invoices')
      .set({ status: 'CANCELLED', amountPaid: '0.00', cancelledAt: sql<Date>`now()`, cancelledBy: actor.id, cancelReason: why })
      .where('id', '=', invoiceId)
      .execute();
  }
}
