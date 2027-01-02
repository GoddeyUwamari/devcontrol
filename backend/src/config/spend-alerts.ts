/**
 * Spend alerts (Alerts PR 1): the recording switch.
 *
 * SPEND_ALERT_RECORDING_ENABLED is on only when it is exactly "true". Default
 * OFF. While it is off nothing reads or writes the spend_alert* tables (admin
 * migration 202701071200), so the release runs unchanged whether or not that
 * migration has been applied. With it on and the tables missing, a pass logs one
 * line and records nothing.
 *
 * It is separate from COST_ANOMALY_DETECTION_ENABLED, so recording can stop while
 * detection goes on; without detection there is nothing to record. Read per call,
 * never at module load.
 */
export const SPEND_ALERT_RECORDING_ENABLED_ENV = 'SPEND_ALERT_RECORDING_ENABLED';

export function spendAlertRecordingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SPEND_ALERT_RECORDING_ENABLED_ENV] === 'true';
}

/**
 * How far back a pass looks for a closed alert to reopen. Detection reads a 90-day
 * trend and re-evaluates only the latest finished days in it, so it never revises,
 * withdraws or re-qualifies an older day.
 */
export const FINDING_CAN_CHANGE_DAYS = 90;
