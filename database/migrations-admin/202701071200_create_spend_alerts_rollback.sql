-- Rollback: 202701071200_create_spend_alerts (Alerts PR 1)
--
-- Manual only, as postgres, in one transaction. Turn SPEND_ALERT_RECORDING_ENABLED
-- off and restart first (with it on, recording only logs that the tables are missing).
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202701071200_create_spend_alerts_rollback.sql
--
-- LOSES EVERY RECORDED ALERT and the date recording started. So it refuses while any
-- of the four tables holds a row, unless the loss is confirmed in the same transaction:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -c "SET LOCAL spend_alerts.delete_recorded_alerts = 'yes'" \
--     -f 202701071200_create_spend_alerts_rollback.sql
--
-- Nothing else is lost: findings and every other table stay as they are. Drops only
-- the four tables carrying the migration's marker (their policies, indexes and
-- triggers go with them), never with CASCADE, and the ledger row. Refuses with
-- nothing changed if one is missing or unmarked.
--
-- Order: BEFORE the rollback of 202701061300 (its function), 202612011200 (its
-- findings) or 202611141200 (its trigger function): each refuses or fails while
-- these tables exist.

-- Locks: dropping the foreign keys also takes ACCESS EXCLUSIVE on organizations,
-- users and cost_anomaly_days until commit, so reads of them wait too (about 15 ms
-- on an idle laptop). A timeout changes nothing.

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701071200_create_spend_alerts]';
  t TEXT;
  held BOOLEAN;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- nothing to roll back, or a partial state: investigate.', t;
    END IF;
    IF NOT starts_with(COALESCE(obj_description(('public.' || t)::regclass, 'pg_class'), ''), marker) THEN
      RAISE EXCEPTION '% was not created by the paired migration (no marker) -- refusing to drop it.', t;
    END IF;
  END LOOP;
  -- Locked before the rows are looked for, so none can arrive in between.
  LOCK TABLE public.spend_alert_recording, public.spend_alerts, public.spend_alert_days, public.spend_alert_events IN ACCESS EXCLUSIVE MODE;
  IF COALESCE(current_setting('spend_alerts.delete_recorded_alerts', true), '') <> 'yes' THEN
    FOREACH t IN ARRAY ARRAY['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'] LOOP
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', t) INTO held;
      IF held THEN
        RAISE EXCEPTION '% holds rows, and this rollback deletes them -- refusing. See the header for how to confirm.', t;
      END IF;
    END LOOP;
  END IF;
END $$;

-- Children first.
DROP TABLE public.spend_alert_events;
DROP TABLE public.spend_alert_days;
DROP TABLE public.spend_alerts;
DROP TABLE public.spend_alert_recording;

DELETE FROM schema_migrations
 WHERE migration_name = '202701071200_create_spend_alerts.sql';
