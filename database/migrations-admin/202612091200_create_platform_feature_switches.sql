-- Migration: platform-wide feature switches (multi-region default-on PR-1, founder ruling D1 option A)
--
-- One global switch table and one seed function, both new:
--
--   platform_feature_switches     one row per platform switch, by flag name.
--     global_enabled              false = the feature is OFF for EVERY organization, whatever
--                                 the organization's own organization_feature_flags row says
--                                 (the kill switch). The application reads it through one
--                                 resolver (backend/src/repositories/multi-region-switch.repository.ts).
--     new_org_default             PR-2 only: true = a workspace created from now on gets an
--                                 enabled organization_feature_flags row. Nothing reads it
--                                 in PR-1.
--   seed_new_org_feature_flags(uuid)
--                                 PR-2's signup seed. Created here so the founder applies one
--                                 migration (ruling OD-1); NO code calls it until PR-2. It turns
--                                 the flag on only for the CALLER'S OWN organization (the
--                                 session's tenant tag app.current_organization_id, the value
--                                 every row level security policy compares; founder FD-5: a
--                                 caller-supplied id is never trusted on its own), only for an
--                                 organization created in the last 10 minutes, only while
--                                 global_enabled AND new_org_default, and never changes an
--                                 existing row (ON CONFLICT DO NOTHING). PR-2's signup must set
--                                 the tenant tag to the new organization before calling it.
--
-- The switch row for multi_region_discovery is seeded global_enabled = true,
-- new_org_default = false: every organization keeps exactly the effect of its stored
-- organization_feature_flags row, and no new workspace gets one. Applying this changes
-- nothing anyone sees. A missing row, like a missing table, reads as OFF.
--
-- Not tenant data: the table has no organization_id, so it has no row level security
-- and no tenant policy (a documented exception, like platform_staff). devcontrol may
-- only SELECT it; it is written by the owner (staff SQL, see the kill-switch runbook).
-- The function is SECURITY DEFINER, owned by postgres, EXECUTE for devcontrol only, with
-- search_path pinned to pg_catalog first and pg_temp explicitly LAST
-- (tenant-table-ownership.test.ts), every relation schema-qualified.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): the objects must be created by
-- postgres. Additive: no existing table, column, row, grant or policy changes. Locks:
-- none on existing tables beyond the catalog (no foreign key, no ALTER).
--
-- RE-RUN SAFE. Each object carries a comment starting with the marker
-- [202612091200_create_platform_feature_switches]. A table or function of the same name
-- WITHOUT the marker was not created here: the migration refuses to adopt it. Run again
-- over its own objects it changes nothing: the seed row is inserted only when absent
-- (a staff change is never overwritten), the grants are reasserted, the function body is
-- replaced by the same body. The paired rollback drops only marked objects.
--
-- Run with: one transaction (database/migrate.js), as postgres. Written for PostgreSQL 14
-- and later (CI runs 14; production runs 16). No function-level SET other than
-- search_path (the 0A000 lesson of 202611301200 on PostgreSQL 16).

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612091200_create_platform_feature_switches]';
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  IF to_regclass('public.organizations') IS NULL OR to_regclass('public.organization_feature_flags') IS NULL THEN
    RAISE EXCEPTION 'organizations or organization_feature_flags does not exist (202610191200_create_multi_region_scan_foundation first) -- refusing to proceed.';
  END IF;
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
       WHERE attrelid = 'public.organizations'::regclass AND attname = 'id' AND NOT attisdropped) IS DISTINCT FROM 'uuid'
     OR (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
       WHERE attrelid = 'public.organizations'::regclass AND attname = 'created_at' AND NOT attisdropped) IS DISTINCT FROM 'timestamp with time zone' THEN
    RAISE EXCEPTION 'organizations.id must be uuid and organizations.created_at timestamp with time zone -- refusing to proceed.';
  END IF;
  IF to_regclass('public.platform_feature_switches') IS NOT NULL
     AND NOT starts_with(COALESCE(obj_description(to_regclass('public.platform_feature_switches'), 'pg_class'), ''), marker) THEN
    RAISE EXCEPTION 'platform_feature_switches exists without this migration''s marker -- refusing to adopt it.';
  END IF;
  IF to_regprocedure('public.seed_new_org_feature_flags(uuid)') IS NOT NULL
     AND NOT starts_with(COALESCE(obj_description(to_regprocedure('public.seed_new_org_feature_flags(uuid)'), 'pg_proc'), ''), marker) THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags(uuid) exists without this migration''s marker -- refusing to adopt it.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'seed_new_org_feature_flags'
                AND oid <> COALESCE(to_regprocedure('public.seed_new_org_feature_flags(uuid)'), 0)) THEN
    RAISE EXCEPTION 'another seed_new_org_feature_flags overload exists -- refusing to proceed.';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The switch table and its one seeded row.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_feature_switches (
  flag            VARCHAR(64) PRIMARY KEY CHECK (flag ~ '^[a-z][a-z0-9_]{0,63}$'),
  global_enabled  BOOLEAN NOT NULL DEFAULT false,
  new_org_default BOOLEAN NOT NULL DEFAULT false,
  set_by          TEXT CHECK (char_length(set_by) <= 255),
  set_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  note            TEXT CHECK (char_length(note) <= 500)
);

COMMENT ON TABLE public.platform_feature_switches IS
  '[202612091200_create_platform_feature_switches] Platform-wide feature switches. global_enabled = false turns a '
  'feature OFF for every organization; new_org_default (PR-2) gives a new workspace an enabled row. No row = OFF. '
  'Global, not tenant data: no organization_id, no row level security. devcontrol: SELECT only; written by the owner.';

INSERT INTO public.platform_feature_switches (flag, global_enabled, new_org_default, set_by, note)
VALUES ('multi_region_discovery', true, false, 'migration:202612091200',
        'Seeded on: each workspace''s stored row keeps deciding; no default for new workspaces')
ON CONFLICT (flag) DO NOTHING;

REVOKE ALL ON TABLE public.platform_feature_switches FROM PUBLIC, devcontrol;
GRANT SELECT ON TABLE public.platform_feature_switches TO devcontrol;

-- ---------------------------------------------------------------------------
-- PR-2's signup seed (no caller in PR-1).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.seed_new_org_feature_flags(p_org uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $f$
DECLARE
  v_on boolean;
BEGIN
  IF p_org IS NULL THEN
    RETURN false;
  END IF;
  -- FD-5: only the caller's own organization, compared as every tenant policy compares it
  -- (organization_id::text = current_setting('app.current_organization_id', true)). No tag,
  -- an empty tag or another organization's id: refused before anything is read or written.
  IF p_org::text IS DISTINCT FROM pg_catalog.current_setting('app.current_organization_id', true) THEN
    RETURN false;
  END IF;
  SELECT s.global_enabled AND s.new_org_default INTO v_on
    FROM public.platform_feature_switches s
   WHERE s.flag = 'multi_region_discovery';
  IF v_on IS NOT TRUE THEN
    RETURN false;
  END IF;
  -- Only a workspace created in the last 10 minutes (inside its own signup transaction,
  -- created_at is that transaction's start): never a backfill of an existing workspace.
  IF NOT EXISTS (SELECT 1 FROM public.organizations o
                  WHERE o.id = p_org AND o.created_at > pg_catalog.now() - pg_catalog.make_interval(mins => 10)) THEN
    RETURN false;
  END IF;
  INSERT INTO public.organization_feature_flags (organization_id, flag, enabled, set_by, note)
  VALUES (p_org, 'multi_region_discovery', true, 'signup_default', 'Default for new workspaces')
  ON CONFLICT (organization_id, flag) DO NOTHING;
  RETURN FOUND;
END
$f$;

COMMENT ON FUNCTION public.seed_new_org_feature_flags(uuid) IS
  '[202612091200_create_platform_feature_switches] PR-2 signup seed: enables multi_region_discovery for the caller''s '
  'own workspace (app.current_organization_id) created in the last 10 minutes while the platform switch is on with '
  'new_org_default; never changes an existing row.';

REVOKE ALL ON FUNCTION public.seed_new_org_feature_flags(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.seed_new_org_feature_flags(uuid) TO devcontrol;

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  actual TEXT;
  fn regprocedure := to_regprocedure('public.seed_new_org_feature_flags(uuid)');
BEGIN
  IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.platform_feature_switches'::regclass)) <> current_user THEN
    RAISE EXCEPTION 'platform_feature_switches is not owned by the role running this migration -- refusing to commit.';
  END IF;
  IF (SELECT relrowsecurity OR relforcerowsecurity FROM pg_class WHERE oid = 'public.platform_feature_switches'::regclass) THEN
    RAISE EXCEPTION 'platform_feature_switches has row level security (it is global, not tenant data) -- refusing to commit.';
  END IF;
  SELECT COALESCE(string_agg(p, ',' ORDER BY p), '') INTO actual
    FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
   WHERE has_table_privilege('devcontrol', 'public.platform_feature_switches'::regclass, p);
  IF actual <> 'SELECT' THEN
    RAISE EXCEPTION 'devcontrol has % on platform_feature_switches (expected SELECT) -- refusing to commit.', actual;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.platform_feature_switches'::regclass AND a.grantee = 0) THEN
    RAISE EXCEPTION 'PUBLIC holds a privilege on platform_feature_switches -- refusing to commit.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_feature_switches WHERE flag = 'multi_region_discovery') THEN
    RAISE EXCEPTION 'the multi_region_discovery switch row is missing -- refusing to commit.';
  END IF;
  IF fn IS NULL OR pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid = fn)) <> current_user
     OR NOT (SELECT prosecdef FROM pg_proc WHERE oid = fn) THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags is missing, not owned by this role or not SECURITY DEFINER -- refusing to commit.';
  END IF;
  IF (SELECT proconfig FROM pg_proc WHERE oid = fn) IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags must set only search_path=pg_catalog, public, pg_temp -- refusing to commit.';
  END IF;
  IF has_function_privilege('public', fn, 'EXECUTE') OR NOT has_function_privilege('devcontrol', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags must be EXECUTE for devcontrol and not for PUBLIC -- refusing to commit.';
  END IF;
  IF strpos((SELECT prosrc FROM pg_proc WHERE oid = fn),
            'IF p_org::text IS DISTINCT FROM pg_catalog.current_setting(''app.current_organization_id'', true) THEN') = 0 THEN
    RAISE EXCEPTION 'seed_new_org_feature_flags must refuse any organization but the caller''s own (FD-5) -- refusing to commit.';
  END IF;
END $$;
