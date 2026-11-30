-- Migration: GitHub App held-delivery retention (R2)
--
-- Replaces github_purge_held_deliveries() (D8a: 7 calendar days measured with
-- now(), no dry run) with:
--
--   github_purge_held_deliveries(p_cutoff, p_limit) -> rows removed
--   github_count_purgeable_held_deliveries(p_cutoff) -> counts only (STABLE)
--
-- Policy: a held delivery is kept 192 hours = 7-day hold (168 h, the window a
-- claim records it in: HELD_EVENT_HOURS) + 24 h grace. The caller passes the
-- cutoff (its run start minus 192 hours, one instant for the whole run); a row
-- goes only when received_at is strictly older, so exactly 192 h is kept.
-- installation.created is never removed by age: it is the installer record a
-- claim needs (github_installer_of), and GitHub does not resend it.
--
-- Clock: the purge chooses rows by p_cutoff alone. Its one use of now() is a
-- refusal, before any row is read: a cutoff newer than now() - 168 hours would
-- remove deliveries a claim can still record (founder ruling D2, 2026-11-30).
-- The count refuses the same cutoffs, so a dry run and a purge never disagree.
--
-- Bounded: 1 to 5,000 rows per call, NULL refused (LIMIT NULL is no limit).
-- The ids come from ARRAY(...), evaluated once per statement: "IN (SELECT ...
-- LIMIT ... FOR UPDATE SKIP LOCKED)" can be re-run by the planner and remove
-- more than the limit (R1). SKIP LOCKED: the purge never waits for a claim
-- releasing the same rows, so the two cannot deadlock.
--
-- Nothing calls the purge yet (the job wiring is R2b). Applying this removes
-- no row, changes no table, column, index, policy, trigger or table grant.
--
-- Table comments: pipeline_events said "180-day retention", which no code
-- does; github_held_deliveries said 7 days. Both keep the D8a marker in
-- front, which the D8a rollback requires.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): the replaced function
-- and both tables are postgres-owned. One transaction (database/migrate.js),
-- as postgres. Roll back with the paired file, BEFORE the D8a rollback.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  d8a CONSTANT TEXT := '[202611201200_create_github_app_ingestion] ';
  -- md5 of the D8a purge body this migration was reviewed against.
  old_body CONSTANT TEXT := '6fabde6f7f654465e4e806fdb3c56511';
  old_fn CONSTANT TEXT := 'public.github_purge_held_deliveries()';
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  IF to_regclass('public.github_held_deliveries') IS NULL OR to_regclass('public.pipeline_events') IS NULL THEN
    RAISE EXCEPTION 'github_held_deliveries or pipeline_events does not exist (202611201200_create_github_app_ingestion first) -- refusing to proceed.';
  END IF;
  IF (SELECT string_agg(attname || ' ' || format_type(atttypid, atttypmod) || ' ' || attnotnull::text, ', ' ORDER BY attname)
        FROM pg_attribute
       WHERE attrelid = 'public.github_held_deliveries'::regclass AND NOT attisdropped
         AND attname IN ('delivery_id', 'event', 'action', 'received_at'))
     IS DISTINCT FROM 'action character varying(32) true, delivery_id uuid true, event character varying(32) true, received_at timestamp with time zone true' THEN
    RAISE EXCEPTION 'github_held_deliveries columns are not as expected -- refusing to proceed.';
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.github_held_deliveries'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.github_held_deliveries'::regclass) THEN
    RAISE EXCEPTION 'github_held_deliveries must have row level security forced and no policy -- refusing to proceed.';
  END IF;
  IF to_regprocedure(old_fn) IS NULL THEN
    RAISE EXCEPTION '% does not exist -- refusing to proceed. Investigate before re-running.', old_fn;
  END IF;
  IF NOT starts_with(COALESCE(obj_description(to_regprocedure(old_fn), 'pg_proc'), ''), d8a)
     OR (SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure(old_fn)) <> old_body THEN
    RAISE EXCEPTION '% is not the reviewed D8a function -- refusing to proceed.', old_fn;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('github_purge_held_deliveries', 'github_count_purgeable_held_deliveries')) <> 1 THEN
    RAISE EXCEPTION 'a function this migration creates already exists -- refusing to proceed.';
  END IF;
  IF obj_description('public.pipeline_events'::regclass, 'pg_class') IS DISTINCT FROM
       d8a || 'GitHub App deliveries for an organization: named fields only, never a raw payload, commit message, email or PR body. 180-day retention.'
     OR obj_description('public.github_held_deliveries'::regclass, 'pg_class') IS DISTINCT FROM
       d8a || 'Deliveries of installations no organization has claimed. No application access; definer functions only. 7-day retention, except installation.created (kept until claimed or until installation.deleted).' THEN
    RAISE EXCEPTION 'the table comments are not the D8a ones -- refusing to proceed.';
  END IF;
END $$;

-- No default arguments anywhere: an old call without arguments fails.
DROP FUNCTION public.github_purge_held_deliveries();

CREATE FUNCTION public.github_purge_held_deliveries(p_cutoff TIMESTAMPTZ, p_limit INTEGER) RETURNS INTEGER
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purged INTEGER;
BEGIN
  IF p_cutoff IS NULL OR NOT pg_catalog.isfinite(p_cutoff) OR p_cutoff > pg_catalog.now() - interval '168 hours' THEN
    RAISE EXCEPTION 'held-delivery cutoff must be a time at least 168 hours ago' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'held-delivery purge limit must be 1 to 5000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM public.github_held_deliveries
   WHERE delivery_id = ANY (ARRAY(
           SELECT delivery_id FROM public.github_held_deliveries
            WHERE received_at < p_cutoff AND NOT (event = 'installation' AND action = 'created')
            ORDER BY received_at, delivery_id
            LIMIT p_limit
              FOR UPDATE SKIP LOCKED));
  GET DIAGNOSTICS purged = ROW_COUNT;
  RETURN purged;
END $$;

-- The dry run. STABLE: Postgres blocks direct writes in it. STABLE says nothing
-- about a function it would call, so it calls none but the built-ins it needs
-- (isfinite, now, count): checked before commit, below.
CREATE FUNCTION public.github_count_purgeable_held_deliveries(
  p_cutoff TIMESTAMPTZ, OUT candidates BIGINT, OUT protected_installer BIGINT
) RETURNS RECORD
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_cutoff IS NULL OR NOT pg_catalog.isfinite(p_cutoff) OR p_cutoff > pg_catalog.now() - interval '168 hours' THEN
    RAISE EXCEPTION 'held-delivery cutoff must be a time at least 168 hours ago' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT count(*) INTO candidates FROM public.github_held_deliveries
   WHERE received_at < p_cutoff AND NOT (event = 'installation' AND action = 'created');
  SELECT count(*) INTO protected_installer FROM public.github_held_deliveries
   WHERE received_at < p_cutoff AND event = 'installation' AND action = 'created';
END $$;

REVOKE ALL ON FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.github_count_purgeable_held_deliveries(TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER) TO devcontrol;
GRANT EXECUTE ON FUNCTION public.github_count_purgeable_held_deliveries(TIMESTAMPTZ) TO devcontrol;

COMMENT ON FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER) IS
  '[202611301200_github_held_delivery_retention] Removes at most p_limit held deliveries received before p_cutoff (192 h = 7-day hold + 24 h grace), never installation.created. Refuses a cutoff newer than 168 h ago.';
COMMENT ON FUNCTION public.github_count_purgeable_held_deliveries(TIMESTAMPTZ) IS
  '[202611301200_github_held_delivery_retention] Dry run of github_purge_held_deliveries: counts only, changes nothing.';
COMMENT ON TABLE public.pipeline_events IS
  '[202611201200_create_github_app_ingestion] GitHub App deliveries for an organization: named fields only, never a raw payload, commit message, email or PR body. Retention (services/github-app/retention.ts, by received_at): events 90 days; unfinished rows 180 days, or 90 days when the workspace''s own stored installation.deleted event proves the uninstall; installation.created always kept. Rows are deleted only while GITHUB_APP_RETENTION_MODE=delete.';
COMMENT ON TABLE public.github_held_deliveries IS
  '[202611201200_create_github_app_ingestion] Deliveries of installations no organization has claimed. No application access; definer functions only. Retention 192 hours (7-day hold + 24-hour grace), except installation.created (kept until claimed or until installation.deleted).';

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  purge_fn CONSTANT TEXT := 'public.github_purge_held_deliveries(timestamptz,integer)';
  count_fn CONSTANT TEXT := 'public.github_count_purgeable_held_deliveries(timestamptz)';
  eligible CONSTANT TEXT := 'WHERE received_at < p_cutoff AND NOT (event = ''installation'' AND action = ''created'')';
  refusal CONSTANT TEXT := 'IF p_cutoff IS NULL OR NOT pg_catalog.isfinite(p_cutoff) OR p_cutoff > pg_catalog.now() - interval ''168 hours'' THEN';
  -- Every word the dry run may contain, and every name it may put "(" after.
  words CONSTANT TEXT[] := ARRAY['begin', 'if', 'p_cutoff', 'is', 'null', 'or', 'not', 'pg_catalog', 'isfinite', 'now', 'interval', 'then', 'raise',
    'exception', 'using', 'errcode', 'end', 'select', 'count', 'into', 'candidates', 'protected_installer', 'from', 'public', 'github_held_deliveries',
    'where', 'received_at', 'and', 'event', 'action'];
  built_ins CONSTANT TEXT[] := ARRAY['pg_catalog.isfinite', 'pg_catalog.now', 'count'];
  f TEXT;
  body TEXT;
BEGIN
  IF (SELECT string_agg(oid::regprocedure::text, ' ' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('github_purge_held_deliveries', 'github_count_purgeable_held_deliveries'))
     IS DISTINCT FROM 'github_count_purgeable_held_deliveries(timestamp with time zone) github_purge_held_deliveries(timestamp with time zone,integer)' THEN
    RAISE EXCEPTION 'the held-delivery retention functions are not exactly the two new ones -- refusing to commit.';
  END IF;
  FOREACH f IN ARRAY ARRAY[purge_fn, count_fn] LOOP
    IF NOT (SELECT p.prosecdef AND pg_get_userbyid(p.proowner) = current_user AND (r.rolsuper OR r.rolbypassrls)
                   AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
                   AND p.pronargdefaults = 0
                   AND p.provolatile = CASE f WHEN purge_fn THEN 'v' ELSE 's' END
              FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.oid = f::regprocedure) THEN
      RAISE EXCEPTION '% is not the expected definer function -- refusing to commit.', f;
    END IF;
    IF has_function_privilege('public', f, 'EXECUTE') OR NOT has_function_privilege('devcontrol', f, 'EXECUTE')
       OR (SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = f::regprocedure AND a.grantee <> p.proowner) <> 1 THEN
      RAISE EXCEPTION 'EXECUTE on % is not exactly devcontrol -- refusing to commit.', f;
    END IF;
    SELECT prosrc INTO body FROM pg_proc WHERE oid = f::regprocedure;
    IF position(eligible IN body) = 0 OR position(refusal IN body) = 0
       OR position(refusal IN body) > position('public.' IN body)
       OR replace(body, refusal, '') ~* '\m(now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|current_timestamp|localtimestamp|current_date|interval)\M' THEN
      RAISE EXCEPTION '% does not choose rows by p_cutoff alone, after the refusal -- refusing to commit.', f;
    END IF;
  END LOOP;
  -- The dry run calls no function but its built-ins. plpgsql records no
  -- dependency on what a body calls, so its stored text is read: literals out,
  -- then nothing but the words above, "(" only after a built-in (or NOT), and no
  -- relation but the table. Names resolve in pg_catalog alone (search_path,
  -- checked above; pg_temp is never searched for functions or operators). A
  -- comment, quoted name, $, backslash or non-ASCII text could hide one: refused.
  SELECT CASE WHEN p.prosrc ~ '-{2}|/[*]|["$\\]' OR octet_length(p.prosrc) <> length(p.prosrc) THEN 'unreadable'
              ELSE regexp_replace(regexp_replace(lower(regexp_replace(p.prosrc, '''[^'']*''', ' ', 'g')), '\s+', ' ', 'g'), ' ?[.] ?', '.', 'g') END
    INTO body
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
   WHERE p.oid = count_fn::regprocedure AND l.lanname = 'plpgsql' AND p.prosupport = 0;
  IF body IS NULL
     OR EXISTS (SELECT 1 FROM regexp_matches(body, '[^ .;()*<>=-]+', 'g') w WHERE w[1] <> ALL (words))
     OR EXISTS (SELECT 1 FROM regexp_matches(body, '([^ ;()*<>=-]+) ?[(]', 'g') c WHERE c[1] <> ALL (built_ins || 'not'::text))
     OR replace(body, 'from public.github_held_deliveries where ', '') ~ '\m(from|public|github_held_deliveries)\M'
     OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND oid >= 16384
                  AND ('pg_catalog.' || proname = ANY (built_ins) OR proname = ANY (built_ins))) THEN
    RAISE EXCEPTION '% calls, or could call, a function that is not a built-in it needs -- refusing to commit.', count_fn;
  END IF;
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.github_held_deliveries'::regclass) <> 0
     OR EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
                 WHERE has_table_privilege('devcontrol', 'public.github_held_deliveries', p)) THEN
    RAISE EXCEPTION 'github_held_deliveries must have no policy and no devcontrol privilege -- refusing to commit.';
  END IF;
END $$;
