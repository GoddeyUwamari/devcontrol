-- Older AWS account IDs that workspace_aws_accounts doesn't know (AI-guard older account IDs, D-6).
--
-- Read-only, founder-run once, as postgres, after S2-1's migration and before the
-- AI-guard release is merged. Counts and booleans only: no account ID, ARN,
-- workspace or name is printed. Works under default_transaction_read_only=on:
--   PGOPTIONS='-c default_transaction_read_only=on' \
--     psql -X -v ON_ERROR_STOP=1 -d <database> -f older_aws_account_ids_check.sql
--
-- For each place that keeps an account ID, per workspace:
--   ids           distinct (workspace, account) pairs found there
--   not_recorded  of those, the pairs with no row in workspace_aws_accounts
--   workspaces    workspaces with at least one such pair
--   malformed     rows whose value is missing or isn't a 12-digit ID (not checked further)
--   verdict       PASS or FAIL for the whole result, the same on every line
--
-- PASS, all of: sees_all_rows is true; all 13 lines are there; not_recorded is 0 on
-- lines 1 to 12; and malformed is 0 on lines 1 and 2 (the connections themselves).
-- The verdict column applies this rule. On FAIL, don't merge: not_recorded above 0,
-- find the accounts and add them; malformed above 0 on line 1 or 2, correct the
-- connection's account ID or role ARN. Then run this again. A malformed count on
-- lines 3 to 12 doesn't fail the check, but look into it.
-- The last line (accounts named in resource ARNs) is for information: another
-- owner's account can appear there. The guard hides an ARN's account whoever owns
-- it, but the same ID in a plain name stays, so find the cause of any count.
-- The demo and closed workspaces are left out: neither sends an AI request for a customer account.
--
-- LIMIT: an earlier account that left no trace in these places can't be found.

\pset footer off
BEGIN READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '3s';

SELECT current_setting('is_superuser') = 'on' AS sees_all_rows,
       current_setting('transaction_read_only') = 'on' AS read_only,
       (SELECT count(*) FROM workspace_aws_accounts) AS recorded_accounts;

-- Every source must exist: a missing table or column stops the script here with an error.
WITH open_workspace AS (
  SELECT id FROM organizations WHERE deleted_at IS NULL AND NOT is_demo
), named (n, source, org, account) AS (
            SELECT 1, 'aws_accounts.account_id', org_id::text, account_id::text FROM aws_accounts
  UNION ALL SELECT 2, 'aws_accounts.role_arn', org_id::text, substring(role_arn FROM '^arn:aws[a-z-]*:iam::([^:]*):') FROM aws_accounts
  UNION ALL SELECT 3, 'audit_logs.metadata', organization_id::text, metadata->>'awsAccountId' FROM audit_logs WHERE metadata->>'awsAccountId' IS NOT NULL
  UNION ALL SELECT 4, 'aws_account_regions', organization_id::text, aws_account_id::text FROM aws_account_regions
  UNION ALL SELECT 5, 'aws_scan_leases', organization_id::text, aws_account_id::text FROM aws_scan_leases
  UNION ALL SELECT 6, 'resource_discovery_jobs', organization_id::text, aws_account_id::text FROM resource_discovery_jobs WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 7, 'resource_telemetry_observations', organization_id::text, aws_account_id::text FROM resource_telemetry_observations WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 8, 'observability_collection_scopes', organization_id::text, aws_account_id::text FROM observability_collection_scopes WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 9, 'aws_preserved_customer_decisions', organization_id::text, aws_account_id::text FROM aws_preserved_customer_decisions WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 10, 'cost_anomaly_runs', organization_id::text, aws_account_id::text FROM cost_anomaly_runs WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 11, 'cost_anomaly_days', organization_id::text, aws_account_id::text FROM cost_anomaly_days WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 12, 'cost_anomaly_credit_evidence', organization_id::text, aws_account_id::text FROM cost_anomaly_credit_evidence WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT 13, 'for information: aws_resources.resource_arn', organization_id::text, substring(resource_arn FROM '^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):') FROM aws_resources
             WHERE resource_arn ~ '^arn:[^:]*:[^:]*:[^:]*:[0-9]{12}:'
), sources (n, source) AS (
  VALUES (1, 'aws_accounts.account_id'), (2, 'aws_accounts.role_arn'), (3, 'audit_logs.metadata'), (4, 'aws_account_regions'),
         (5, 'aws_scan_leases'), (6, 'resource_discovery_jobs'), (7, 'resource_telemetry_observations'), (8, 'observability_collection_scopes'),
         (9, 'aws_preserved_customer_decisions'), (10, 'cost_anomaly_runs'), (11, 'cost_anomaly_days'), (12, 'cost_anomaly_credit_evidence'),
         (13, 'for information: aws_resources.resource_arn')
), judged AS (
  SELECT x.n, x.org, x.account, x.account IS NOT NULL AND x.account ~ '^[0-9]{12}$' AS well_formed,
         EXISTS (SELECT 1 FROM workspace_aws_accounts w WHERE w.organization_id::text = x.org AND w.aws_account_id = x.account) AS recorded
    FROM named x JOIN open_workspace o ON o.id::text = x.org
)
SELECT s.n, s.source,
       count(DISTINCT (j.org, j.account)) FILTER (WHERE j.well_formed) AS ids,
       count(DISTINCT (j.org, j.account)) FILTER (WHERE j.well_formed AND NOT j.recorded) AS not_recorded,
       count(DISTINCT j.org) FILTER (WHERE j.well_formed AND NOT j.recorded) AS workspaces,
       count(*) FILTER (WHERE NOT j.well_formed) AS malformed,
       CASE WHEN current_setting('is_superuser') = 'on'
             AND bool_and((s.n > 12 OR count(*) FILTER (WHERE j.well_formed AND NOT j.recorded) = 0)
                      AND (s.n > 2 OR count(*) FILTER (WHERE NOT j.well_formed) = 0)) OVER ()
            THEN 'PASS' ELSE 'FAIL' END AS verdict
  FROM sources s LEFT JOIN judged j ON j.n = s.n
 GROUP BY s.n, s.source ORDER BY s.n;
ROLLBACK;
