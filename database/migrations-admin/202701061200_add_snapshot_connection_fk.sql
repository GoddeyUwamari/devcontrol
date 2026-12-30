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
--   + a backfill of snapshots with no connection, by 202611051200's own rule: only a workspace
--       that has exactly one aws_accounts row, active, and only snapshots written at or after
--       its connected_at. Everything else stays NULL.
--
-- REFUSES (nothing applied) when not run as a superuser, when a table, the column or the unique
-- index is missing, when a constraint of this name exists without this file's marker, or when a
-- stored snapshot names a connection that is not its workspace's: those are counted, never
-- cleared here, because they are evidence of an earlier connection (V-7). Investigate them first.
--
-- LOCKS. Both tables at the start, in one ordered LOCK TABLE, held until commit. lock_timeout
-- AND statement_timeout are 5 s for every statement. A timeout applies nothing; run it again.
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
  marker CONSTANT TEXT := '[202701061200_add_snapshot_connection_fk]';
  existing oid;
  n bigint;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.risk_score_history') IS NULL THEN
    RAISE EXCEPTION 'risk_score_history does not exist -- refusing to proceed.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; the snapshot connection key was skipped.';
    RETURN;
  END IF;

  LOCK TABLE public.aws_accounts, public.risk_score_history IN ACCESS EXCLUSIVE MODE;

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

  UPDATE public.risk_score_history h
     SET aws_connection_id = s.id
    FROM (SELECT org_id, min(id::text)::uuid AS id, min(connected_at) AS connected_at
            FROM public.aws_accounts
           WHERE org_id IS NOT NULL
           GROUP BY org_id
          HAVING count(*) = 1 AND bool_and(COALESCE(status = 'active', false))) s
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
