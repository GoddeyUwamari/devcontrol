-- Consistency of workspace_aws_accounts with aws_accounts (multi-account Stage 2, S2-1).
--
-- Read-only, founder-run, as postgres. Counts and one boolean only:
--   psql -X -x -v ON_ERROR_STOP=1 -d <database> -f workspace_aws_accounts_consistency.sql
--
-- PASS: sees_all_rows is true and the seven "must all be 0" counts are 0.
-- demo_connection_left_out may be 0 or 1. date_to_check never fails the check,
-- but find the cause of any row it counts; an account with no connection row
-- (the former one after a switch) has nothing to compare with.

BEGIN READ ONLY;
SET LOCAL TimeZone = 'UTC';
WITH conn AS (
  SELECT a.org_id, a.account_id, a.nickname, a.status, a.connected_at::timestamptz AS connected_at, a.disconnected_at,
         COALESCE(a.status IN ('active','disconnecting'), false) AS live,
         o.id IS NULL AS no_workspace,
         o.deleted_at IS NOT NULL AS deleted,
         COALESCE(o.is_demo, false) AS demo
    FROM aws_accounts a LEFT JOIN organizations o ON o.id = a.org_id
), pair AS (
  SELECT c.*, w.id AS w_id, w.state, w.nickname AS w_nickname,
         w.first_connected_at AS w_first, w.disconnected_at AS w_ended
    FROM conn c LEFT JOIN workspace_aws_accounts w
      ON w.organization_id = c.org_id AND w.aws_account_id = c.account_id
   WHERE NOT c.demo
)
SELECT
  current_setting('is_superuser') = 'on' AS sees_all_rows,
  -- must all be 0
  (SELECT count(*) FROM pair WHERE NOT no_workspace AND NOT deleted AND w_id IS NULL) AS connection_without_row,
  (SELECT count(*) FROM pair WHERE NOT deleted AND w_id IS NOT NULL
     AND state IS DISTINCT FROM CASE WHEN live THEN 'connected' ELSE 'disconnected' END) AS state_differs,
  (SELECT count(*) FROM pair WHERE NOT deleted AND w_id IS NOT NULL
     AND nickname IS DISTINCT FROM w_nickname) AS nickname_differs,
  (SELECT count(*) FROM workspace_aws_accounts w WHERE w.state = 'connected'
     AND NOT EXISTS (SELECT 1 FROM conn c WHERE c.live
                      AND c.org_id = w.organization_id AND c.account_id = w.aws_account_id)) AS row_without_connection,
  (SELECT count(*) FROM workspace_aws_accounts w JOIN organizations o ON o.id = w.organization_id
    WHERE o.deleted_at IS NOT NULL AND w.state = 'connected') AS deleted_workspace_not_retired,
  (SELECT count(*) FROM (SELECT 1 FROM workspace_aws_accounts WHERE state = 'connected'
     GROUP BY organization_id HAVING count(*) FILTER (WHERE is_primary) <> 1) t) AS workspace_without_one_primary,
  (SELECT count(*) FROM workspace_aws_accounts w JOIN organizations o ON o.id = w.organization_id
    WHERE o.is_demo) AS demo_row_in_new_table,
  -- for information
  (SELECT count(*) FROM pair WHERE w_id IS NOT NULL
     AND ((connected_at IS NOT NULL AND (w_first IS NULL OR w_first > connected_at))
          OR (NOT live AND disconnected_at IS NOT NULL AND w_ended IS DISTINCT FROM disconnected_at))) AS date_to_check,
  (SELECT count(*) FROM conn WHERE demo) AS demo_connection_left_out,
  (SELECT count(*) FROM conn WHERE live AND deleted) AS live_connection_of_deleted_workspace,
  (SELECT count(*) FROM conn WHERE no_workspace) AS connection_without_workspace,
  (SELECT count(*) FROM conn WHERE account_id IS NULL OR status IS NULL) AS connection_with_missing_value;
ROLLBACK;
