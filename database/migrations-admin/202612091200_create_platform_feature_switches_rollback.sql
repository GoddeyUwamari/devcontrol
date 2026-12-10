-- Rollback: 202612091200_create_platform_feature_switches (multi-region default-on PR-1)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202612091200_create_platform_feature_switches_rollback.sql
--
-- Revert the code first. A release that reads platform_feature_switches (PR-1) keeps running
-- without it, but reads multi-region discovery as OFF for EVERY organization (fail safe:
-- home region only). A release that calls seed_new_org_feature_flags (PR-2) fails that
-- call (signup still succeeds under its savepoint).
--
-- Drops only the function and the table carrying the migration's marker, never with
-- CASCADE, and its schema_migrations row. organization_feature_flags rows are NOT touched:
-- every workspace's stored preference stays exactly as it is (rows a PR-2 signup created
-- carry set_by = 'signup_default'). Refuses with nothing changed if either object is
-- missing or unmarked.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612091200_create_platform_feature_switches]';
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.platform_feature_switches') IS NULL OR to_regprocedure('public.seed_new_org_feature_flags(uuid)') IS NULL THEN
    RAISE EXCEPTION 'platform_feature_switches or seed_new_org_feature_flags(uuid) does not exist -- nothing to roll back, or a partial state: investigate.';
  END IF;
  IF NOT starts_with(COALESCE(obj_description(to_regclass('public.platform_feature_switches'), 'pg_class'), ''), marker) THEN
    RAISE EXCEPTION 'platform_feature_switches was not created by the paired migration (no marker) -- refusing to drop it.';
  END IF;
  IF NOT starts_with(COALESCE(obj_description(to_regprocedure('public.seed_new_org_feature_flags(uuid)'), 'pg_proc'), ''), marker) THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags(uuid) was not created by the paired migration (no marker) -- refusing to drop it.';
  END IF;
END $$;

DROP FUNCTION public.seed_new_org_feature_flags(uuid);
DROP TABLE public.platform_feature_switches;

DELETE FROM schema_migrations
 WHERE migration_name = '202612091200_create_platform_feature_switches.sql';
