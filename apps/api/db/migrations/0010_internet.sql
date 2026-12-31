-- Internet plans, step 2 (owner's request, 2026-12-30). See docs/FINANCIAL_LOGIC.md §11.
--
-- internet_plans:         the price list (speed + length + price), set by the office.
-- internet_subscriptions: one row per plan sold to a customer: a fixed term with one bill.
-- invoices.service:       every bill is for CABLE or INTERNET, so dues and collections can be split.
-- payments.service:       what the customer paid for, if they said so (NULL: oldest bill first).

CREATE TABLE internet_plans (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  name            text NOT NULL CHECK (btrim(name) <> ''),
  speed_mbps      integer NOT NULL CHECK (speed_mbps BETWEEN 1 AND 100000),
  duration_months smallint NOT NULL CHECK (duration_months BETWEEN 1 AND 24),
  price           numeric(12, 2) NOT NULL CHECK (price >= 0),   -- for the whole length, not per month
  description     text,
  active          boolean NOT NULL DEFAULT true,                -- false: not offered for new sales
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES users (id),
  updated_by      uuid REFERENCES users (id),
  deleted_at      timestamptz,
  deleted_by      uuid REFERENCES users (id)
);
CREATE UNIQUE INDEX internet_plans_uq ON internet_plans (lower(name), speed_mbps, duration_months) WHERE deleted_at IS NULL;
CREATE TRIGGER internet_plans_updated_at BEFORE UPDATE ON internet_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE internet_subscriptions (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  customer_id     uuid NOT NULL REFERENCES customers (id),
  plan_id         uuid NOT NULL REFERENCES internet_plans (id),
  -- Copied from the plan when sold: changing the price list later never changes a sale.
  plan_name       text NOT NULL,
  speed_mbps      integer NOT NULL,
  duration_months smallint NOT NULL,
  list_price      numeric(12, 2) NOT NULL,
  price           numeric(12, 2) NOT NULL CHECK (price >= 0),   -- what this customer pays
  start_date      date NOT NULL,
  end_date        date NOT NULL,                                -- last day of service
  auto_renew      boolean NOT NULL DEFAULT false,
  invoice_id      uuid NOT NULL UNIQUE REFERENCES invoices (id), -- current bill (replaced when the sale is corrected)
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES users (id),
  updated_by      uuid REFERENCES users (id),
  cancelled_at    timestamptz,                                  -- deleted: bill cancelled, no effect
  cancelled_by    uuid REFERENCES users (id),
  cancel_reason   text,
  CHECK (end_date >= start_date),
  CONSTRAINT internet_subscriptions_no_overlap
    EXCLUDE USING gist (customer_id WITH =, daterange(start_date, end_date, '[]') WITH &&) WHERE (cancelled_at IS NULL)
);
CREATE INDEX internet_subscriptions_customer_idx ON internet_subscriptions (customer_id, start_date DESC);
CREATE INDEX internet_subscriptions_end_idx ON internet_subscriptions (end_date) WHERE cancelled_at IS NULL;
CREATE INDEX internet_subscriptions_plan_idx ON internet_subscriptions (plan_id);
CREATE TRIGGER internet_subscriptions_updated_at BEFORE UPDATE ON internet_subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER internet_subscriptions_no_delete BEFORE DELETE ON internet_subscriptions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Everything billed so far was cable.
ALTER TABLE invoices ADD COLUMN service text NOT NULL DEFAULT 'CABLE' CHECK (service IN ('CABLE', 'INTERNET'));
ALTER TABLE invoices ADD CONSTRAINT invoices_service_matches_kind CHECK (
  (kind <> 'INTERNET' OR (service = 'INTERNET' AND period_start IS NOT NULL AND period_end IS NOT NULL))
  AND (kind NOT IN ('SUBSCRIPTION', 'OPENING_BALANCE') OR service = 'CABLE'));
ALTER TABLE payments ADD COLUMN service text CHECK (service IN ('CABLE', 'INTERNET'));

-- Each confirmed payment split by the bills it settled. `unapplied` is advance not used by any
-- bill yet (or refunded); it moves to cable or internet when a later bill uses it.
CREATE VIEW payment_service_split AS
SELECT p.id AS payment_id, p.customer_id, p.payment_date, p.collected_by, p.amount,
       a.cable, a.internet, p.amount - a.cable - a.internet AS unapplied
FROM payments p
CROSS JOIN LATERAL (
  SELECT coalesce(sum(x.amount) FILTER (WHERE i.service = 'CABLE'), 0)::numeric(12, 2)    AS cable,
         coalesce(sum(x.amount) FILTER (WHERE i.service = 'INTERNET'), 0)::numeric(12, 2) AS internet
  FROM allocations x JOIN invoices i ON i.id = x.invoice_id
  WHERE x.payment_id = p.id
) a
WHERE p.status = 'CONFIRMED';
