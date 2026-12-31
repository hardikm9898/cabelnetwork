-- Internet plans, step 1: a bill can be for internet. A new enum value cannot be used in the
-- transaction that adds it, so the tables that use it come in 0010.
ALTER TYPE invoice_kind ADD VALUE IF NOT EXISTS 'INTERNET';
