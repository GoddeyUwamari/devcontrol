-- Migration: save an old AWS account ID before its connection row loses it (AI-guard older account IDs, D-2)
--
-- One BEFORE trigger on aws_accounts. Before a row is deleted, or its org_id,
-- account_id or role_arn changes, the account it named is saved in
-- workspace_aws_accounts as 'disconnected', unless the workspace already has a
-- row for it: that row is left exactly as it is. The outbound AI guard
-- (backend/src/services/ai/account-id-guard.ts) hides every ID in both tables,
-- so an account stays hidden after a switch, whoever makes it.
--
-- The same trigger keeps malformed account IDs out (founder ruling M1,
-- 2026-12-30). Valid means what the guard's parseAwsAccountId() accepts: 12
-- digits, with or without white space around them (saved without it).
--   - A new row, or a change, whose NEW account_id is missing or malformed is
--     refused, in every workspace.
--   - A row that already holds such a value can be corrected to a valid ID, which
--     is then saved like any other (or its row left as it is), and can be deleted.
--     Each writes one WARNING, with the reason only. WARNING, not LOG: with LOG
--     the server would also log the statement, which can hold an account ID.
--
--   - Same transaction: if the ID can't be saved, the change is refused. The
--     error says so with an error code only, never an account ID or ARN.
--   - Skipped: the demo workspace (its account is a fixed placeholder, and the
--     table refuses it), closed workspaces (a purge must not re-create what it
--     deletes) and a row whose workspace does not exist.
--   - It saves the ID only: no nickname, no end time (NULL: not known), no
--     change of primary. An account switch records those itself, first; the
--     trigger then finds the row and does nothing.
--   - The account the old role ARN names is saved too when it isn't the row's
--     own account_id. Connect never writes such a row; the guard treats both as
--     the workspace's accounts, so both must outlive the row. So also when the
--     row's own account_id is malformed: the role's account is a valid one.
--   - Not covered: TRUNCATE, a disabled trigger, session_replication_role =
--     'replica'. Never use them on aws_accounts.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): run as postgres. The
-- function is postgres-owned SECURITY DEFINER with a pinned search_path and
-- schema-qualified names, so saving never depends on the caller's grants or on
-- row level security; EXECUTE is revoked from PUBLIC.
--
-- AFTER 202701041200 (S2-1's table), and before the release that reads both
-- tables. No table, column or row changes. Lock: SHARE ROW EXCLUSIVE on
-- aws_accounts until COMMIT, waited for at most 3 s: writes to it wait, reads don't.
-- Where aws_accounts does not exist (CI, a new local database) the function is
-- created and nothing is attached.
--
-- Run with: one transaction (database/migrate.js), as postgres. Written for
-- PostgreSQL 14 and later (CI runs 14; production runs 16).

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  c TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.workspace_aws_accounts') IS NULL
     OR NOT starts_with(COALESCE(obj_description(to_regclass('public.workspace_aws_accounts'), 'pg_class'), ''), '[202701041200_create_workspace_aws_accounts]') THEN
    RAISE EXCEPTION 'workspace_aws_accounts does not exist or was not created by 202701041200_create_workspace_aws_accounts (apply that first) -- refusing to proceed.';
  END IF;
  IF to_regprocedure('public.save_old_aws_account_id()') IS NOT NULL THEN
    RAISE EXCEPTION 'save_old_aws_account_id() already exists -- this migration creates it and refuses to proceed. Investigate before re-running.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    FOREACH c IN ARRAY ARRAY['org_id', 'account_id', 'role_arn'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.aws_accounts') AND attname = c AND NOT attisdropped) THEN
        RAISE EXCEPTION 'aws_accounts.% does not exist -- refusing to proceed.', c;
      END IF;
    END LOOP;
  END IF;
END $$;

CREATE FUNCTION public.save_old_aws_account_id() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  valid CONSTANT TEXT := '^\s*([0-9]{12})\s*$';   -- the guard's rule, parseAwsAccountId()
  old_id TEXT;
  new_id TEXT;
  saving TEXT := 'old';
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.org_id, NEW.account_id, NEW.role_arn) IS NOT DISTINCT FROM (OLD.org_id, OLD.account_id, OLD.role_arn) THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'DELETE' THEN
    new_id := substring(NEW.account_id FROM valid);
    IF new_id IS NULL THEN
      RAISE EXCEPTION 'the new AWS account ID is missing or is not 12 digits, so the connection was not saved or changed'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF TG_OP = 'INSERT' THEN
      RETURN NEW;
    END IF;
  END IF;

  old_id := substring(OLD.account_id FROM valid);   -- NULL: missing or malformed, nothing to save
  BEGIN
    IF EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = OLD.org_id AND NOT o.is_demo AND o.deleted_at IS NULL) THEN
      INSERT INTO public.workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source)
      SELECT OLD.org_id, old_id, 'disconnected', 'switch'
       WHERE old_id IS NOT NULL
      ON CONFLICT (organization_id, aws_account_id) DO NOTHING;

      INSERT INTO public.workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source)
      SELECT OLD.org_id, r.account, 'disconnected', 'switch'
        FROM (SELECT substring(OLD.role_arn FROM '^arn:aws:iam::([0-9]{12}):') AS account) r
       WHERE r.account IS NOT NULL AND r.account IS DISTINCT FROM old_id
      ON CONFLICT (organization_id, aws_account_id) DO NOTHING;
    END IF;

    -- A corrected ID: the guard stops AI until it is saved. For the workspace that now has the row.
    IF TG_OP = 'UPDATE' AND old_id IS NULL THEN
      saving := 'new';
      INSERT INTO public.workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source)
      SELECT o.id, new_id, 'disconnected', 'switch'
        FROM public.organizations o WHERE o.id = NEW.org_id AND NOT o.is_demo AND o.deleted_at IS NULL
      ON CONFLICT (organization_id, aws_account_id) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- The database's own message and detail can hold the account ID: only its code is passed on.
    RAISE EXCEPTION 'the % AWS account ID could not be saved (error %), so the connection was not changed', saving, SQLSTATE
      USING ERRCODE = 'integrity_constraint_violation';
  END;

  IF TG_OP = 'DELETE' THEN
    IF old_id IS NULL THEN
      RAISE WARNING 'aws_accounts: a connection whose AWS account ID was missing or malformed was deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF old_id IS NULL THEN
    RAISE WARNING 'aws_accounts: a missing or malformed AWS account ID was corrected to a valid one';
  END IF;
  RETURN NEW;
END $$;

COMMENT ON FUNCTION public.save_old_aws_account_id() IS
  '[202701051200_save_old_aws_account_ids] Trigger: saves the AWS account a connection row named in workspace_aws_accounts before the row is deleted or names another one, and refuses a malformed new one.';
REVOKE ALL ON FUNCTION public.save_old_aws_account_id() FROM PUBLIC;

DO $$
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist (CI bootstrap, new local database); save_old_aws_account_id() was created but not attached.';
    RETURN;
  END IF;
  EXECUTE $q$ CREATE TRIGGER aws_accounts_save_old_account_id
    BEFORE INSERT OR DELETE OR UPDATE OF org_id, account_id, role_arn ON public.aws_accounts
    FOR EACH ROW EXECUTE FUNCTION public.save_old_aws_account_id() $q$;
  EXECUTE $q$ COMMENT ON TRIGGER aws_accounts_save_old_account_id ON public.aws_accounts IS
    '[202701051200_save_old_aws_account_ids] Saves the old AWS account ID in workspace_aws_accounts before it is changed or deleted; refuses a malformed new one.' $q$;
END $$;

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f CONSTANT regprocedure := 'public.save_old_aws_account_id()'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f AND p.prosecdef AND p.proowner = current_user::regrole
                  AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
    RAISE EXCEPTION 'save_old_aws_account_id() is not this role''s SECURITY DEFINER function with a pinned search_path -- refusing to commit.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = f AND a.grantee = 0) THEN
    RAISE EXCEPTION 'PUBLIC may execute save_old_aws_account_id() -- refusing to commit.';
  END IF;
  -- tgtype 31: for each row (1), before (2), insert (4), delete (8), update (16); no truncate, no condition.
  IF to_regclass('public.aws_accounts') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_trigger g
     WHERE g.tgrelid = to_regclass('public.aws_accounts') AND g.tgname = 'aws_accounts_save_old_account_id' AND g.tgfoid = f
       AND g.tgenabled = 'O' AND NOT g.tgisinternal AND g.tgtype = 31 AND g.tgqual IS NULL
       AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = g.tgrelid AND a.attnum = ANY (g.tgattr))
           = ARRAY['account_id', 'org_id', 'role_arn']
  ) THEN
    RAISE EXCEPTION 'aws_accounts_save_old_account_id is not on aws_accounts as defined -- refusing to commit.';
  END IF;
END $$;
