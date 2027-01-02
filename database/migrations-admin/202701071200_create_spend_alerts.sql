-- Migration: spend alerts, recording only (Alerts PR 1)
--
-- An alert is DevControl's own record that the spend-anomaly detector found a
-- High day. Consecutive High days of one (workspace, AWS account, service) share
-- an alert while it is open; two alerts are never merged. It keeps its own copy of
-- the figures it shows, because the findings of an AWS account are hidden once
-- another account replaces it.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): every object is created
-- by postgres. Four tenant tables, row level security enabled AND forced:
--   spend_alert_recording  when recording started, per workspace and AWS account.
--                          The application can neither choose nor change the time.
--   spend_alerts           one alert and its status.
--   spend_alert_days       the days in an alert, High when recorded. A day is in one alert, ever.
--   spend_alert_events     an alert's history, append-only.
-- Each has one tenant policy, for every command. The three that hold an AWS account
-- also refuse a NEW row for one the workspace has no connection row for, of any
-- status: a disconnected account still counts (202701061300's function, al1r-3).
-- On INSERT only: an account's connection row can be overwritten or removed, and
-- people must still be able to acknowledge and resolve its alerts (alp-6, al1-2).
-- No row can be moved to another account: devcontrol may not update aws_account_id.
--
-- There is deliberately NO policy on the CHOSEN account (founder decision alp-3):
-- the application names one account, or explicitly all of them, in every read
-- (backend/src/repositories/spend-alerts.repository.ts, guarded by a static test).
--
-- spend_alert_days is tied to its alert by (alert, workspace, account, service)
-- and to its finding by (workspace, account, service, day), so a day can't join
-- an alert of another workspace, account or service.
--
-- devcontrol gets named columns only, and never DELETE.
--
-- Nothing reads or writes these tables until SPEND_ALERT_RECORDING_ENABLED is
-- "true" (backend/src/config/spend-alerts.ts). The release that ships this file
-- runs unchanged without it, and with that switch on it records nothing until the
-- file has been applied.
--
-- Additive: no existing table, column or row changes. Locks: SHARE ROW EXCLUSIVE
-- on cost_anomaly_days, organizations and users, taken first in one statement and
-- held until commit: writes to them wait, reads don't. No scan of them.
-- lock_timeout is 3 s per table and no statement runs longer than 5 s; on a
-- timeout nothing is applied.
--
-- Run with: one transaction (database/migrate.js), as postgres, AFTER
-- 202701061300. Written for PostgreSQL 14 and later (CI runs 14; production 16).

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  t TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol bypasses row level security -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['organizations', 'users', 'cost_anomaly_days'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- refusing to proceed.', t;
    END IF;
    IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
         WHERE attrelid = ('public.' || t)::regclass AND attname = 'id' AND NOT attisdropped) IS DISTINCT FROM 'uuid' THEN
      RAISE EXCEPTION '%.id must be uuid -- refusing to proceed.', t;
    END IF;
  END LOOP;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'public.cost_anomaly_days'::regclass AND conname = 'cost_anomaly_days_identity_key')
     IS DISTINCT FROM 'UNIQUE (organization_id, aws_account_id, service, usage_day)' THEN
    RAISE EXCEPTION 'cost_anomaly_days_identity_key is not the key 202612011200 made -- refusing to proceed.';
  END IF;
  IF to_regprocedure('public.demo_workspace_refuse_row()') IS NULL THEN
    RAISE EXCEPTION 'demo_workspace_refuse_row() does not exist (202611141200_demo_workspace_foundation first) -- refusing to proceed.';
  END IF;
  IF to_regprocedure('public.aws_account_is_of_workspace(varchar)') IS NULL THEN
    RAISE EXCEPTION 'aws_account_is_of_workspace() does not exist (202701061300_refuse_foreign_aws_accounts first) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      RAISE EXCEPTION '% already exists -- this migration creates it and refuses to proceed. Investigate before re-running.', t;
    END IF;
  END LOOP;
END $$;

LOCK TABLE public.cost_anomaly_days, public.organizations, public.users IN SHARE ROW EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- When recording started, per (workspace, AWS account). started_at is always the
-- database's own clock: devcontrol may not name the column. Findings first
-- detected before it never become alerts.
-- ---------------------------------------------------------------------------
CREATE TABLE public.spend_alert_recording (
  organization_id  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id   VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, aws_account_id)
);

-- ---------------------------------------------------------------------------
-- Alerts. 'resolved' is always a person's act; 'closed' is always DevControl's,
-- with its reason and the status it had, so that it can be reopened to it.
-- email_state: this release sends no email, so 'emails_off' is the only value.
-- ---------------------------------------------------------------------------
CREATE TABLE public.spend_alerts (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id       VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  service              VARCHAR(256) NOT NULL CHECK (char_length(service) BETWEEN 1 AND 256),
  status               VARCHAR(16) NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'acknowledged', 'resolved', 'closed')),
  status_before_close  VARCHAR(16) CHECK (status_before_close IN ('active', 'acknowledged')),
  resolved_at          TIMESTAMPTZ,
  closed_at            TIMESTAMPTZ,
  closed_reason        VARCHAR(32) CHECK (closed_reason IN ('finding_resolved', 'finding_not_anomaly', 'aws_revised')),
  email_state          VARCHAR(24) NOT NULL DEFAULT 'emails_off' CHECK (email_state IN ('emails_off')),
  recorded_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT spend_alerts_id_org_key UNIQUE (id, organization_id),
  CONSTRAINT spend_alerts_identity_key UNIQUE (id, organization_id, aws_account_id, service),
  CONSTRAINT spend_alerts_resolved CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
  CONSTRAINT spend_alerts_closed CHECK (
    (status = 'closed') = (closed_at IS NOT NULL)
    AND (status = 'closed') = (closed_reason IS NOT NULL)
    AND (status = 'closed') = (status_before_close IS NOT NULL))
);
CREATE INDEX spend_alerts_org_account_idx ON public.spend_alerts (organization_id, aws_account_id, recorded_at DESC);
CREATE INDEX spend_alerts_org_status_idx ON public.spend_alerts (organization_id, status);

-- ---------------------------------------------------------------------------
-- The days in each alert, High when recorded, with a copy of the finding's latest figures.
-- finding_status is the finding's own status when last compared.
-- ---------------------------------------------------------------------------
CREATE TABLE public.spend_alert_days (
  organization_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id     VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  service            VARCHAR(256) NOT NULL CHECK (char_length(service) BETWEEN 1 AND 256),
  usage_day          DATE NOT NULL,
  alert_id           UUID NOT NULL,
  finding_status     VARCHAR(16) NOT NULL
                       CHECK (finding_status IN ('open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn')),
  severity_recorded  VARCHAR(8) NOT NULL DEFAULT 'high' CHECK (severity_recorded = 'high'),
  severity_now       VARCHAR(8) NOT NULL CHECK (severity_now IN ('low', 'medium', 'high')),
  spend              NUMERIC(20, 10) NOT NULL,
  baseline_median    NUMERIC(20, 10) NOT NULL,
  above_amount       NUMERIC(20, 10) NOT NULL,
  first_detected_at  TIMESTAMPTZ NOT NULL,
  added_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT spend_alert_days_identity_key UNIQUE (organization_id, aws_account_id, service, usage_day),
  CONSTRAINT spend_alert_days_alert_fk FOREIGN KEY (alert_id, organization_id, aws_account_id, service)
    REFERENCES public.spend_alerts (id, organization_id, aws_account_id, service) ON DELETE CASCADE,
  CONSTRAINT spend_alert_days_finding_fk FOREIGN KEY (organization_id, aws_account_id, service, usage_day)
    REFERENCES public.cost_anomaly_days (organization_id, aws_account_id, service, usage_day) ON DELETE CASCADE
);
CREATE INDEX spend_alert_days_alert_idx ON public.spend_alert_days (alert_id, usage_day);

-- ---------------------------------------------------------------------------
-- History, append-only, ordered by seq (assigned at write time, under the
-- account's lock). Only a person acknowledges or resolves; only DevControl
-- closes or reopens. actor_user_id is NULL once that person is deleted.
-- ---------------------------------------------------------------------------
CREATE TABLE public.spend_alert_events (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGINT GENERATED ALWAYS AS IDENTITY,
  organization_id  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  alert_id         UUID NOT NULL,
  event            VARCHAR(24) NOT NULL CHECK (event IN (
                     'recorded', 'day_added', 'day_settled', 'day_counts_again', 'acknowledged', 'resolved', 'closed', 'reopened')),
  actor_type       VARCHAR(8) NOT NULL CHECK (actor_type IN ('system', 'user')),
  actor_user_id    UUID REFERENCES public.users(id) ON DELETE SET NULL,
  from_status      VARCHAR(16) CHECK (from_status IN ('active', 'acknowledged', 'resolved', 'closed')),
  to_status        VARCHAR(16) CHECK (to_status IN ('active', 'acknowledged', 'resolved', 'closed')),
  reason           VARCHAR(32) CHECK (reason ~ '^[a-z_]{1,32}$'),
  usage_day        DATE,
  note             VARCHAR(500),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT spend_alert_events_seq_key UNIQUE (seq),
  CONSTRAINT spend_alert_events_alert_fk FOREIGN KEY (alert_id, organization_id)
    REFERENCES public.spend_alerts (id, organization_id) ON DELETE CASCADE,
  CONSTRAINT spend_alert_events_actor CHECK (
    (actor_type = 'user') = (event IN ('acknowledged', 'resolved'))
    AND (actor_type = 'user' OR (actor_user_id IS NULL AND note IS NULL))),
  CONSTRAINT spend_alert_events_changed CHECK (from_status IS DISTINCT FROM to_status OR (from_status IS NULL AND to_status IS NULL))
);
CREATE INDEX spend_alert_events_alert_idx ON public.spend_alert_events (organization_id, alert_id, seq);

-- ---------------------------------------------------------------------------
-- Row level security, privileges, the demo workspace, markers.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  marker CONSTANT TEXT := '[202701071200_create_spend_alerts]';
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I FOR ALL
      USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
      WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)$p$, t || '_tenant', t);
    IF t <> 'spend_alert_events' THEN
      EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT WITH CHECK (public.aws_account_is_of_workspace(aws_account_id))', t || '_aws_account_owned', t);
      EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_owned', t, marker || ' A new row names an AWS account of its workspace. Later changes are not checked: the account of a row cannot change.');
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, devcontrol', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO devcontrol', t);
    EXECUTE format('CREATE TRIGGER demo_workspace_refuse_row BEFORE INSERT OR UPDATE OF organization_id ON public.%I
      FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row(''organization_id'')', t);
  END LOOP;
END $$;

-- Times the application may not choose (started_at, recorded_at, added_at, created_at) are in no list.
GRANT INSERT (organization_id, aws_account_id) ON TABLE public.spend_alert_recording TO devcontrol;
GRANT INSERT (organization_id, aws_account_id, service, email_state) ON TABLE public.spend_alerts TO devcontrol;
GRANT UPDATE (status, status_before_close, resolved_at, closed_at, closed_reason, email_state, updated_at)
  ON TABLE public.spend_alerts TO devcontrol;
GRANT INSERT (organization_id, aws_account_id, service, usage_day, alert_id, finding_status, severity_now, spend, baseline_median, above_amount, first_detected_at)
  ON TABLE public.spend_alert_days TO devcontrol;
GRANT UPDATE (finding_status, severity_now, spend, baseline_median, above_amount, updated_at)
  ON TABLE public.spend_alert_days TO devcontrol;
GRANT INSERT (organization_id, alert_id, event, actor_type, actor_user_id, from_status, to_status, reason, usage_day, note)
  ON TABLE public.spend_alert_events TO devcontrol;
-- An INSERT draws from the identity sequence without any privilege on it.
REVOKE ALL ON SEQUENCE public.spend_alert_events_seq_seq FROM PUBLIC, devcontrol;

COMMENT ON TABLE public.spend_alert_recording IS
  '[202701071200_create_spend_alerts] When alert recording started, per workspace and AWS account. Findings first detected before it never become alerts.';
COMMENT ON TABLE public.spend_alerts IS
  '[202701071200_create_spend_alerts] A DevControl alert: one or more consecutive spend-anomaly days, High when recorded, of one (workspace, AWS account, service).';
COMMENT ON TABLE public.spend_alert_days IS
  '[202701071200_create_spend_alerts] The days in an alert, High when recorded, with a copy of their latest figures. A day is in one alert, ever.';
COMMENT ON TABLE public.spend_alert_events IS
  '[202701071200_create_spend_alerts] An alert''s history: event, actor (user or system), from, to, reason, time. Append-only.';

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tenant CONSTANT TEXT := '(organization_id = (NULLIF(current_setting(''app.current_organization_id''::text, true), ''''::text))::uuid)';
  t TEXT;
  rel REGCLASS;
  expected TEXT;
  actual TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'] LOOP
    rel := ('public.' || t)::regclass;
    IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = rel)) <> current_user THEN
      RAISE EXCEPTION '% is not owned by the role running this migration -- refusing to commit.', t;
    END IF;
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'row level security is not enabled and forced on % -- refusing to commit.', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel AND polname = t || '_tenant' AND polpermissive AND polcmd = '*' AND polroles = '{0}'::oid[]
                    AND pg_get_expr(polqual, rel) = tenant AND pg_get_expr(polwithcheck, rel) = tenant) THEN
      RAISE EXCEPTION 'the tenant policy on % is not as written here -- refusing to commit.', t;
    END IF;
    IF t <> 'spend_alert_events' AND NOT EXISTS (
         SELECT 1 FROM pg_policy WHERE polrelid = rel AND polname = t || '_aws_account_owned' AND NOT polpermissive AND polcmd = 'a' AND polroles = '{0}'::oid[]
            AND polqual IS NULL AND pg_get_expr(polwithcheck, rel) = 'aws_account_is_of_workspace(aws_account_id)') THEN
      RAISE EXCEPTION 'the AWS account policy on % is not as written here -- refusing to commit.', t;
    END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = rel) <> (CASE t WHEN 'spend_alert_events' THEN 1 ELSE 2 END) THEN
      RAISE EXCEPTION '% has an unexpected number of policies -- refusing to commit.', t;
    END IF;

    -- Table-wide: SELECT only. Every other privilege is on named columns.
    SELECT COALESCE(string_agg(p, ',' ORDER BY p), '') INTO actual
      FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
     WHERE has_table_privilege('devcontrol', rel, p);
    IF actual <> 'SELECT' THEN
      RAISE EXCEPTION 'devcontrol has % on the whole of % (expected SELECT) -- refusing to commit.', actual, t;
    END IF;
    expected := CASE t
      WHEN 'spend_alert_recording' THEN 'aws_account_id:INSERT,organization_id:INSERT'
      WHEN 'spend_alerts' THEN 'aws_account_id:INSERT,closed_at:UPDATE,closed_reason:UPDATE,email_state:INSERT,email_state:UPDATE,organization_id:INSERT,resolved_at:UPDATE,service:INSERT,status:UPDATE,status_before_close:UPDATE,updated_at:UPDATE'
      WHEN 'spend_alert_days' THEN 'above_amount:INSERT,above_amount:UPDATE,alert_id:INSERT,aws_account_id:INSERT,baseline_median:INSERT,baseline_median:UPDATE,finding_status:INSERT,finding_status:UPDATE,first_detected_at:INSERT,organization_id:INSERT,service:INSERT,severity_now:INSERT,severity_now:UPDATE,spend:INSERT,spend:UPDATE,updated_at:UPDATE,usage_day:INSERT'
      ELSE 'actor_type:INSERT,actor_user_id:INSERT,alert_id:INSERT,event:INSERT,from_status:INSERT,note:INSERT,organization_id:INSERT,reason:INSERT,to_status:INSERT,usage_day:INSERT' END;
    SELECT COALESCE(string_agg(x, ',' ORDER BY x COLLATE "C"), '') INTO actual FROM (
      SELECT a.attname || ':' || p AS x FROM pg_attribute a, unnest(ARRAY['INSERT', 'UPDATE', 'REFERENCES']) p
       WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('devcontrol', rel, a.attnum, p)) c;
    IF actual <> expected THEN
      RAISE EXCEPTION 'devcontrol has % on columns of % (expected %) -- refusing to commit.', actual, t, expected;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = rel AND a.grantee = 0)
       OR EXISTS (SELECT 1 FROM pg_attribute c, aclexplode(c.attacl) a WHERE c.attrelid = rel AND a.grantee = 0) THEN
      RAISE EXCEPTION 'PUBLIC holds a privilege on % -- refusing to commit.', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = rel AND tgname = 'demo_workspace_refuse_row' AND NOT tgisinternal AND tgenabled = 'O') THEN
      RAISE EXCEPTION 'demo_workspace_refuse_row trigger missing on % -- refusing to commit.', t;
    END IF;
    IF NOT starts_with(COALESCE(obj_description(rel, 'pg_class'), ''), '[202701071200_create_spend_alerts]') THEN
      RAISE EXCEPTION '% carries no marker -- refusing to commit.', t;
    END IF;
  END LOOP;

  SELECT string_agg(conname || ' ' || pg_get_constraintdef(oid), E'\n' ORDER BY conname COLLATE "C") INTO actual
    FROM pg_constraint WHERE conname IN ('spend_alert_days_alert_fk', 'spend_alert_days_finding_fk', 'spend_alert_days_identity_key', 'spend_alert_events_alert_fk') AND convalidated;
  IF actual IS DISTINCT FROM concat_ws(E'\n',
       'spend_alert_days_alert_fk FOREIGN KEY (alert_id, organization_id, aws_account_id, service) REFERENCES spend_alerts(id, organization_id, aws_account_id, service) ON DELETE CASCADE',
       'spend_alert_days_finding_fk FOREIGN KEY (organization_id, aws_account_id, service, usage_day) REFERENCES cost_anomaly_days(organization_id, aws_account_id, service, usage_day) ON DELETE CASCADE',
       'spend_alert_days_identity_key UNIQUE (organization_id, aws_account_id, service, usage_day)',
       'spend_alert_events_alert_fk FOREIGN KEY (alert_id, organization_id) REFERENCES spend_alerts(id, organization_id) ON DELETE CASCADE') THEN
    RAISE EXCEPTION 'the keys between the alert tables are not as written here -- refusing to commit.';
  END IF;
  IF pg_get_serial_sequence('public.spend_alert_events', 'seq') IS DISTINCT FROM 'public.spend_alert_events_seq_seq'
     OR has_sequence_privilege('devcontrol', 'public.spend_alert_events_seq_seq', 'USAGE')
     OR has_sequence_privilege('devcontrol', 'public.spend_alert_events_seq_seq', 'SELECT')
     OR has_sequence_privilege('devcontrol', 'public.spend_alert_events_seq_seq', 'UPDATE') THEN
    RAISE EXCEPTION 'the event sequence is not as written here -- refusing to commit.';
  END IF;
END $$;
