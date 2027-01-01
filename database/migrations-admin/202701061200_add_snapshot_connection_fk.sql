-- Migration: a risk snapshot can only name its own workspace's AWS connection (M8 V1-B, D1)
--
-- risk_score_history.aws_connection_id (202611051200) holds the aws_accounts.id a snapshot was
-- computed from. V1-B chooses that connection in the application, after checking that it is the
-- workspace's (services/aws-account-selection.ts). This file makes the database check it as well:
--
--   + risk_score_history_connection_fk
--       FOREIGN KEY (aws_connection_id, organization_id) REFERENCES aws_accounts (id, org_id)
--       on the unique index aws_accounts_id_org_uidx (202611111200). The connection ID and the
--       workspace together, never the 12-digit AWS account ID. MATCH SIMPLE: a snapshot with no
--       connection (NULL) stays allowed. NO ACTION: a connection a snapshot names cannot be
--       deleted; the application never deletes one, it retires it.
--   + a backfill of snapshots with no connection, by V-7, the rule of 202701031200's backfill:
--       only a workspace with exactly ONE aws_accounts row, active, whose role ARN names the same
--       account, and NOTHING stored for the workspace names another account or another connection.
--       "Nothing" is read as there: every row of every table that belongs to a workspace, found
--       from the catalog, with the same pattern (a test keeps both the same). And, as
--       202611051200 did, only snapshots written at or after its connected_at: an earlier one
--       cannot have been computed from it. Everything else stays NULL.
--
-- REFUSES (nothing applied) when not run as a superuser, when a table, the column or the unique
-- index is missing, when a constraint of this name exists without this file's marker, or when a
-- stored snapshot names a connection that is not its workspace's: those are counted, never
-- cleared here, because they are evidence of an earlier connection (V-7). Investigate them first.
--
-- LOCKS. At the start, in one ordered pass (aws_accounts, then by name) that is one statement,
-- held until commit: ACCESS EXCLUSIVE on aws_accounts and risk_score_history; ACCESS SHARE on
-- every other table that belongs to a workspace, which the backfill only reads (pages and jobs go
-- on using them). A table created after that pass stops it. lock_timeout AND statement_timeout
-- are 5 s for every statement: all the locks are one, the backfill and the key are another. A
-- timeout applies nothing: waiting for a lock, run it again; in the backfill, the data is too
-- much for one transaction and a retry won't help (README.md, "How long").
--
-- Safe in either order with the release: the release from before V1-B lets the 202611051200
-- trigger fill the column from the workspace's own only active connection, which this key
-- accepts, and V1-B runs without this file. Needs nothing from 202701031200. Safe to run again.
--
-- ADMINISTRATIVE MIGRATION (database/migrations-admin/README.md): applied by hand as postgres,
-- in one transaction. aws_accounts is defined outside the canonical migrations: where it is
-- absent, as in CI's bootstrap, everything is skipped with a NOTICE.
-- Written for PostgreSQL 14 and later.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  t text;
  mode text;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.risk_score_history') IS NULL THEN
    RAISE EXCEPTION 'risk_score_history does not exist -- refusing to proceed.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RETURN;
  END IF;
  FOR t, mode IN
    SELECT x.name, CASE WHEN x.name IN ('aws_accounts', 'risk_score_history') THEN 'ACCESS EXCLUSIVE' ELSE 'ACCESS SHARE' END
      FROM (SELECT k.relname::text AS name FROM pg_class k
             WHERE k.relnamespace = 'public'::regnamespace AND k.relkind IN ('r', 'p') AND NOT k.relispartition
               AND (k.relname IN ('aws_accounts', 'organizations', 'remediation_audit_log', 'scheduled_report_executions')
                    OR EXISTS (SELECT 1 FROM pg_attribute w WHERE w.attrelid = k.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped))) x
     ORDER BY x.name <> 'aws_accounts', x.name COLLATE "C"
  LOOP
    EXECUTE format('LOCK TABLE public.%I IN %s MODE', t, mode);
  END LOOP;
END $$;

CREATE TEMP TABLE v1b_sole_connections (org_id uuid PRIMARY KEY, account_id varchar(12) NOT NULL, connection_id uuid NOT NULL, connected_at timestamptz) ON COMMIT DROP;
DO $$
DECLARE
  marker CONSTANT TEXT := '[202701061200_add_snapshot_connection_fk]';
  -- As in 202701031200_add_aws_account_scope.sql, to the letter.
  named CONSTANT text := 'arn:[^:"[:space:]]*:[^:"[:space:]]*:[^:"[:space:]]*:([0-9]{12}):|"([0-9]{12})"|AWS::::Account:([0-9]{12})|(?<=[A-Za-z0-9](?:[-_./( =]|: ?))(?<!-[0-9a-f]{4}-)(?!20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]))([0-9]{12})(?![0-9A-Za-z])';
  locked CONSTANT oid[] := ARRAY(SELECT l.relation FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation');
  existing oid;
  t text;
  col text;
  n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; the snapshot connection key was skipped.';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.risk_score_history'::regclass AND attname = 'aws_connection_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'risk_score_history.aws_connection_id does not exist (202611051200) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.aws_accounts_id_org_uidx') IS NULL THEN
    RAISE EXCEPTION 'aws_accounts_id_org_uidx does not exist (202611111200) -- refusing to proceed.';
  END IF;
  SELECT oid INTO existing FROM pg_constraint
   WHERE conrelid = 'public.risk_score_history'::regclass AND conname = 'risk_score_history_connection_fk';
  IF existing IS NOT NULL AND NOT starts_with(COALESCE(obj_description(existing, 'pg_constraint'), ''), marker) THEN
    RAISE EXCEPTION 'risk_score_history_connection_fk exists and was not added by this migration -- refusing to proceed.';
  END IF;

  SELECT count(*) INTO n FROM public.risk_score_history h
   WHERE h.aws_connection_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.aws_accounts a WHERE a.id = h.aws_connection_id AND a.org_id = h.organization_id);
  IF n > 0 THEN
    RAISE EXCEPTION '% snapshot(s) name a connection that is not their workspace''s -- refusing to proceed.', n;
  END IF;

  -- V-7, as 202701031200 decides it.
  INSERT INTO v1b_sole_connections
  SELECT org_id, min(account_id), min(id::text)::uuid, min(connected_at) FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id
  HAVING count(*) = 1 AND bool_and(status = 'active') AND bool_and(account_id ~ '^[0-9]{12}$')
     AND bool_and(COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') = account_id);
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
    EXECUTE format($q$DELETE FROM v1b_sole_connections s USING v1b_sole_connections a JOIN public.%I t ON a.org_id = %s
        CROSS JOIN LATERAL regexp_matches(CASE WHEN replace(to_jsonb(t)::text, a.account_id, 'x') ~ '[0-9]{12}' THEN to_jsonb(t)::text END, %L, 'g') m
       WHERE s.org_id = a.org_id AND COALESCE(m[1], m[2], m[3], m[4]) <> a.account_id$q$, t, col, named);
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN RAISE NOTICE 'backfill: % names another account for % workspace(s): its snapshots left as they are', t, n; END IF;
  END LOOP;
  DELETE FROM v1b_sole_connections s
   WHERE EXISTS (SELECT 1 FROM public.risk_score_history r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id)
      OR EXISTS (SELECT 1 FROM public.remediation_executions r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id);
  UPDATE public.risk_score_history h SET aws_connection_id = s.connection_id FROM v1b_sole_connections s
   WHERE h.organization_id = s.org_id AND h.aws_connection_id IS NULL AND h.created_at >= s.connected_at;
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'backfill: % snapshot(s) given their workspace''s only connection', n;

  IF existing IS NULL THEN
    ALTER TABLE public.risk_score_history
      ADD CONSTRAINT risk_score_history_connection_fk
      FOREIGN KEY (aws_connection_id, organization_id) REFERENCES public.aws_accounts (id, org_id);
    EXECUTE format('COMMENT ON CONSTRAINT risk_score_history_connection_fk ON public.risk_score_history IS %L',
      marker || ' A snapshot names a connection of its own workspace, or none.');
  END IF;

  -- Self-check before commit.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.risk_score_history'::regclass AND c.conname = 'risk_score_history_connection_fk'
       AND c.contype = 'f' AND c.convalidated AND c.confrelid = 'public.aws_accounts'::regclass
       AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (aws_connection_id, organization_id) REFERENCES aws_accounts(id, org_id)'
       AND starts_with(COALESCE(obj_description(c.oid, 'pg_constraint'), ''), marker)) THEN
    RAISE EXCEPTION 'self-check: the snapshot connection key is not as written here -- refusing to commit.';
  END IF;
END $$;
-- Dropped here too, so the file can run twice in one transaction.
DROP TABLE v1b_sole_connections;
