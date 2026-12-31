-- PR-P2b: how many AWS connections are "failing" or "lost", and how many of those may be wrong.
-- READ ONLY. Prints counts and days only: no name, ID, ARN or account number.
--
-- Run as a role that can read every organization's rows (postgres), in a session started with
-- PGOPTIONS='-c default_transaction_read_only=on'. aws_connection_checks has FORCED row security,
-- so the app's own role would see 0 rows without an error: the first block stops that.
--
-- Before PR-P2b, a clock error or an answer DevControl didn't recognize was stored as the role's
-- failure ('role_error'). The row keeps only its LAST attempt, and a throttled or otherwise
-- temporary attempt replaces that value without changing the status, so both are at risk:
--   at_risk_role_error     the last attempt is the mixed class itself
--   at_risk_cause_hidden   a later temporary attempt hides what set the status
-- at_risk is their sum. It is the most that can be wrong, not a proven number: a real refusal
-- hidden by a throttled attempt, or a role ARN AWS rejected, is in it too.
BEGIN TRANSACTION READ ONLY;
SET LOCAL default_transaction_read_only = on;
SET LOCAL statement_timeout = '15s';
DO $$ BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'This role cannot see every row (row security). Run it as postgres; any count here would be wrong.';
  END IF;
END $$;

-- 1. Connections by status now.
SELECT connection_status, health,
       count(*)                                                AS connections,
       min(set_at)::date                                       AS set_first_day,
       max(set_at)::date                                       AS set_last_day,
       count(*) FILTER (WHERE cause IN ('role_error', 'hidden')) AS at_risk,
       count(*) FILTER (WHERE cause = 'role_error')            AS at_risk_role_error,
       count(*) FILTER (WHERE cause = 'hidden')                AS at_risk_cause_hidden,
       count(*) FILTER (WHERE cause = 'refused_after_others')  AS refused_earlier_causes_unknown,
       count(*) FILTER (WHERE cause = 'refused_once')          AS refused_once,
       count(*) FILTER (WHERE cause = 'classified')            AS classified_by_this_release,
       max(failures)                                           AS most_failures_in_a_row
  FROM (SELECT COALESCE(a.status, '(none)') AS connection_status,
               COALESCE(k.health_state, 'not checked') AS health,
               CASE k.health_state WHEN 'failing' THEN k.failing_since WHEN 'lost' THEN k.lost_at WHEN 'ok' THEN k.last_ok_at END AS set_at,
               k.consecutive_role_failures AS failures,
               CASE WHEN k.health_state IS NULL OR k.health_state = 'ok' THEN NULL
                    WHEN k.scan_sources ? 'classified_role_failures' THEN 'classified'
                    WHEN k.last_attempt_result = 'role_error' THEN 'role_error'
                    WHEN k.last_attempt_result IN ('role_refused', 'role_not_found') THEN
                      CASE WHEN k.consecutive_role_failures > 1 THEN 'refused_after_others' ELSE 'refused_once' END
                    ELSE 'hidden' END AS cause
          FROM aws_accounts a LEFT JOIN aws_connection_checks k ON k.aws_account_id = a.id) t
 GROUP BY 1, 2 ORDER BY 1, 2;

-- 2. Days on which connections that are failing or lost now became so.
SELECT day::date AS day, count(*) FILTER (WHERE what = 'failing') AS became_failing, count(*) FILTER (WHERE what = 'lost') AS became_lost
  FROM (SELECT failing_since AS day, 'failing' AS what FROM aws_connection_checks WHERE failing_since IS NOT NULL
        UNION ALL SELECT lost_at, 'lost' FROM aws_connection_checks WHERE lost_at IS NOT NULL) t
 GROUP BY 1 ORDER BY 1;
ROLLBACK;
