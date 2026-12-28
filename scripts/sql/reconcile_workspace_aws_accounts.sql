-- Reconcile workspace_aws_accounts with aws_accounts (multi-account Stage 2, S2-1).
--
-- NOT a migration: it lives outside database/migrations-admin/ because the
-- migration runner and CI apply every .sql file there. Founder-run, as postgres,
-- only after code without the two writers ran while the table existed (between
-- the migration and the deploy, or after a code rollback). At any other time a
-- mismatch is a defect or an unrecorded account switch: find the cause first.
--
-- Preview (the default): runs, prints the two counts, and ROLLS BACK:
--   psql -X -d <database> -f reconcile_workspace_aws_accounts.sql
-- Commit, which needs the founder's go for that run:
--   psql -X -d <database> -v commit=yes -f reconcile_workspace_aws_accounts.sql
-- Then run workspace_aws_accounts_consistency.sql. A second run reports 0 and 0.
--
-- It never writes aws_accounts. The block between the two markers is the
-- migration's (202701041200_create_workspace_aws_accounts.sql), byte for byte;
-- workspace-aws-accounts-migration.test.ts compares them.

\set ON_ERROR_STOP on
\if :{?commit}
\else
  \set commit no
\endif
SELECT :'commit' = 'yes' AS do_commit \gset

BEGIN;

DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.workspace_aws_accounts') IS NULL THEN
    RAISE EXCEPTION 'workspace_aws_accounts does not exist -- refusing to proceed.';
  END IF;
END $$;

-- >>> reconciliation block
SET LOCAL lock_timeout = '3s';
SET LOCAL TimeZone = 'UTC';   -- connected_at has no time zone in production, and the server runs in UTC (Q-3)

DO $$
DECLARE n_retired int; n_written int;
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist (CI bootstrap, new local database); nothing to reconcile.';
    RETURN;
  END IF;

  -- Same lock order as workspace deletion: organizations first, then aws_accounts.
  PERFORM 1 FROM public.organizations WHERE NOT is_demo ORDER BY id FOR KEY SHARE;
  LOCK TABLE public.aws_accounts IN SHARE MODE;

  IF EXISTS (SELECT 1 FROM public.aws_accounts a JOIN public.organizations o ON o.id = a.org_id
              WHERE NOT o.is_demo AND o.deleted_at IS NULL
                AND (a.account_id IS NULL OR a.account_id !~ '^[0-9]{12}$' OR a.status IS NULL)) THEN
    RAISE EXCEPTION 'STOP: a connection has a missing or malformed account ID or status; nothing was changed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.aws_accounts
              WHERE status IN ('active', 'disconnecting') GROUP BY org_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'STOP: a workspace has more than one live connection; this version supports one';
  END IF;

  -- 1. Rows that say connected, without a live connection or in a closed workspace.
  UPDATE public.workspace_aws_accounts AS w
     SET state = 'disconnected', is_primary = false, updated_at = NOW(),
         -- The closure time counts only for the account that still has the connection row. Otherwise: unknown.
         disconnected_at = (SELECT COALESCE(a.disconnected_at, o.deleted_at) FROM public.aws_accounts a
                             WHERE a.org_id = w.organization_id AND a.account_id = w.aws_account_id)
    FROM public.organizations o
   WHERE o.id = w.organization_id AND NOT o.is_demo AND w.state = 'connected'
     AND (o.deleted_at IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM public.aws_accounts a
                          WHERE a.org_id = w.organization_id AND a.account_id = w.aws_account_id
                            AND a.status IN ('active', 'disconnecting')));
  GET DIAGNOSTICS n_retired = ROW_COUNT;

  -- 2. One row per connection of an open workspace: added, or corrected where it differs.
  INSERT INTO public.workspace_aws_accounts AS w
    (organization_id, aws_account_id, state, nickname, is_primary, first_connected_at, disconnected_at, first_seen_source)
  SELECT a.org_id, a.account_id,
         CASE WHEN a.status IN ('active', 'disconnecting') THEN 'connected' ELSE 'disconnected' END,
         a.nickname,
         a.status IN ('active', 'disconnecting'),
         a.connected_at::timestamptz,
         CASE WHEN a.status IN ('active', 'disconnecting') THEN NULL ELSE a.disconnected_at END,
         'backfill'
    FROM public.aws_accounts a JOIN public.organizations o ON o.id = a.org_id
   WHERE NOT o.is_demo AND o.deleted_at IS NULL
  ON CONFLICT (organization_id, aws_account_id) DO UPDATE
     SET state = EXCLUDED.state,
         nickname = EXCLUDED.nickname,
         is_primary = EXCLUDED.is_primary,
         first_connected_at = COALESCE(w.first_connected_at, EXCLUDED.first_connected_at),
         disconnected_at = CASE WHEN EXCLUDED.state = 'connected' THEN NULL
                                ELSE COALESCE(w.disconnected_at, EXCLUDED.disconnected_at) END,
         updated_at = NOW()
   WHERE (w.state, w.nickname, w.is_primary) IS DISTINCT FROM (EXCLUDED.state, EXCLUDED.nickname, EXCLUDED.is_primary)
      OR (w.first_connected_at IS NULL AND EXCLUDED.first_connected_at IS NOT NULL)
      OR (w.state = 'disconnected' AND w.disconnected_at IS NULL AND EXCLUDED.disconnected_at IS NOT NULL);
  GET DIAGNOSTICS n_written = ROW_COUNT;

  RAISE NOTICE 'reconciled: % set to disconnected, % added or corrected', n_retired, n_written;
END $$;
-- <<< reconciliation block

\if :do_commit
  COMMIT;
  \echo 'COMMITTED'
\else
  ROLLBACK;
  \echo 'ROLLED BACK: preview only, nothing was changed'
\endif
