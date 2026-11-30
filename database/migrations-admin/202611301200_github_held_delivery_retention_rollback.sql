-- Rollback: 202611301200_github_held_delivery_retention (R2)
--
-- Manual only, as postgres, in one transaction, AFTER reverting the
-- application to a release that calls neither new function, and BEFORE the
-- D8a rollback (which requires the function this restores):
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202611301200_github_held_delivery_retention_rollback.sql
--
-- Restores D8a's github_purge_held_deliveries() exactly (7 days, measured with
-- now(); nothing calls it) and both D8a table comments. No row changes.
-- Refuses, with nothing changed, unless both functions carry this migration's
-- marker and both table comments are this migration's. Never CASCADE.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202611301200_github_held_delivery_retention] ';
  d8a CONSTANT TEXT := '[202611201200_create_github_app_ingestion] ';
  f TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  FOREACH f IN ARRAY ARRAY['public.github_purge_held_deliveries(timestamptz,integer)',
                           'public.github_count_purgeable_held_deliveries(timestamptz)'] LOOP
    IF to_regprocedure(f) IS NULL
       OR NOT starts_with(COALESCE(obj_description(to_regprocedure(f), 'pg_proc'), ''), marker) THEN
      RAISE EXCEPTION '% is missing or not created by the paired migration -- refusing to proceed.', f;
    END IF;
  END LOOP;
  IF to_regprocedure('public.github_purge_held_deliveries()') IS NOT NULL THEN
    RAISE EXCEPTION 'github_purge_held_deliveries() already exists -- refusing to proceed. Investigate.';
  END IF;
  IF obj_description('public.pipeline_events'::regclass, 'pg_class') IS DISTINCT FROM
       d8a || 'GitHub App deliveries for an organization: named fields only, never a raw payload, commit message, email or PR body. Retention (services/github-app/retention.ts, by received_at): events 90 days; unfinished rows 180 days, or 90 days when the workspace''s own stored installation.deleted event proves the uninstall; installation.created always kept. Rows are deleted only while GITHUB_APP_RETENTION_MODE=delete.'
     OR obj_description('public.github_held_deliveries'::regclass, 'pg_class') IS DISTINCT FROM
       d8a || 'Deliveries of installations no organization has claimed. No application access; definer functions only. Retention 192 hours (7-day hold + 24-hour grace), except installation.created (kept until claimed or until installation.deleted).' THEN
    RAISE EXCEPTION 'the table comments are not the paired migration''s -- refusing to proceed.';
  END IF;
END $$;

DROP FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER);
DROP FUNCTION public.github_count_purgeable_held_deliveries(TIMESTAMPTZ);

CREATE FUNCTION public.github_purge_held_deliveries() RETURNS INTEGER
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purged INTEGER;
BEGIN
  DELETE FROM public.github_held_deliveries
   WHERE delivery_id IN (SELECT delivery_id FROM public.github_held_deliveries
                          WHERE received_at < pg_catalog.now() - interval '7 days'
                            AND NOT (event = 'installation' AND action = 'created')
                          ORDER BY received_at LIMIT 5000);
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END $$;
REVOKE ALL ON FUNCTION public.github_purge_held_deliveries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.github_purge_held_deliveries() TO devcontrol;
COMMENT ON FUNCTION public.github_purge_held_deliveries() IS '[202611201200_create_github_app_ingestion] 7-day retention for held deliveries, except installation.created.';

COMMENT ON TABLE public.pipeline_events IS
  '[202611201200_create_github_app_ingestion] GitHub App deliveries for an organization: named fields only, never a raw payload, commit message, email or PR body. 180-day retention.';
COMMENT ON TABLE public.github_held_deliveries IS
  '[202611201200_create_github_app_ingestion] Deliveries of installations no organization has claimed. No application access; definer functions only. 7-day retention, except installation.created (kept until claimed or until installation.deleted).';

DO $$ BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.github_purge_held_deliveries()'::regprocedure) <> '6fabde6f7f654465e4e806fdb3c56511' THEN
    RAISE EXCEPTION 'the restored github_purge_held_deliveries() is not the D8a body -- refusing to commit.';
  END IF;
  IF has_function_privilege('public', 'public.github_purge_held_deliveries()', 'EXECUTE')
     OR NOT has_function_privilege('devcontrol', 'public.github_purge_held_deliveries()', 'EXECUTE') THEN
    RAISE EXCEPTION 'EXECUTE on the restored github_purge_held_deliveries() is not exactly devcontrol -- refusing to commit.';
  END IF;
END $$;

DELETE FROM schema_migrations
 WHERE migration_name = '202611301200_github_held_delivery_retention.sql';
