-- Fresh start: deletes ALL business data, keeps the owner login(s) and business settings.
--
-- Deleted: customers, connections, subscriptions, rates, internet plans
--          (price list too), bills, payments, receipts, refunds,
--          credit notes, ledger, cash handovers, visits, follow-ups, areas, societies,
--          assignments, agents and office admins (every user except SUPER_ADMIN), devices,
--          sessions (everyone is signed out), sync entries, imports, audit log, alerts,
--          notifications, number sequences (bill/receipt numbers restart from 1).
-- Kept:    SUPER_ADMIN users, business_settings, schema_migrations.
--
-- Cannot be undone. Take a backup first (RUNBOOK §4.2):
--   $C exec backup sh /scripts/backup.sh
-- Run:
--   $C exec -T db psql -U cablenet -d cablenet -v ON_ERROR_STOP=1 < docker/scripts/reset-business-data.sql

\set ON_ERROR_STOP 1
BEGIN;

DO $$
DECLARE
  keep  text[] := ARRAY['users', 'business_settings', 'schema_migrations'];
  owners int;
  list  text;
BEGIN
  SELECT count(*) INTO owners FROM users WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE';
  IF owners = 0 THEN
    RAISE EXCEPTION 'No active SUPER_ADMIN user: refusing to reset (nobody could sign in afterwards)';
  END IF;

  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ' ORDER BY tablename)
    INTO list
    FROM pg_tables
   WHERE schemaname = 'public' AND tablename <> ALL (keep);

  -- TRUNCATE does not fire the row-level append-only / no-delete triggers.
  -- No CASCADE: if anything unexpected references these tables, this fails instead of spreading.
  EXECUTE 'TRUNCATE ' || list || ' RESTART IDENTITY';
  RAISE NOTICE 'Emptied: %', list;

  -- Detach the kept rows from the users about to be deleted.
  UPDATE users SET created_by = NULL, updated_by = NULL WHERE role = 'SUPER_ADMIN';
  UPDATE business_settings SET updated_by = NULL
   WHERE updated_by IS NOT NULL
     AND updated_by NOT IN (SELECT id FROM users WHERE role = 'SUPER_ADMIN');

  DELETE FROM users WHERE role <> 'SUPER_ADMIN';
  UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE role = 'SUPER_ADMIN';
END $$;

SELECT role, full_name, mobile, status FROM users ORDER BY role, full_name;
SELECT count(*) AS settings_kept FROM business_settings;

COMMIT;
