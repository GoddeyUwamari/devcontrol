-- Migration: the AWS account on every AWS-derived row, enforced by the database (M8 V1-A)
--
-- A workspace will be able to connect more than one AWS account. Rows discovered in one
-- account must never be read, counted, changed or ended as another's. Instead of a filter
-- in every query, the database applies it, as it already does for the workspace:
--
--   app.current_aws_account_id     a second session setting beside
--                                  app.current_organization_id: the 12-digit account.
--   current_aws_account_scope()    the setting, when set; otherwise the workspace's only
--                                  active account; with two or more active accounts an ERROR
--                                  (SQLSTATE DC409), never a guess; NULL with none.
--   aws_account_scope_is_sole()    whether the workspace has at most one connection, of any
--                                  status, and the setting (if any) is that one: only then
--                                  are rows with no account shown. False with no workspace.
--
--   current_aws_account_ref()      the same account as a REFERENCE: 32 letters, no digit, made
--                                  from the account ID and a random key (aws_account_ref_key,
--                                  one row, readable by postgres only). Not the account ID, and
--                                  not reversible without the key. NULL for an account the
--                                  workspace has no connection to. See WHO CAN MAKE ONE.
--   + aws_account_ref VARCHAR(32)  on thirteen tables, nullable, DEFAULT current_aws_account_ref().
--                                  NULL means "not attributed", never "current".
--     resource_discovery_jobs      has aws_account_id already: DEFAULT current_aws_account_scope().
--   + <table>_aws_account_scope, <table>_aws_account_scope_insert: RESTRICTIVE policies on the
--     nineteen tables that hold the account. They only ever narrow what the workspace
--     policies allow. An INSERT must carry the account in scope.
--   + compliance_check_evaluations and framework_evaluation_reconciliations hold results of one
--     resource and no account: one RESTRICTIVE policy each, a row is its resource's, visible and
--     writable only while that resource is.
--   + risk_score_history (one snapshot per connection and day) had no row level security: it is
--     enabled and forced here, with a workspace policy beside the account's.
--   + nine unique indexes with the account in the key, BESIDE today's keys. Today's keys stay
--     until second connections open (V1-D); COALESCE(aws_account_ref, '') so that two rows with
--     no account still collide, as they do today.
--
-- WHY A REFERENCE. Releases from before this file read these thirteen tables whole (SELECT *,
-- RETURNING *) and return the rows to members and viewers, who may see only the last four digits
-- of an account ID. Whatever is stored here can be read by such a release: right after this
-- file is applied, and again if the code is rolled back. So the account ID is not stored here.
--
-- WHO CAN MAKE ONE. The application role can't read the key or call aws_account_ref(). From
-- current_aws_account_ref(), and so from the column default, it gets the reference of an account
-- only when the workspace it is tagged with has a connection row (of any status) for that account:
-- choosing any twelve digits gives NULL. It is NOT a barrier against someone who runs SQL as that
-- role. Two ways are left, both accepted, both needing SQL access as that role:
--   it writes connection rows, as connecting an account must, so it can add a connection for an
--   account no workspace holds yet and ask for its reference;
--   it chooses the workspace it is tagged with, so it can tag itself as another workspace and read
--   that workspace's reference, without adding a row.
-- What the reference protects is what the application returns to people.
--
-- With one connection nothing changes: no code sets the setting for it, the scope is that
-- account, and its rows and any unattributed rows are read, counted and changed as before. The
-- release running when this is applied keeps working: its INSERTs take the default, and its
-- ON CONFLICT targets are still there.
--
-- BACKFILL (V-7). Existing rows get the workspace's account only where the workspace has exactly
-- ONE aws_accounts row, active, whose role ARN names the same account, and NOTHING stored for the
-- workspace names another account or another connection. "Nothing": every row of EVERY table that
-- belongs to a workspace is read whole, found from the catalog and not from a list, so a table
-- added later is read too (aws_accounts itself is the comparison). An account is named by the
-- account field of an ARN, by a stored text that is exactly twelve digits, by Security Hub's
-- AWS::::Account:, or by twelve digits in a name or a sentence (logs-111122223333-us-east-1;
-- not a date and time, year first). A trace that is another account's for a good reason (a
-- Security Hub administrator's member, say) counts too: the row then stays unattributed, which
-- hides and loses nothing. Every other row stays unattributed. Run
-- scripts/sql/m8_v1a_account_readiness_check.sql on production first.
--
-- LOCKS. Every table this file reads or writes, at the start, in one ordered pass (aws_accounts,
-- then by name) that is one statement; no table is locked later:
--   ACCESS EXCLUSIVE  the 21 tables it changes: ALTER TABLE and the policies need it.
--                     aws_accounts, only read: no connection may change while the backfill decides.
--                     aws_account_ref_key, when this file runs again.
--   ACCESS SHARE      every other table that belongs to a workspace: the backfill only reads them.
--                     Pages and jobs go on reading and writing them; only a schema change waits.
-- A table created after that pass stops the backfill (nothing applied; run it again).
--
-- TIME. lock_timeout and statement_timeout are 5 s from the first statement to the last, never
-- raised. Every statement gets at most 5 s, a DO block being one: taking all the locks is one, and
-- so is the whole backfill. The transaction as a whole has no limit of its own. A timeout
-- applies nothing. Waiting for a lock: retry at most twice. In the backfill: the data is too
-- much for one transaction, and a retry won't help; see "How long" in
-- database/migrations-admin/README.md.
--
-- Safe to run again: every statement is IF NOT EXISTS, OR REPLACE or drop-and-create.
-- REFUSES (nothing applied) when not run as a superuser, when a table is missing, when an active
-- connection's account ID and role ARN disagree, or when one of the thirteen tables has an
-- aws_account_ref this file did not add. Checks itself before commit.
--
-- ADMINISTRATIVE MIGRATION (database/migrations-admin/README.md): applied by hand as postgres
-- before or after the code that uses it: that code runs without it too. aws_accounts is defined outside the canonical
-- migrations: where it is absent, as in CI's bootstrap, the scope is NULL and nothing is filled.
-- Written for PostgreSQL 14 and later.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';
DO $$
DECLARE
  -- The tables this file changes. A missing one fails here, before anything is changed.
  changed CONSTANT text[] := ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_check_evaluations', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_reconciliations', 'framework_evaluation_runs',
    'observability_collection_scopes', 'organization_security_hub_state', 'resource_discovery_jobs',
    'resource_health_evaluation_runs', 'resource_telemetry_observations', 'risk_score_history', 'security_hub_findings',
    'soc2_control_evaluations', 'soc2_evidence_observations'];
  t text;
  mode text;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  -- The key table is there only when this file runs again.
  FOR t, mode IN
    SELECT x.name, CASE WHEN x.name = ANY (changed) OR x.name IN ('aws_accounts', 'aws_account_ref_key') THEN 'ACCESS EXCLUSIVE' ELSE 'ACCESS SHARE' END
      FROM (SELECT unnest(changed) AS name
            UNION
            SELECT k.relname::text FROM pg_class k
             WHERE k.relnamespace = 'public'::regnamespace AND k.relkind IN ('r', 'p') AND NOT k.relispartition
               AND (k.relname IN ('aws_accounts', 'aws_account_ref_key', 'organizations', 'remediation_audit_log', 'scheduled_report_executions')
                    OR EXISTS (SELECT 1 FROM pg_attribute w WHERE w.attrelid = k.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped))) x
     ORDER BY x.name <> 'aws_accounts', x.name COLLATE "C"
  LOOP
    EXECUTE format('LOCK TABLE public.%I IN %s MODE', t, mode);
  END LOOP;
END $$;

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  t text;
  n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    SELECT count(*) INTO n FROM public.aws_accounts
     WHERE status = 'active' AND account_id ~ '^[0-9]{12}$'
       AND COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') <> account_id;
    IF n > 0 THEN
      RAISE EXCEPTION '% active connection(s) have a role ARN of another account than their account ID -- refusing to proceed.', n;
    END IF;
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_health_evaluation_runs', 'risk_score_history',
    'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'aws_account_ref' AND NOT a.attisdropped
                AND NOT starts_with(COALESCE(col_description(a.attrelid, a.attnum), ''), marker)) THEN
      RAISE EXCEPTION '%.aws_account_ref exists and was not added by this migration -- refusing to proceed.', t;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- The scope
-- ---------------------------------------------------------------------------
-- SECURITY DEFINER: the rule must not depend on what the calling role may read of aws_accounts.
-- Each reads only the tagged workspace's connections.
CREATE OR REPLACE FUNCTION public.current_aws_account_scope() RETURNS varchar
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chosen text := NULLIF(current_setting('app.current_aws_account_id', true), '');
  org    text := NULLIF(current_setting('app.current_organization_id', true), '');
  n      bigint;
  sole   text;
BEGIN
  IF chosen IS NOT NULL THEN
    IF chosen !~ '^[0-9]{12}$' THEN
      RAISE EXCEPTION 'app.current_aws_account_id is not a 12-digit AWS account' USING ERRCODE = '22023';
    END IF;
    RETURN chosen;
  END IF;
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' OR to_regclass('public.aws_accounts') IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT count(*), min(a.account_id) INTO n, sole FROM public.aws_accounts a WHERE a.org_id = org::uuid AND a.status = 'active';
  IF n > 1 THEN
    RAISE EXCEPTION 'AWS_ACCOUNT_SCOPE_REQUIRED: the workspace has % active AWS accounts and none was chosen', n
      USING ERRCODE = 'DC409', HINT = 'Set app.current_aws_account_id.';
  END IF;
  RETURN CASE WHEN sole ~ '^[0-9]{12}$' THEN sole END;
END $$;

CREATE OR REPLACE FUNCTION public.aws_account_scope_is_sole() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chosen text := NULLIF(current_setting('app.current_aws_account_id', true), '');
  org    text := NULLIF(current_setting('app.current_organization_id', true), '');
BEGIN
  -- No workspace, no answer.
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RETURN chosen IS NULL;
  END IF;
  RETURN (SELECT count(*) <= 1 AND COALESCE(bool_and(chosen IS NULL OR a.account_id = chosen), chosen IS NULL)
            FROM public.aws_accounts a WHERE a.org_id = org::uuid);
END $$;

-- The key of the references: random, made once, never shown. Without it a reference says nothing;
-- lose it and stored references match no account, so it is part of every backup of the database.
CREATE TABLE IF NOT EXISTS public.aws_account_ref_key (
  only_row BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
  key UUID NOT NULL DEFAULT gen_random_uuid()
);
REVOKE ALL ON TABLE public.aws_account_ref_key FROM PUBLIC, devcontrol;
INSERT INTO public.aws_account_ref_key DEFAULT VALUES ON CONFLICT (only_row) DO NOTHING;
COMMENT ON TABLE public.aws_account_ref_key IS
  '[202701031200_add_aws_account_scope] The secret key of aws_account_ref(). postgres only; never read by the application.';

-- Letters only (a-p for 0-f), so that no reference can hold twelve digits. The application role may
-- not call this one: it would answer for any account ID.
CREATE OR REPLACE FUNCTION public.aws_account_ref(account text) RETURNS varchar
LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE secret text;
BEGIN
  SELECT k.key::text INTO STRICT secret FROM public.aws_account_ref_key k;
  RETURN left(translate(encode(sha256(convert_to(secret || ':' || account, 'UTF8')), 'hex'), '0123456789abcdef', 'abcdefghijklmnop'), 32);
END $$;

-- Only for a connection of the tagged workspace, whatever its status: the setting is any twelve
-- digits, and this must not turn them into a reference (WHO CAN MAKE ONE, above). NULL otherwise:
-- the policies then show no row and accept none, since the setting is not the workspace's account.
CREATE OR REPLACE FUNCTION public.current_aws_account_ref() RETURNS varchar
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  account text := public.current_aws_account_scope();
  org     text := NULLIF(current_setting('app.current_organization_id', true), '');
BEGIN
  IF account IS NULL OR org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' OR to_regclass('public.aws_accounts') IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.aws_accounts a WHERE a.org_id = org::uuid AND a.account_id = account) THEN
    RETURN NULL;
  END IF;
  RETURN public.aws_account_ref(account);
END $$;

REVOKE ALL ON FUNCTION public.current_aws_account_scope(), public.current_aws_account_ref(), public.aws_account_scope_is_sole(),
  public.aws_account_ref(text) FROM PUBLIC, devcontrol;
GRANT EXECUTE ON FUNCTION public.current_aws_account_scope(), public.current_aws_account_ref(), public.aws_account_scope_is_sole() TO devcontrol;
COMMENT ON FUNCTION public.aws_account_ref(text) IS
  '[202701031200_add_aws_account_scope] The reference stored for an AWS account ID. postgres only.';
COMMENT ON FUNCTION public.current_aws_account_ref() IS
  '[202701031200_add_aws_account_scope] current_aws_account_scope() as a reference, never the account ID; NULL unless the workspace has a connection to that account.';
COMMENT ON FUNCTION public.current_aws_account_scope() IS
  '[202701031200_add_aws_account_scope] The AWS account this session works in: app.current_aws_account_id, else the workspace''s only active account, else an error (DC409); NULL with none.';
COMMENT ON FUNCTION public.aws_account_scope_is_sole() IS
  '[202701031200_add_aws_account_scope] Whether the workspace has at most one connection and the session works in it: rows with no account are shown only then.';

-- ---------------------------------------------------------------------------
-- Columns, defaults, policies
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  col text;
  scope text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF t <> 'resource_discovery_jobs' THEN
      EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS aws_account_ref VARCHAR(32) CONSTRAINT %I CHECK (aws_account_ref ~ ''^[a-p]{32}$'')',
        t, t || '_aws_account_ref_letters');
      EXECUTE format('COMMENT ON COLUMN public.%I.aws_account_ref IS %L', t,
        '[202701031200_add_aws_account_scope] A reference to the AWS account this row is about, never its ID; NULL: not attributed.');
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN aws_account_ref SET DEFAULT public.current_aws_account_ref()', t);
    ELSE
      ALTER TABLE public.resource_discovery_jobs ALTER COLUMN aws_account_id SET DEFAULT public.current_aws_account_scope();
    END IF;
  END LOOP;

  -- The one table here without row level security until now.
  DROP POLICY IF EXISTS risk_score_history_tenant ON public.risk_score_history;
  CREATE POLICY risk_score_history_tenant ON public.risk_score_history
    USING (organization_id::text = current_setting('app.current_organization_id', true));
  COMMENT ON POLICY risk_score_history_tenant ON public.risk_score_history IS '[202701031200_add_aws_account_scope] Only rows of the workspace in scope.';
  ALTER TABLE public.risk_score_history ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.risk_score_history FORCE ROW LEVEL SECURITY;

  -- Results of one resource: the subquery runs under the caller's own policies on aws_resources.
  FOREACH t IN ARRAY ARRAY['compliance_check_evaluations', 'framework_evaluation_reconciliations'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('CREATE POLICY %1$I ON public.%2$I AS RESTRICTIVE FOR ALL USING (
        EXISTS (SELECT 1 FROM public.aws_resources r WHERE r.id = %2$I.resource_id AND r.organization_id = %2$I.organization_id))', t || '_aws_account_scope', t);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_scope', t, '[202701031200_add_aws_account_scope] Only results of resources of the AWS account in scope.');
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_runs', 'observability_collection_scopes',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'resource_telemetry_observations', 'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    -- Six tables hold the account ID (never served); the thirteen new columns hold the reference.
    IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'aws_account_ref' AND NOT a.attisdropped) THEN
      col := 'aws_account_ref'; scope := 'public.current_aws_account_ref()';
    ELSE
      col := 'aws_account_id'; scope := 'public.current_aws_account_scope()';
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope_insert', t);
    -- Each function in a scalar subquery: evaluated once per statement, not once per row.
    EXECUTE format($p$CREATE POLICY %1$I ON public.%2$I AS RESTRICTIVE FOR ALL USING (
        %3$I = (SELECT %4$s)
        OR ((%3$I IS NULL OR (SELECT %4$s) IS NULL)
            AND (SELECT public.aws_account_scope_is_sole())))$p$, t || '_aws_account_scope', t, col, scope);
    EXECUTE format($p$CREATE POLICY %1$I ON public.%2$I AS RESTRICTIVE FOR INSERT WITH CHECK (
        %3$I = (SELECT %4$s)
        OR ((SELECT %4$s) IS NULL AND (SELECT public.aws_account_scope_is_sole())))$p$,
      t || '_aws_account_scope_insert', t, col, scope);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_scope', t, '[202701031200_add_aws_account_scope] Only rows of the AWS account in scope.');
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_scope_insert', t, '[202701031200_add_aws_account_scope] A new row carries the AWS account in scope.');
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Keys with the account, beside today's keys
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS aws_resources_account_arn_uidx
  ON public.aws_resources (organization_id, COALESCE(aws_account_ref, ''), resource_arn);
CREATE UNIQUE INDEX IF NOT EXISTS cost_recommendations_account_active_uidx
  ON public.cost_recommendations (organization_id, COALESCE(aws_account_ref, ''), resource_id, issue) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS cost_finding_detections_account_uidx
  ON public.cost_finding_detections (organization_id, COALESCE(aws_account_ref, ''), resource_id, issue);
CREATE UNIQUE INDEX IF NOT EXISTS account_security_findings_account_uidx
  ON public.account_security_findings (organization_id, COALESCE(aws_account_ref, ''), finding_key);
CREATE UNIQUE INDEX IF NOT EXISTS security_hub_findings_account_uidx
  ON public.security_hub_findings (organization_id, COALESCE(aws_account_ref, ''), finding_id);
CREATE UNIQUE INDEX IF NOT EXISTS organization_security_hub_state_account_uidx
  ON public.organization_security_hub_state (organization_id, COALESCE(aws_account_ref, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_evidence_observations_account_uidx
  ON public.soc2_evidence_observations (organization_id, COALESCE(aws_account_ref, ''), criterion_id, resource_type, COALESCE(resource_arn, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_control_evaluations_account_uidx
  ON public.soc2_control_evaluations (organization_id, COALESCE(aws_account_ref, ''), criterion_id);
CREATE UNIQUE INDEX IF NOT EXISTS risk_score_history_account_uidx
  ON public.risk_score_history (organization_id, COALESCE(aws_account_ref, ''), snapshot_date);
COMMENT ON INDEX public.aws_resources_account_arn_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.cost_recommendations_account_active_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.cost_finding_detections_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.account_security_findings_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.security_hub_findings_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.organization_security_hub_state_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.soc2_evidence_observations_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.soc2_control_evaluations_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.risk_score_history_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';

-- ---------------------------------------------------------------------------
-- Backfill (V-7)
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE v1a_sole_accounts (org_id uuid PRIMARY KEY, account_id varchar(12) NOT NULL, connection_id uuid NOT NULL, ref varchar(32) NOT NULL) ON COMMIT DROP;
DO $$
DECLARE
  named CONSTANT text := 'arn:[^:"[:space:]]*:[^:"[:space:]]*:[^:"[:space:]]*:([0-9]{12}):|"([0-9]{12})"|AWS::::Account:([0-9]{12})|(?<=[A-Za-z0-9](?:[-_./( =]|: ?))(?<!-[0-9a-f]{4}-)(?!20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]))([0-9]{12})(?![0-9A-Za-z])';
  t text;
  col text;
  n bigint;
  locked CONSTANT oid[] := ARRAY(SELECT l.relation FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation');
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; backfill skipped.';
    RETURN;
  END IF;
  INSERT INTO v1a_sole_accounts
  SELECT org_id, min(account_id), min(id::text)::uuid, public.aws_account_ref(min(account_id)) FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id
  HAVING count(*) = 1 AND bool_and(status = 'active') AND bool_and(account_id ~ '^[0-9]{12}$')
     AND bool_and(COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') = account_id);
  -- Every table that belongs to a workspace, each row whole. The Q-3 check reads the same tables
  -- with the same pattern (a test keeps them the same).
  FOR t, col IN
    SELECT c.relname::text, 't.' || quote_ident(w.attname)
      FROM pg_class c JOIN pg_attribute w ON w.attrelid = c.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> 'aws_accounts'
    UNION ALL SELECT x.r, x.w FROM (VALUES
      ('organizations', 't.id'),
      ('remediation_audit_log', '(SELECT w.organization_id FROM public.remediation_workflows w WHERE w.id = t.workflow_id)'),
      ('scheduled_report_executions', '(SELECT r.organization_id FROM public.scheduled_reports r WHERE r.id = t.scheduled_report_id)')) x(r, w)
     WHERE to_regclass('public.' || x.r) IS NOT NULL
     ORDER BY 1
  LOOP
    -- Reading it would lock it now, late.
    IF ('public.' || quote_ident(t))::regclass <> ALL (locked) THEN
      RAISE EXCEPTION '% was created after the locks were taken -- refusing to proceed; run this again.', t;
    END IF;
    -- Rows with no 12 digits in a row besides the workspace's own ID can't match: the CASE
    -- skips them before the pattern, which costs about 0.2 ms a row while every page waits.
    EXECUTE format($q$DELETE FROM v1a_sole_accounts s USING v1a_sole_accounts a JOIN public.%I t ON a.org_id = %s
        CROSS JOIN LATERAL regexp_matches(CASE WHEN replace(to_jsonb(t)::text, a.account_id, 'x') ~ '[0-9]{12}' THEN to_jsonb(t)::text END, %L, 'g') m
       WHERE s.org_id = a.org_id AND COALESCE(m[1], m[2], m[3], m[4]) <> a.account_id$q$, t, col, named);
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN RAISE NOTICE 'backfill: % names another account for % workspace(s): left unattributed', t, n; END IF;
  END LOOP;
  DELETE FROM v1a_sole_accounts s
   WHERE EXISTS (SELECT 1 FROM public.risk_score_history r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id)
      OR EXISTS (SELECT 1 FROM public.remediation_executions r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id);
  SELECT count(*) INTO n FROM v1a_sole_accounts;
  RAISE NOTICE 'backfill: % workspace(s) with one connection and no trace of another account', n;
  -- The backfill is not a change to the resource: updated_at stays.
  ALTER TABLE public.aws_resources DISABLE TRIGGER update_aws_resources_updated_at;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    -- Never a GitHub App table, whatever this list comes to hold: their rows are delivery evidence.
    CONTINUE WHEN t ~ '^(github|pipeline)_';
    IF t = 'resource_discovery_jobs' THEN
      UPDATE public.resource_discovery_jobs x SET aws_account_id = s.account_id FROM v1a_sole_accounts s WHERE x.organization_id = s.org_id AND x.aws_account_id IS NULL;
    ELSE
      EXECUTE format('UPDATE public.%I x SET aws_account_ref = s.ref FROM v1a_sole_accounts s WHERE x.organization_id = s.org_id AND x.aws_account_ref IS NULL', t);
    END IF;
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'backfill: %: % row(s) attributed', t, n;
  END LOOP;
  ALTER TABLE public.aws_resources ENABLE TRIGGER update_aws_resources_updated_at;
END $$;
-- Dropped here too, so the file can run twice in one transaction.
DROP TABLE v1a_sole_accounts;

-- ---------------------------------------------------------------------------
-- Self-check before commit
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  marker CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  t text;
  col text;
  type text;
  expected text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF t = 'resource_discovery_jobs' THEN
      col := 'aws_account_id'; type := 'character varying(12)'; expected := '%current_aws_account_scope()%';
    ELSE
      col := 'aws_account_ref'; type := 'character varying(32)'; expected := '%current_aws_account_ref()%';
    END IF;
    IF (SELECT count(*) FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = col AND NOT a.attnotnull
           AND format_type(a.atttypid, a.atttypmod) = type AND pg_get_expr(d.adbin, d.adrelid) LIKE expected) <> 1 THEN
      RAISE EXCEPTION 'self-check: %.% is not the nullable, defaulted column -- refusing to commit.', t, col;
    END IF;
    IF has_table_privilege('devcontrol', 'public.' || t, 'INSERT') AND NOT has_column_privilege('devcontrol', 'public.' || t, col, 'INSERT') THEN
      RAISE EXCEPTION 'self-check: devcontrol cannot write %.% -- refusing to commit.', t, col;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_runs', 'observability_collection_scopes',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'resource_telemetry_observations', 'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'self-check: row level security is off on % -- refusing to commit.', t;
    END IF;
    IF (SELECT count(*) FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass AND NOT p.polpermissive AND p.polroles = '{0}'::oid[]
         AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) <> 2 THEN
      RAISE EXCEPTION 'self-check: % does not have its two restrictive account policies -- refusing to commit.', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['compliance_check_evaluations', 'framework_evaluation_reconciliations'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass)
       OR (SELECT count(*) FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass AND NOT p.polpermissive AND p.polroles = '{0}'::oid[]
            AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) <> 1 THEN
      RAISE EXCEPTION 'self-check: % does not follow its resource''s account -- refusing to commit.', t;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indisunique AND i.indisvalid AND starts_with(COALESCE(obj_description(c.oid, 'pg_class'), ''), marker)) <> 9 THEN
    RAISE EXCEPTION 'self-check: the 9 account keys are not all there -- refusing to commit.';
  END IF;
  IF NOT has_function_privilege('devcontrol', 'public.current_aws_account_scope()', 'EXECUTE')
     OR NOT has_function_privilege('devcontrol', 'public.current_aws_account_ref()', 'EXECUTE')
     OR NOT has_function_privilege('devcontrol', 'public.aws_account_scope_is_sole()', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: devcontrol cannot execute the scope functions -- refusing to commit.';
  END IF;
  IF has_table_privilege('devcontrol', 'public.aws_account_ref_key', 'SELECT') OR has_function_privilege('devcontrol', 'public.aws_account_ref(text)', 'EXECUTE')
     OR (SELECT count(*) FROM public.aws_account_ref_key) <> 1 THEN
    RAISE EXCEPTION 'self-check: the reference key is missing or not postgres-only -- refusing to commit.';
  END IF;
END $$;
