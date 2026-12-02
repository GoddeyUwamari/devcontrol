-- Migration: spend anomalies per AWS service (Anomalies PR-1)
--
-- Daily spend anomalies detected from Cost Explorer's daily UnblendedCost per
-- SERVICE (the series DevControl already reads), one row per
-- (organization, AWS account, service, finished day), with the evidence a
-- finding is shown with, a status history, a record of every detection and
-- credit-evidence run, and per-service credit evidence from one monthly
-- RECORD_TYPE read. Private notes: anomalies/stage-a.md, anomalies/pr1-build.md
-- (founder rulings of 2026-12-01).
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): every new object is
-- created by postgres. Each of the four tables is a tenant table with row
-- level security enabled AND forced and one tenant policy keyed on
-- organization_id = app.current_organization_id. devcontrol gets exactly what
-- the application uses, and never DELETE: a withdrawn finding is marked, not
-- removed, and history is append-only.
--   cost_anomaly_runs              SELECT, INSERT
--   cost_anomaly_days              SELECT, INSERT, UPDATE
--   cost_anomaly_status_history    SELECT, INSERT
--   cost_anomaly_credit_evidence   SELECT, INSERT, UPDATE
-- The demo workspace may hold none of these rows (demo_workspace_refuse_row,
-- 202611141200).
--
-- Nothing reads or writes these tables until COST_ANOMALY_DETECTION_ENABLED
-- is "true" (backend/src/config/cost-anomalies.ts); the release that ships
-- this file runs unchanged without it.
--
-- Additive: four new tables, their indexes, policies, grants and triggers. No
-- existing table, column or row changes. Locks: SHARE ROW EXCLUSIVE on
-- organizations and users while the foreign keys are added (catalog only, no
-- scan of the referenced tables; milliseconds once granted).
--
-- Run with: one transaction (database/migrate.js), as postgres. Written for
-- PostgreSQL 14 and later (CI runs 14; production runs 16).

SET LOCAL lock_timeout = '3s';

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
  FOREACH t IN ARRAY ARRAY['organizations', 'users'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- refusing to proceed.', t;
    END IF;
    IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
         WHERE attrelid = ('public.' || t)::regclass AND attname = 'id' AND NOT attisdropped) IS DISTINCT FROM 'uuid' THEN
      RAISE EXCEPTION '%.id must be uuid -- refusing to proceed.', t;
    END IF;
  END LOOP;
  IF to_regprocedure('public.demo_workspace_refuse_row()') IS NULL THEN
    RAISE EXCEPTION 'demo_workspace_refuse_row() does not exist (202611141200_demo_workspace_foundation first) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_status_history', 'cost_anomaly_credit_evidence'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      RAISE EXCEPTION '% already exists -- this migration creates it and refuses to proceed. Investigate before re-running.', t;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Runs: one row per detection or credit-evidence attempt, written once when
-- it ends (ok or failed). "Checked" times, not-enough-history per service and
-- the once-a-day fallback decisions read these rows.
-- ---------------------------------------------------------------------------
CREATE TABLE public.cost_anomaly_runs (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id         VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  kind                   VARCHAR(16) NOT NULL CHECK (kind IN ('detection', 'credit_evidence')),
  run_trigger            VARCHAR(16) NOT NULL CHECK (run_trigger IN ('piggyback', 'daily')),
  utc_day                DATE NOT NULL,
  started_at             TIMESTAMPTZ NOT NULL,
  finished_at            TIMESTAMPTZ NOT NULL,
  outcome                VARCHAR(8) NOT NULL CHECK (outcome IN ('ok', 'failed')),
  error_code             VARCHAR(64) CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
  rule_version           VARCHAR(32) NOT NULL CHECK (char_length(rule_version) BETWEEN 1 AND 32),
  -- detection
  ce_fetched_at          TIMESTAMPTZ,
  finished_through       DATE,
  evaluated_from         DATE,
  services_seen          INTEGER CHECK (services_seen >= 0),
  services_evaluated     INTEGER CHECK (services_evaluated >= 0),
  account_history_days   INTEGER CHECK (account_history_days >= 0),
  services_too_new       JSONB CHECK (jsonb_typeof(services_too_new) = 'array'),
  flagged_days           INTEGER CHECK (flagged_days >= 0),
  inserted_days          INTEGER CHECK (inserted_days >= 0),
  withdrawn_days         INTEGER CHECK (withdrawn_days >= 0),
  requalified_days       INTEGER CHECK (requalified_days >= 0),
  -- credit evidence
  months_from            DATE,
  months_to              DATE,
  services_with_credits  INTEGER CHECK (services_with_credits >= 0),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cost_anomaly_runs_id_org_key UNIQUE (id, organization_id),
  CONSTRAINT cost_anomaly_runs_failed_code CHECK ((outcome = 'failed') = (error_code IS NOT NULL)),
  CONSTRAINT cost_anomaly_runs_times CHECK (finished_at >= started_at)
);
CREATE INDEX cost_anomaly_runs_org_latest_idx ON public.cost_anomaly_runs (organization_id, aws_account_id, kind, finished_at DESC);

-- ---------------------------------------------------------------------------
-- Findings: ONE row per (organization, AWS account, service, finished day),
-- the canonical identity. Detection writes figures and evidence; a status a
-- person set is never overwritten by a run (a day that no longer qualifies
-- becomes 'withdrawn' and remembers the status it had, restored if the day
-- qualifies again). Consecutive days are grouped only when read.
-- ---------------------------------------------------------------------------
CREATE TABLE public.cost_anomaly_days (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id           UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id            VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  service                   VARCHAR(256) NOT NULL CHECK (char_length(service) BETWEEN 1 AND 256),
  usage_day                 DATE NOT NULL,
  status                    VARCHAR(16) NOT NULL DEFAULT 'open'
                              CHECK (status IN ('open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn')),
  status_before_withdrawal  VARCHAR(16) CHECK (status_before_withdrawal IN ('open', 'acknowledged', 'resolved', 'not_anomaly')),
  status_changed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status_changed_by         UUID REFERENCES public.users(id) ON DELETE SET NULL,
  severity                  VARCHAR(8) NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  spend                     NUMERIC(20, 10) NOT NULL,
  baseline_median           NUMERIC(20, 10) NOT NULL,
  above_amount              NUMERIC(20, 10) NOT NULL,
  above_pct                 NUMERIC(24, 6),
  baseline_dates            DATE[] NOT NULL CHECK (cardinality(baseline_dates) = 14),
  rule_version              VARCHAR(32) NOT NULL CHECK (char_length(rule_version) BETWEEN 1 AND 32),
  thresholds                JSONB NOT NULL CHECK (jsonb_typeof(thresholds) = 'object'),
  checks                    JSONB NOT NULL CHECK (jsonb_typeof(checks) = 'object'),
  evidence                  JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 65536),
  first_detected_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_evaluated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revised_at                TIMESTAMPTZ,
  withdrawn_at              TIMESTAMPTZ,
  withdrawn_spend           NUMERIC(20, 10),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cost_anomaly_days_identity_key UNIQUE (organization_id, aws_account_id, service, usage_day),
  CONSTRAINT cost_anomaly_days_id_org_key UNIQUE (id, organization_id),
  CONSTRAINT cost_anomaly_days_withdrawn CHECK (
    (status = 'withdrawn') = (withdrawn_at IS NOT NULL)
    AND (status = 'withdrawn') = (withdrawn_spend IS NOT NULL)
    AND (status = 'withdrawn') = (status_before_withdrawal IS NOT NULL))
);
CREATE INDEX cost_anomaly_days_org_day_idx ON public.cost_anomaly_days (organization_id, usage_day DESC);

-- ---------------------------------------------------------------------------
-- Status history: every change, append-only. actor_type 'system' (detection,
-- withdrawal, re-qualification) or 'user' (actor_user_id; NULL once that user
-- is deleted). from_status NULL on first detection. Order = seq: assigned
-- when the entry is written, which for one day is after that day's row lock,
-- so it is the order the changes happened even when a transaction that began
-- earlier (a detection waiting on its lock) writes after a person's change.
-- created_at is the write time (clock_timestamp()), not the transaction start.
-- ---------------------------------------------------------------------------
CREATE TABLE public.cost_anomaly_status_history (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGINT GENERATED ALWAYS AS IDENTITY,
  organization_id  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  anomaly_day_id   UUID NOT NULL,
  actor_type       VARCHAR(8) NOT NULL CHECK (actor_type IN ('system', 'user')),
  actor_user_id    UUID REFERENCES public.users(id) ON DELETE SET NULL,
  from_status      VARCHAR(16) CHECK (from_status IN ('open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn')),
  to_status        VARCHAR(16) NOT NULL CHECK (to_status IN ('open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn')),
  reason           VARCHAR(32) NOT NULL CHECK (reason ~ '^[a-z_]{1,32}$'),
  note             VARCHAR(500),
  details          JSONB CHECK (jsonb_typeof(details) = 'object'),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT cost_anomaly_status_history_seq_key UNIQUE (seq),
  CONSTRAINT cost_anomaly_status_history_day_fk FOREIGN KEY (anomaly_day_id, organization_id)
    REFERENCES public.cost_anomaly_days (id, organization_id) ON DELETE CASCADE,
  CONSTRAINT cost_anomaly_status_history_actor CHECK (actor_type = 'user' OR actor_user_id IS NULL),
  CONSTRAINT cost_anomaly_status_history_changed CHECK (from_status IS DISTINCT FROM to_status)
);
CREATE INDEX cost_anomaly_status_history_day_idx ON public.cost_anomaly_status_history (organization_id, anomaly_day_id, seq);

-- ---------------------------------------------------------------------------
-- Credit evidence per (organization, AWS account, service): whether the latest
-- monthly RECORD_TYPE read (previous 4 full months + month to date) saw Credit
-- lines for the service, and the last month it did. read_run_id is that read;
-- a row from an older read than the account's latest successful one is
-- "unknown" to readers, never "no credits".
-- ---------------------------------------------------------------------------
CREATE TABLE public.cost_anomaly_credit_evidence (
  organization_id        UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id         VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  service                VARCHAR(256) NOT NULL CHECK (char_length(service) BETWEEN 1 AND 256),
  credit_lines_recorded  BOOLEAN NOT NULL,
  last_credit_month      DATE CHECK (last_credit_month IS NULL OR extract(day FROM last_credit_month) = 1),
  months_from            DATE NOT NULL,
  months_to              DATE NOT NULL,
  read_run_id            UUID NOT NULL,
  checked_at             TIMESTAMPTZ NOT NULL,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, aws_account_id, service),
  CONSTRAINT cost_anomaly_credit_evidence_run_fk FOREIGN KEY (read_run_id, organization_id)
    REFERENCES public.cost_anomaly_runs (id, organization_id) ON DELETE CASCADE,
  CONSTRAINT cost_anomaly_credit_evidence_month CHECK (credit_lines_recorded = (last_credit_month IS NOT NULL)),
  CONSTRAINT cost_anomaly_credit_evidence_window CHECK (months_to > months_from)
);

ALTER TABLE public.cost_anomaly_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_days FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_status_history FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_credit_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cost_anomaly_credit_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY cost_anomaly_runs_tenant ON public.cost_anomaly_runs FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
CREATE POLICY cost_anomaly_days_tenant ON public.cost_anomaly_days FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
CREATE POLICY cost_anomaly_status_history_tenant ON public.cost_anomaly_status_history FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
CREATE POLICY cost_anomaly_credit_evidence_tenant ON public.cost_anomaly_credit_evidence FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

REVOKE ALL ON TABLE public.cost_anomaly_runs FROM PUBLIC, devcontrol;
REVOKE ALL ON TABLE public.cost_anomaly_days FROM PUBLIC, devcontrol;
REVOKE ALL ON TABLE public.cost_anomaly_status_history FROM PUBLIC, devcontrol;
REVOKE ALL ON TABLE public.cost_anomaly_credit_evidence FROM PUBLIC, devcontrol;
-- The history's identity sequence: an INSERT draws from it without any privilege on it.
REVOKE ALL ON SEQUENCE public.cost_anomaly_status_history_seq_seq FROM PUBLIC, devcontrol;
GRANT SELECT, INSERT ON TABLE public.cost_anomaly_runs TO devcontrol;
GRANT SELECT, INSERT, UPDATE ON TABLE public.cost_anomaly_days TO devcontrol;
GRANT SELECT, INSERT ON TABLE public.cost_anomaly_status_history TO devcontrol;
GRANT SELECT, INSERT, UPDATE ON TABLE public.cost_anomaly_credit_evidence TO devcontrol;

-- Rows the demo organization may never hold (202611141200_demo_workspace_foundation).
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.cost_anomaly_runs
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.cost_anomaly_days
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.cost_anomaly_status_history
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.cost_anomaly_credit_evidence
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

-- ---------------------------------------------------------------------------
-- Markers (the rollback drops only what carries one).
-- ---------------------------------------------------------------------------
COMMENT ON TABLE public.cost_anomaly_runs IS
  '[202612011200_create_cost_anomalies] One row per spend-anomaly detection or credit-evidence run: when, on which finished days, with what result. Never an AWS message or credential.';
COMMENT ON TABLE public.cost_anomaly_days IS
  '[202612011200_create_cost_anomalies] One spend anomaly per (organization, AWS account, service, finished UTC day), with its evidence. Withdrawn, never deleted.';
COMMENT ON TABLE public.cost_anomaly_status_history IS
  '[202612011200_create_cost_anomalies] Every status change of a spend anomaly: actor (user or system), from, to, reason, time. Append-only.';
COMMENT ON TABLE public.cost_anomaly_credit_evidence IS
  '[202612011200_create_cost_anomalies] Whether Cost Explorer recorded Credit lines against a service in the latest monthly RECORD_TYPE read, and the last month it did.';

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
  expected TEXT;
  actual TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_status_history', 'cost_anomaly_credit_evidence'] LOOP
    IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = ('public.' || t)::regclass)) <> current_user THEN
      RAISE EXCEPTION '% is not owned by the role running this migration -- refusing to commit.', t;
    END IF;
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'row level security is not enabled and forced on % -- refusing to commit.', t;
    END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = ('public.' || t)::regclass) <> 1 THEN
      RAISE EXCEPTION '% must have exactly one policy -- refusing to commit.', t;
    END IF;
    expected := CASE t WHEN 'cost_anomaly_runs' THEN 'INSERT,SELECT'
                       WHEN 'cost_anomaly_status_history' THEN 'INSERT,SELECT'
                       ELSE 'INSERT,SELECT,UPDATE' END;
    SELECT COALESCE(string_agg(p, ',' ORDER BY p), '') INTO actual
      FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
     WHERE has_table_privilege('devcontrol', ('public.' || t)::regclass, p);
    IF actual <> expected THEN
      RAISE EXCEPTION 'devcontrol has % on % (expected %) -- refusing to commit.', actual, t, expected;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = ('public.' || t)::regclass AND a.grantee = 0) THEN
      RAISE EXCEPTION 'PUBLIC holds a privilege on % -- refusing to commit.', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = ('public.' || t)::regclass AND tgname = 'demo_workspace_refuse_row' AND NOT tgisinternal) THEN
      RAISE EXCEPTION 'demo_workspace_refuse_row trigger missing on % -- refusing to commit.', t;
    END IF;
  END LOOP;
  IF pg_get_serial_sequence('public.cost_anomaly_status_history', 'seq') IS DISTINCT FROM 'public.cost_anomaly_status_history_seq_seq' THEN
    RAISE EXCEPTION 'cost_anomaly_status_history.seq is not backed by its identity sequence -- refusing to commit.';
  END IF;
  IF has_sequence_privilege('devcontrol', 'public.cost_anomaly_status_history_seq_seq', 'USAGE')
     OR has_sequence_privilege('devcontrol', 'public.cost_anomaly_status_history_seq_seq', 'SELECT')
     OR has_sequence_privilege('devcontrol', 'public.cost_anomaly_status_history_seq_seq', 'UPDATE') THEN
    RAISE EXCEPTION 'devcontrol holds a privilege on the history sequence -- refusing to commit.';
  END IF;
END $$;
