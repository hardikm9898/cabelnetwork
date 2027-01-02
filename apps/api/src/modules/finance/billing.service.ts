import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { ListInvoicesQuery, ManualInvoiceRequest, RebillRequest } from '@cablenet/contracts';
import {
  addDays,
  addMonths,
  BillingPeriod,
  businessDateOf,
  duePeriods,
  firstPeriodStart,
  fromPaise,
  Paise,
  periodAt,
  periodLabel,
  rateOn,
  splitBalance,
  toPaise,
} from '@cablenet/domain';
import { DATABASE, Database } from '../../db/database';
import { assertWithinApprovalLimit } from './approval-limits';
import { conflict, notFound, unprocessable } from '../../common/errors';
import { Page } from '../../common/http';
import type { AuthUser } from '../../common/request-context';
import { AuditService } from '../core/audit.service';
import { SettingsService } from '../core/settings.service';
import { NotificationsService } from '../core/notifications.service';
import { CustomerAccessService } from '../customers/customer-access.service';
import { AlertsService } from './alerts.service';
import { LedgerService } from './ledger.service';
import { SubscriptionsService } from './subscriptions.service';

export interface BillingRunResult {
  runId: string;
  asOf: string;
  invoicesCreated: number;
  periodsSkipped: number;
  errors: { subscriptionId: string; message: string }[];
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly ledger: LedgerService,
    private readonly subscriptions: SubscriptionsService,
    private readonly alerts: AlertsService,
    private readonly audit: AuditService,
    private readonly access: CustomerAccessService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Subscriptions that may have a period to bill as of `asOf`. Subscriptions paused for a
   * missing rate (open NO_RATE_FOR_PERIOD alert) are skipped until a rate is added.
   */
  private dueSubscriptionIds(asOf: string) {
    return this.db
      .selectFrom('customerSubscriptions as s')
      .select('s.id')
      .where('s.billingMode', '=', 'AUTO')
      .where('s.nextPeriodStart', '<=', asOf)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('systemAlerts as a')
              .select('a.id')
              .where('a.type', '=', 'NO_RATE_FOR_PERIOD')
              .where('a.resolvedAt', 'is', null)
              .whereRef('a.entityId', '=', sql<string>`s.id::text`),
          ),
        ),
      )
      .where((eb) =>
        eb.or([eb('s.status', '!=', 'ENDED'), eb.and([eb('s.endDate', 'is not', null), eb('s.nextPeriodStart', '<=', eb.ref('s.endDate'))])]),
      )
      .orderBy('s.nextPeriodStart')
      .execute();
  }

  async hasDueWork(asOf: string): Promise<boolean> {
    return (await this.dueSubscriptionIds(asOf)).length > 0;
  }

  /**
   * Issues every invoice that has become due by `asOf`. Safe to run any number of times and
   * concurrently: each period is created in its own customer-locked transaction and the
   * (subscription, period_start) unique index rejects duplicates.
   */
  async run(asOf: string, trigger: 'SCHEDULED' | 'MANUAL', actorId: string | null): Promise<BillingRunResult> {
    const run = await this.db
      .insertInto('billingRuns')
      .values({ asOf, trigger, triggeredBy: actorId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const result: BillingRunResult = { runId: run.id, asOf, invoicesCreated: 0, periodsSkipped: 0, errors: [] };

    for (const { id } of await this.dueSubscriptionIds(asOf)) {
      try {
        const r = await this.billSubscription(id, asOf, run.id, actorId);
        result.invoicesCreated += r.created;
        result.periodsSkipped += r.skipped;
      } catch (err) {
        const message = (err as Error).message;
        this.logger.error({ err, subscriptionId: id }, 'billing failed for subscription');
        result.errors.push({ subscriptionId: id, message });
      }
    }

    await this.db
      .updateTable('billingRuns')
      .set({
        finishedAt: sql<Date>`now()`,
        status: result.errors.length ? 'FAILED' : 'COMPLETED',
        invoicesCreated: result.invoicesCreated,
        periodsSkipped: result.periodsSkipped,
        errors: JSON.stringify(result.errors),
      })
      .where('id', '=', run.id)
      .execute();
    if (result.errors.length) {
      await this.alerts.raise(this.db, {
        type: 'BILLING_RUN_ERRORS',
        severity: 'CRITICAL',
        entityType: 'billing_run',
        entityId: run.id,
        message: `Billing run for ${asOf} had ${result.errors.length} error(s)`,
        details: result.errors,
      });
    }
    return result;
  }

  /**
   * Bills one subscription up to `asOf`, one period per transaction. Customers billed by hand are
   * left alone unless `includeManual` (a person asked for these bills: re-bill).
   */
  async billSubscription(subscriptionId: string, asOf: string, runId: string | null, actorId: string | null, includeManual = false) {
    let created = 0;
    let skipped = 0;
    for (let guard = 0; guard < 240; guard++) {
      const outcome = await this.db.transaction().execute(async (trx) => {
        await this.subscriptions.lock(trx, subscriptionId);
        const { sub, terms, rates, suspensions } = await this.subscriptions.planInputs(trx, subscriptionId);
        if (sub.billingMode !== 'AUTO' && !includeManual) return 'DONE' as const;
        const [next] = duePeriods(terms, rates, suspensions, asOf, 1);
        if (!next) return 'DONE' as const;

        if (next.action === 'NO_RATE') {
          await this.alerts.raise(trx, {
            type: 'NO_RATE_FOR_PERIOD',
            severity: 'WARNING',
            entityType: 'subscription',
            entityId: subscriptionId,
            message: `No monthly rate is set for the period starting ${next.period.start}; billing is paused for this customer`,
          });
          return 'DONE' as const;
        }
        if (next.action === 'BILL') {
          await this.issueSubscriptionInvoice(trx, sub, next.period, next.monthlyRate, sub.billingIntervalMonths, 'SCHEDULER', runId, actorId);
        }
        await trx
          .updateTable('customerSubscriptions')
          .set({ nextPeriodStart: addMonths(next.period.start, sub.billingIntervalMonths) })
          .where('id', '=', subscriptionId)
          .execute();
        return next.action;
      });
      if (outcome === 'DONE') break;
      if (outcome === 'BILL') created++;
      else skipped++;
    }
    return { created, skipped };
  }

  private async issueSubscriptionInvoice(
    trx: Database,
    sub: { id: string; customerId: string },
    period: BillingPeriod,
    monthlyRate: Paise,
    months: number,
    source: 'SCHEDULER' | 'ADMIN',
    runId: string | null,
    actorId: string | null,
    description?: string | null,
  ): Promise<string> {
    const amount = monthlyRate * BigInt(months);
    const previous = await this.ledger.balance(trx, sub.customerId);
    const label = periodLabel(period.start, period.end);
    const number = await this.ledger.nextNumber(trx, 'INV', period.billingDate);
    const invoice = await trx
      .insertInto('invoices')
      .values({
        invoiceNumber: number,
        kind: 'SUBSCRIPTION',
        customerId: sub.customerId,
        subscriptionId: sub.id,
        periodStart: period.start,
        periodEnd: period.end,
        billingDate: period.billingDate,
        dueDate: period.dueDate,
        subtotal: fromPaise(amount),
        total: fromPaise(amount),
        previousOutstandingSnapshot: fromPaise(previous),
        status: amount === 0n ? 'PAID' : 'UNPAID',
        description: description ?? `Cable TV subscription ${label}`,
        billingRunId: runId,
        source,
        createdBy: actorId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('invoiceItems')
      .values({
        invoiceId: invoice.id,
        itemType: 'SUBSCRIPTION',
        description: `Subscription ${label}`,
        months,
        unitRate: fromPaise(monthlyRate),
        amount: fromPaise(amount),
        periodStart: period.start,
        periodEnd: period.end,
      })
      .execute();
    if (amount > 0n) {
      await this.ledger.post(trx, {
        customerId: sub.customerId,
        entryDate: period.billingDate,
        type: 'CHARGE',
        amount,
        description: `Subscription ${label} (${number})`,
        invoiceId: invoice.id,
        createdBy: actorId,
      });
      await this.ledger.allocate(trx, sub.customerId, actorId);
    }
    return invoice.id;
  }

  /**
   * Changes the monthly charge from a month in the past, months already billed included: the bills
   * from that month on are cancelled (reasons kept), later rates are replaced by the new charge,
   * billing restarts at that month and the months are billed again at once. Money already paid
   * on the cancelled bills is applied to the new ones, oldest first. Also restarts billing for
   * months whose bills were cancelled by hand.
   */
  async rebill(subscriptionId: string, input: RebillRequest, actor: AuthUser) {
    const today = businessDateOf(new Date());
    const prepared = await this.db.transaction().execute(async (trx) => {
      const head = await trx.selectFrom('customerSubscriptions').select('customerId').where('id', '=', subscriptionId).executeTakeFirst();
      if (!head) throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found');
      // Agents: only their own customers.
      await this.access.assertCanAccess(actor, head.customerId, trx);
      await this.ledger.lockCustomer(trx, head.customerId);
      const sub = await this.subscriptions.lock(trx, subscriptionId);
      if (sub.status === 'ENDED') throw conflict('SUBSCRIPTION_ENDED', 'Billing has ended for this customer; start billing again first');
      if (input.effectiveFrom > today) throw unprocessable('USE_CHANGE_RATE', 'For a future month use "Change rate"');
      const from = firstPeriodStart(input.effectiveFrom, sub.billingAnchorDay);
      const start = from < sub.startDate ? from : sub.startDate;
      const bills = await trx
        .selectFrom('invoices')
        .selectAll()
        .where('subscriptionId', '=', subscriptionId)
        .where('kind', '=', 'SUBSCRIPTION')
        .where('status', '!=', 'CANCELLED')
        .where('periodStart', '>=', from)
        .orderBy('periodStart')
        .execute();
      // A longer bill that started earlier still covers this month: billing it again would charge it twice.
      const covering = await trx
        .selectFrom('invoices')
        .select(['invoiceNumber', 'periodStart', 'periodEnd'])
        .where('subscriptionId', '=', subscriptionId)
        .where('kind', '=', 'SUBSCRIPTION')
        .where('status', '!=', 'CANCELLED')
        .where('periodStart', '<', from)
        .where('periodEnd', '>=', from)
        .executeTakeFirst();
      if (covering) {
        throw conflict('PERIOD_ALREADY_BILLED', `${covering.invoiceNumber} covers ${covering.periodStart} to ${covering.periodEnd}; re-bill from ${covering.periodStart} instead`);
      }
      const why = `Re-billed at ₹${fromPaise(toPaise(input.monthlyRate))}/month from ${from}: ${input.reason}`;
      for (const inv of bills) {
        await assertWithinApprovalLimit(trx, this.settings, actor, inv.customerId, inv.total);
        await this.ledger.reverse(trx, { invoiceId: inv.id }, today, `Invoice ${inv.invoiceNumber} cancelled: ${why}`, actor.id);
        await this.ledger.releaseAllocations(trx, { invoiceId: inv.id }, actor.id);
        await trx
          .updateTable('invoices')
          .set({ status: 'CANCELLED', amountPaid: '0.00', cancelledAt: sql<Date>`now()`, cancelledBy: actor.id, cancelReason: why })
          .where('id', '=', inv.id)
          .execute();
      }
      // From `from` on there is one charge: the new one (nothing is billed from then any more).
      const before = await trx.selectFrom('subscriptionRates').select(['monthlyRate', 'effectiveFrom']).where('subscriptionId', '=', subscriptionId).orderBy('effectiveFrom').execute();
      await sql`SELECT set_config('cablenet.replace_unbilled_rate', 'on', true)`.execute(trx);
      await trx.deleteFrom('subscriptionRates').where('subscriptionId', '=', subscriptionId).where('effectiveFrom', '>=', from).execute();
      await sql`SELECT set_config('cablenet.replace_unbilled_rate', 'off', true)`.execute(trx);
      await trx.insertInto('subscriptionRates').values({ subscriptionId, monthlyRate: input.monthlyRate, effectiveFrom: from, reason: input.reason, createdBy: actor.id }).execute();
      await trx
        .updateTable('customerSubscriptions')
        .set({ startDate: start, nextPeriodStart: sub.billingMode === 'MANUAL' || from < sub.nextPeriodStart ? from : sub.nextPeriodStart, updatedBy: actor.id })
        .where('id', '=', subscriptionId)
        .execute();
      await this.alerts.resolveOpen(trx, 'NO_RATE_FOR_PERIOD', subscriptionId, 'Rate added', actor.id);
      await this.audit.record(trx, {
        action: 'subscription.rebilled',
        entityType: 'subscription',
        entityId: subscriptionId,
        before: { rates: before, cancelledBills: bills.map((b) => ({ number: b.invoiceNumber, periodStart: b.periodStart, total: b.total })) },
        after: { monthlyRate: input.monthlyRate, effectiveFrom: from, startDate: start },
        reason: input.reason,
      });
      return { customerId: sub.customerId, cancelled: bills.length, cancelledTotal: fromPaise(bills.reduce((a, b) => a + toPaise(b.total), 0n)), from };
    });
    const billed = await this.billNow(subscriptionId, prepared.customerId, actor);
    if (actor.role === 'AGENT') await this.tellOfficeAboutRebill(prepared.customerId, input, prepared.from, prepared.cancelled, prepared.cancelledTotal, actor);
    return { from: prepared.from, cancelled: prepared.cancelled, created: billed.created, subscription: await this.subscriptions.describe(this.db, subscriptionId) };
  }

  /**
   * Re-bill for a customer (the agent app works with customers, not subscriptions). A customer
   * who was never billed gets a plan starting that month (next month at the latest) and the
   * months up to today are billed at once. A customer whose billing has ended is left to the
   * office, so months billed by the old plan cannot be billed twice.
   */
  async rebillCustomer(customerId: string, input: RebillRequest, actor: AuthUser) {
    await this.access.assertCanAccess(actor, customerId);
    const subs = await this.db.selectFrom('customerSubscriptions').select(['id', 'status']).where('customerId', '=', customerId).orderBy('createdAt', 'desc').execute();
    const live = subs.find((x) => x.status !== 'ENDED');
    if (live) return this.rebill(live.id, input, actor);
    if (subs.length > 0) throw conflict('SUBSCRIPTION_ENDED', 'Billing has ended for this customer; the office starts it again');

    const today = businessDateOf(new Date());
    const startDate = `${input.effectiveFrom.slice(0, 7)}-01`;
    if (startDate > addMonths(`${today.slice(0, 7)}-01`, 1)) throw unprocessable('START_TOO_LATE', 'Billing can start next month at the latest');
    const sub = await this.subscriptions.create(
      customerId,
      { monthlyRate: input.monthlyRate, startDate, billingIntervalMonths: 1, billingTiming: 'ADVANCE', billingMode: 'AUTO', notes: null },
      actor,
    );
    const billed = startDate <= today ? await this.billNow(sub.id, customerId, actor) : { created: 0 };
    if (actor.role === 'AGENT') await this.tellOfficeAboutRebill(customerId, input, startDate, 0, '0.00', actor);
    return { from: startDate, cancelled: 0, created: billed.created, subscription: await this.subscriptions.describe(this.db, sub.id) };
  }

  /** Bills every month due up to today, then applies money already paid (oldest bill first). */
  private async billNow(subscriptionId: string, customerId: string, actor: AuthUser) {
    const billed = await this.billSubscription(subscriptionId, businessDateOf(new Date()), null, actor.id, true);
    await this.db.transaction().execute(async (trx) => {
      await this.ledger.lockCustomer(trx, customerId);
      await this.ledger.allocate(trx, customerId, actor.id);
    });
    return billed;
  }

  private async tellOfficeAboutRebill(customerId: string, input: RebillRequest, from: string, cancelled: number, cancelledTotal: string, actor: AuthUser) {
    const c = await this.db.selectFrom('customers').select(['name', 'customerCode']).where('id', '=', customerId).executeTakeFirstOrThrow();
    await this.notifications.notifyOffice(this.db, {
      type: 'REBILLED_BY_AGENT',
      title: 'Re-billed by agent',
      body:
        `${actor.fullName} billed ${c.name} (${c.customerCode}) at ₹${fromPaise(toPaise(input.monthlyRate))}/month from ${from}` +
        `${cancelled ? ` (${cancelled} old bill(s) of ₹${cancelledTotal} cancelled)` : ''}: ${input.reason}`,
      data: { customerId },
    });
  }

  /** Bill made by hand for a MANUAL-mode subscription (agents: their own customers; the office is told). */
  async createManual(customerId: string, input: ManualInvoiceRequest, actor: AuthUser) {
    await this.access.assertCanAccess(actor, customerId);
    const invoice = await this.db.transaction().execute(async (trx) => {
      await this.ledger.lockCustomer(trx, customerId);
      const sub = await trx
        .selectFrom('customerSubscriptions')
        .selectAll()
        .where('customerId', '=', customerId)
        .where('status', '!=', 'ENDED')
        .forUpdate()
        .executeTakeFirst();
      if (!sub) throw unprocessable('NO_SUBSCRIPTION', 'Customer has no live subscription');
      if (sub.billingMode !== 'MANUAL') {
        throw unprocessable('SUBSCRIPTION_IS_AUTO', 'This customer is billed automatically; switch the subscription to MANUAL to raise invoices by hand');
      }
      const { rates } = await this.subscriptions.planInputs(trx, sub.id);
      const rate = rateOn(rates, input.periodStart);
      if (rate === null) throw unprocessable('NO_RATE_FOR_PERIOD', 'No monthly rate is in force on the period start');
      const period = periodAt(input.periodStart, input.months, sub.billingTiming, sub.dueDays);
      const overlap = await trx
        .selectFrom('invoices')
        .select(['invoiceNumber', 'periodStart', 'periodEnd'])
        .where('subscriptionId', '=', sub.id)
        .where('kind', '=', 'SUBSCRIPTION')
        .where('status', '!=', 'CANCELLED')
        .where('periodStart', '<=', period.end)
        .where('periodEnd', '>=', period.start)
        .executeTakeFirst();
      if (overlap) {
        throw conflict('PERIOD_ALREADY_BILLED', `Overlaps ${overlap.invoiceNumber} (${overlap.periodStart} to ${overlap.periodEnd})`);
      }
      const id = await this.issueSubscriptionInvoice(
        trx,
        sub,
        period,
        rate,
        input.months,
        'ADMIN',
        null,
        actor.id,
        input.description,
      );
      // Keep "next bill" after the last bill, so a new rate starts with the next bill made.
      const after = addDays(period.end, 1);
      if (after > sub.nextPeriodStart) {
        await trx.updateTable('customerSubscriptions').set({ nextPeriodStart: firstPeriodStart(after, sub.billingAnchorDay) }).where('id', '=', sub.id).execute();
      }
      await this.audit.record(trx, { action: 'invoice.manual_created', entityType: 'invoice', entityId: id, after: { ...period, months: input.months } });
      return this.detail(trx, id);
    });
    if (actor.role === 'AGENT') {
      const c = await this.db.selectFrom('customers').select(['name', 'customerCode']).where('id', '=', customerId).executeTakeFirstOrThrow();
      await this.notifications.notifyOffice(this.db, {
        type: 'BILL_MADE_BY_AGENT',
        title: 'Bill made by agent',
        body: `${actor.fullName} made bill ${invoice.invoiceNumber} of ₹${invoice.total} for ${c.name} (${c.customerCode}), ${invoice.periodStart} to ${invoice.periodEnd}`,
        data: { customerId },
      });
    }
    return invoice;
  }

  /**
   * Cancels an issued invoice: a REVERSAL ledger entry offsets its charge and any money applied
   * to it is released and re-applied FIFO to the customer's other open invoices (or advance).
   */
  async cancel(invoiceId: string, reason: string, actor: AuthUser) {
    return this.db.transaction().execute(async (trx) => {
      const head = await trx.selectFrom('invoices').select('customerId').where('id', '=', invoiceId).executeTakeFirst();
      if (!head) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found');
      await this.ledger.lockCustomer(trx, head.customerId);
      const inv = await trx.selectFrom('invoices').selectAll().where('id', '=', invoiceId).forUpdate().executeTakeFirstOrThrow();
      if (inv.status === 'CANCELLED') throw conflict('INVOICE_ALREADY_CANCELLED', 'Invoice is already cancelled');
      // The bill and the plan belong together; the Internet tab changes or deletes both at once.
      if (inv.kind === 'INTERNET') throw conflict('INTERNET_BILL', "This is an internet plan's bill: edit or delete the plan on the customer's Internet tab");
      // Cancelling a bill waives it: same approval limit as credits (security review M-6).
      await assertWithinApprovalLimit(trx, this.settings, actor, inv.customerId, inv.total);

      await this.ledger.reverse(trx, { invoiceId }, businessDateOf(new Date()), `Invoice ${inv.invoiceNumber} cancelled: ${reason}`, actor.id);
      await this.ledger.releaseAllocations(trx, { invoiceId }, actor.id);
      await trx
        .updateTable('invoices')
        .set({ status: 'CANCELLED', amountPaid: '0.00', cancelledAt: sql<Date>`now()`, cancelledBy: actor.id, cancelReason: reason })
        .where('id', '=', invoiceId)
        .execute();
      await this.ledger.allocate(trx, inv.customerId, actor.id);
      if (inv.kind === 'SUBSCRIPTION' && inv.subscriptionId && inv.periodStart) await this.reopenManualPeriod(trx, inv.subscriptionId, inv.periodStart);
      await this.audit.record(trx, {
        action: 'invoice.cancelled',
        entityType: 'invoice',
        entityId: invoiceId,
        before: { status: inv.status, amountPaid: inv.amountPaid },
        after: { status: 'CANCELLED' },
        reason,
      });
      return this.detail(trx, invoiceId);
    });
  }

  /** Billed by hand: once its latest bill is cancelled, that month is the next one to bill again. */
  private async reopenManualPeriod(trx: Database, subscriptionId: string, periodStart: string): Promise<void> {
    await trx
      .updateTable('customerSubscriptions as s')
      .set({ nextPeriodStart: periodStart })
      .where('s.id', '=', subscriptionId)
      .where('s.billingMode', '=', 'MANUAL')
      .where('s.nextPeriodStart', '>', periodStart)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('invoices as i')
              .select('i.id')
              .whereRef('i.subscriptionId', '=', 's.id')
              .where('i.kind', '=', 'SUBSCRIPTION')
              .where('i.status', '!=', 'CANCELLED')
              .where('i.periodEnd', '>=', periodStart),
          ),
        ),
      )
      .execute();
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  async list(q: ListInvoicesQuery) {
    const today = businessDateOf(new Date());
    let query = this.db.selectFrom('invoices as i').innerJoin('customers as c', 'c.id', 'i.customerId');
    if (q.customerId) query = query.where('i.customerId', '=', q.customerId);
    if (q.service) query = query.where('i.service', '=', q.service);
    if (q.from) query = query.where('i.billingDate', '>=', q.from);
    if (q.to) query = query.where('i.billingDate', '<=', q.to);
    switch (q.status) {
      case undefined:
        break;
      case 'OPEN':
        query = query.where('i.status', 'in', ['UNPAID', 'PARTIALLY_PAID']);
        break;
      case 'OVERDUE':
        query = query.where('i.status', 'in', ['UNPAID', 'PARTIALLY_PAID']).where('i.dueDate', '<', today);
        break;
      default:
        query = query.where('i.status', '=', q.status);
    }
    const [items, totals] = await Promise.all([
      query
        .selectAll('i')
        .select(['c.customerCode', 'c.name as customerName'])
        .orderBy('i.billingDate', 'desc')
        .orderBy('i.createdAt', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return new Page(
      items.map((i) => this.withDerivedStatus(i, today)),
      { page: q.page, pageSize: q.pageSize, total: Number(totals.n) },
    );
  }

  async listForCustomer(customerId: string, user: AuthUser, q: ListInvoicesQuery) {
    await this.access.assertCanAccess(user, customerId);
    return this.list({ ...q, customerId });
  }

  async get(id: string, user: AuthUser) {
    const head = await this.db.selectFrom('invoices').select('customerId').where('id', '=', id).executeTakeFirst();
    if (!head) throw notFound('INVOICE_NOT_FOUND', 'Invoice not found');
    await this.access.assertCanAccess(user, head.customerId).catch(() => {
      throw notFound('INVOICE_NOT_FOUND', 'Invoice not found');
    });
    return this.detail(this.db, id);
  }

  async detail(db: Database, id: string) {
    const inv = await db
      .selectFrom('invoices as i')
      .innerJoin('customers as c', 'c.id', 'i.customerId')
      .selectAll('i')
      .select(['c.customerCode', 'c.name as customerName'])
      .where('i.id', '=', id)
      .executeTakeFirstOrThrow();
    const [items, allocations] = await Promise.all([
      db.selectFrom('invoiceItems').selectAll().where('invoiceId', '=', id).execute(),
      this.ledger.allocationsOf(db, { invoiceId: id }),
    ]);
    return { ...this.withDerivedStatus(inv, businessDateOf(new Date())), items, allocations };
  }

  async runs(page: number, pageSize: number) {
    const [items, total] = await Promise.all([
      this.db.selectFrom('billingRuns').selectAll().orderBy('startedAt', 'desc').limit(pageSize).offset((page - 1) * pageSize).execute(),
      this.db.selectFrom('billingRuns').select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return new Page(items, { page, pageSize, total: Number(total.n) });
  }

  /** `OVERDUE` is derived at read time: open, with a balance, past its due date. */
  private withDerivedStatus<T extends { status: string; dueDate: string; total: string; amountPaid: string }>(inv: T, today: string) {
    const open = inv.status === 'UNPAID' || inv.status === 'PARTIALLY_PAID';
    const balance = inv.status === 'CANCELLED' ? '0.00' : fromPaise(splitBalance(toPaise(inv.total) - toPaise(inv.amountPaid)).outstanding);
    return { ...inv, balance, overdue: open && inv.dueDate < today, displayStatus: open && inv.dueDate < today ? 'OVERDUE' : inv.status };
  }
}
