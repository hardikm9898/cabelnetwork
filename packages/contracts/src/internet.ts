import { z } from 'zod';
import { businessDate, optionalTrimmed, paginationQuery, reason, trimmed, uuid } from './common';
import { nonNegativeMoney } from './finance';

const speedMbps = z.number().int().min(1).max(100_000);
const durationMonths = z.number().int().min(1).max(24);

// ---------------------------------------------------------------------------
// Price list
// ---------------------------------------------------------------------------

/** One speed, offered for one or more lengths, each with its own price (for the whole length). */
export const createInternetPlansRequest = z
  .object({
    name: trimmed(80),
    speedMbps,
    description: optionalTrimmed(300),
    prices: z.array(z.object({ durationMonths, price: nonNegativeMoney })).min(1, 'Enter at least one price').max(24),
  })
  .refine((v) => new Set(v.prices.map((p) => p.durationMonths)).size === v.prices.length, { message: 'The same length is entered twice', path: ['prices'] });
export type CreateInternetPlansRequest = z.infer<typeof createInternetPlansRequest>;

export const updateInternetPlanRequest = z
  .object({ name: trimmed(80), speedMbps, durationMonths, price: nonNegativeMoney, description: optionalTrimmed(300), active: z.boolean() })
  .partial();
export type UpdateInternetPlanRequest = z.infer<typeof updateInternetPlanRequest>;

// ---------------------------------------------------------------------------
// Plans sold to customers
// ---------------------------------------------------------------------------

export const sellInternetRequest = z.object({
  planId: uuid,
  /** What this customer pays for the whole length. Default: the plan's price. */
  price: nonNegativeMoney.optional(),
  startDate: businessDate,
  /** When it ends, start the same plan again at the same price and make its bill. */
  autoRenew: z.boolean().default(true),
  notes: optionalTrimmed(500),
});
export type SellInternetRequest = z.infer<typeof sellInternetRequest>;

export const updateInternetRequest = z
  .object({ planId: uuid, price: nonNegativeMoney, startDate: businessDate, autoRenew: z.boolean(), notes: optionalTrimmed(500) })
  .partial()
  .extend({ reason });
export type UpdateInternetRequest = z.infer<typeof updateInternetRequest>;

export const stopInternetRequest = z.object({ endDate: businessDate, reason });
export type StopInternetRequest = z.infer<typeof stopInternetRequest>;

export const INTERNET_STATUSES = ['ACTIVE', 'UPCOMING', 'EXPIRED', 'CANCELLED'] as const;
export type InternetStatus = (typeof INTERNET_STATUSES)[number];

export const listInternetQuery = paginationQuery.extend({
  /** EXPIRING: running, ends within 7 days and will not renew by itself. */
  status: z.enum(['ACTIVE', 'EXPIRING', 'EXPIRED', 'UPCOMING']).optional(),
  planId: uuid.optional(),
  agentId: uuid.optional(),
  q: z.string().trim().max(100).optional(),
});
export type ListInternetQuery = z.infer<typeof listInternetQuery>;
