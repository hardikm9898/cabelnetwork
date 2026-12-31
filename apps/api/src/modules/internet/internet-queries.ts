import { sql } from 'kysely';

/** Plans ending within this many days are shown as "ending soon". */
export const EXPIRY_NOTICE_DAYS = 7;

/**
 * Every plan sold (not deleted) with its status on `today`. `rank = 1` is the one to show for the
 * customer: the running plan, else the next one, else the last one that ended. `has_later` is true
 * when a later plan is already sold, so this one needs no renewal.
 */
export const internetRanked = (today: string) => sql`
  SELECT t.*,
         CASE WHEN t.start_date > ${today}::date THEN 'UPCOMING' WHEN t.end_date < ${today}::date THEN 'EXPIRED' ELSE 'ACTIVE' END AS status,
         EXISTS (SELECT 1 FROM internet_subscriptions l
                 WHERE l.customer_id = t.customer_id AND l.cancelled_at IS NULL AND l.start_date > t.start_date) AS has_later,
         row_number() OVER (PARTITION BY t.customer_id ORDER BY
           (${today}::date BETWEEN t.start_date AND t.end_date) DESC,
           (t.start_date > ${today}::date) DESC,
           CASE WHEN t.start_date > ${today}::date THEN t.start_date END,
           t.end_date DESC) AS rank
  FROM internet_subscriptions t
  WHERE t.cancelled_at IS NULL`;

/** Condition on a row of `internetRanked` (alias `t`): running, ends soon and nothing follows it. */
export const isExpiring = (today: string) =>
  sql`(t.status = 'ACTIVE' AND t.end_date <= ${today}::date + ${EXPIRY_NOTICE_DAYS}::int AND NOT t.auto_renew AND NOT t.has_later)`;

/** "6 months", "1 year" for a row with alias `t`. */
export const durationSql = sql`CASE WHEN t.duration_months = 12 THEN '1 year' WHEN t.duration_months = 24 THEN '2 years'
  WHEN t.duration_months = 1 THEN '1 month' ELSE t.duration_months || ' months' END`;
