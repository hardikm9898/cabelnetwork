import { Inject, Injectable } from '@nestjs/common';
import { addMonths, fromPaise, isBusinessDate, toPaise } from '@cablenet/domain';
import { DATABASE, Database } from '../../db/database';
import { unprocessable } from '../../common/errors';
import type { AuthUser } from '../../common/request-context';
import { AuditService } from '../core/audit.service';
import { BillingService } from './billing.service';

export interface ManualBillingPlan {
  month: string;
  /** Customers billed automatically now. */
  toManual: number;
  bills: { id: string; invoiceNumber: string | null; customerCode: string; name: string; total: string; paid: string }[];
  total: string;
  /** Already paid on these bills: it goes to the customer's other open bills or becomes advance. */
  paid: string;
}

/**
 * Owner's request 2027-01-01: no cable bill is made by itself any more. Every customer is billed
 * by hand (the owner then switches single customers back to automatic) and the cable bills
 * already made for one month are cancelled. Internet plans are not touched.
 */
@Injectable()
export class ManualBillingService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
  ) {}

  /** `month`: its first day. Bills whose period starts in that month. */
  async plan(month: string): Promise<ManualBillingPlan> {
    if (!isBusinessDate(month) || !month.endsWith('-01')) throw unprocessable('INVALID_MONTH', 'Give the month as YYYY-MM, e.g. 2027-01');
    const auto = await this.db
      .selectFrom('customerSubscriptions')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('billingMode', '=', 'AUTO')
      .executeTakeFirstOrThrow();
    const rows = await this.db
      .selectFrom('invoices as i')
      .innerJoin('customers as c', 'c.id', 'i.customerId')
      .select(['i.id', 'i.invoiceNumber', 'c.customerCode', 'c.name', 'i.total', 'i.amountPaid as paid'])
      .where('i.kind', '=', 'SUBSCRIPTION')
      .where('i.status', '!=', 'CANCELLED')
      .where('i.periodStart', '>=', month)
      .where('i.periodStart', '<', addMonths(month, 1))
      .orderBy('c.customerCode')
      .execute();
    const sum = (k: 'total' | 'paid') => fromPaise(rows.reduce((a, r) => a + toPaise(r[k]), 0n));
    return { month, toManual: Number(auto.n), bills: rows, total: sum('total'), paid: sum('paid') };
  }

  async apply(month: string, actor: AuthUser) {
    await this.plan(month); // validates the month before anything changes
    const reason = `Bills are made by hand; ${month.slice(0, 7)} bills removed (owner's decision)`;
    // Manual first: otherwise the running scheduler could make the bills again.
    const switched = await this.db.transaction().execute(async (trx) => {
      const subs = await trx
        .updateTable('customerSubscriptions')
        .set({ billingMode: 'MANUAL', updatedBy: actor.id })
        .where('billingMode', '=', 'AUTO')
        .returning('id')
        .execute();
      for (const s of subs) {
        await this.audit.record(trx, {
          action: 'subscription.terms_changed',
          entityType: 'subscription',
          entityId: s.id,
          before: { billingMode: 'AUTO' },
          after: { billingMode: 'MANUAL' },
          reason,
        });
      }
      return subs.length;
    });
    // Read again: the scheduler may have made a bill just before the switch.
    const { bills } = await this.plan(month);
    const errors: { invoiceNumber: string | null; message: string }[] = [];
    for (const b of bills) {
      try {
        await this.billing.cancel(b.id, reason, actor);
      } catch (err) {
        errors.push({ invoiceNumber: b.invoiceNumber, message: (err as Error).message });
      }
    }
    return { switched, cancelled: bills.length - errors.length, errors };
  }
}
