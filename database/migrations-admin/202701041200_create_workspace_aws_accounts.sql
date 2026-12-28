-- Migration: one row per (workspace, AWS account) (multi-account Stage 2, S2-1)
--
-- workspace_aws_accounts gives each AWS account of a workspace a row of its own,
-- separate from the connection. aws_accounts stays the source of truth for
-- connections and nicknames and is NOT altered; the new table holds a copy,
-- written by connect and by workspace deletion in the same transaction as
-- aws_accounts (backend/src/repositories/aws-accounts.repository.ts).
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): created by postgres, row
-- level security enabled AND forced, one tenant policy, and for devcontrol
-- SELECT, INSERT and UPDATE only, never DELETE. The demo workspace may hold no
-- row (demo_workspace_refuse_row, 202611141200).
--
-- Closed workspaces: closing keeps the organizations row, so ON DELETE CASCADE
-- never runs for one and nothing here deletes its rows.
--
-- APPLY BEFORE MERGING the release that ships it: merging deploys, and without
-- this table that release refuses every new connection and every workspace
-- deletion. The release before it never reads or writes the table.
--
-- Additive: one new table and its copy of the current connections. No existing
-- table, column or row changes. Locks, each waited for at most 3 s: SHARE ROW
-- EXCLUSIVE on organizations (the foreign key), then SHARE on aws_accounts, both
-- until COMMIT: connects, closures and home-region changes wait meanwhile.
--
-- Run with: one transaction (database/migrate.js), as postgres. Written for
-- PostgreSQL 14 and later (CI runs 14; production runs 16).

SET LOCAL lock_timeout = '3s';   -- first statement of the file: creating the foreign key already locks organizations

DO $$
DECLARE
  c TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION 'organizations does not exist -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.organizations'::regclass
                  AND attname = 'is_demo' AND atttypid = 'boolean'::regtype AND NOT attisdropped)
     OR to_regprocedure('public.demo_workspace_refuse_row()') IS NULL THEN
    RAISE EXCEPTION 'organizations.is_demo or demo_workspace_refuse_row() does not exist (202611141200_demo_workspace_foundation first) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.workspace_aws_accounts') IS NOT NULL THEN
    RAISE EXCEPTION 'workspace_aws_accounts already exists -- this migration creates it and refuses to proceed. Investigate before re-running.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    FOREACH c IN ARRAY ARRAY['org_id', 'account_id', 'nickname', 'status', 'connected_at', 'disconnected_at'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.aws_accounts') AND attname = c AND NOT attisdropped) THEN
        RAISE EXCEPTION 'aws_accounts.% does not exist (202611051200_aws_disconnect_expand first) -- refusing to proceed.', c;
      END IF;
    END LOOP;
  END IF;
END $$;

CREATE TABLE public.workspace_aws_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_account_id      VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  state               VARCHAR(16) NOT NULL
                        CHECK (state IN ('connected', 'billing_visible', 'disconnected')),
  nickname            TEXT,
  is_primary          BOOLEAN NOT NULL DEFAULT false,
  first_connected_at  TIMESTAMPTZ,
  disconnected_at     TIMESTAMPTZ,
  first_seen_source   VARCHAR(16) NOT NULL
                        CHECK (first_seen_source IN ('backfill', 'connect', 'switch', 'billing')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT workspace_aws_accounts_org_account_key UNIQUE (organization_id, aws_account_id),
  CONSTRAINT workspace_aws_accounts_id_org_key UNIQUE (id, organization_id),
  CONSTRAINT workspace_aws_accounts_primary_connected CHECK (NOT is_primary OR state = 'connected'),
  CONSTRAINT workspace_aws_accounts_disconnected_time CHECK (disconnected_at IS NULL OR state = 'disconnected')
);
CREATE UNIQUE INDEX workspace_aws_accounts_one_primary_uidx
  ON public.workspace_aws_accounts (organization_id) WHERE is_primary;

ALTER TABLE public.workspace_aws_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_aws_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_aws_accounts_tenant ON public.workspace_aws_accounts FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.workspace_aws_accounts FROM PUBLIC, devcontrol;
GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_aws_accounts TO devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.workspace_aws_accounts
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');
COMMENT ON TABLE public.workspace_aws_accounts IS
  '[202701041200_create_workspace_aws_accounts] One row per (workspace, AWS account), separate from the connection. A copy: aws_accounts is the source of truth for connections and nicknames.';

-- ---------------------------------------------------------------------------
-- Copy the current connections. The same block, byte for byte, is
-- database/maintenance/reconcile_workspace_aws_accounts.sql, for a rerun after
-- code without the two writers ran while this table existed.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t CONSTANT regclass := 'public.workspace_aws_accounts'::regclass;
  actual TEXT;
BEGIN
  IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = t)) <> current_user THEN
    RAISE EXCEPTION 'workspace_aws_accounts is not owned by the role running this migration -- refusing to commit.';
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = t) THEN
    RAISE EXCEPTION 'row level security is not enabled and forced on workspace_aws_accounts -- refusing to commit.';
  END IF;
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = t) <> 1 THEN
    RAISE EXCEPTION 'workspace_aws_accounts must have exactly one policy -- refusing to commit.';
  END IF;
  SELECT COALESCE(string_agg(p, ',' ORDER BY p), '') INTO actual
    FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
   WHERE has_table_privilege('devcontrol', t, p);
  IF actual <> 'INSERT,SELECT,UPDATE' THEN
    RAISE EXCEPTION 'devcontrol has % on workspace_aws_accounts (expected INSERT,SELECT,UPDATE) -- refusing to commit.', actual;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = t AND a.grantee = 0) THEN
    RAISE EXCEPTION 'PUBLIC holds a privilege on workspace_aws_accounts -- refusing to commit.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = t AND tgname = 'demo_workspace_refuse_row' AND tgenabled = 'O' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'demo_workspace_refuse_row trigger missing on workspace_aws_accounts -- refusing to commit.';
  END IF;
END $$;
