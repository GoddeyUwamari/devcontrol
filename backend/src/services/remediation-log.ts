/**
 * What a remediation workflow's execution log may show (PR-P2; founder decision D3,
 * safeguard 3). The same for every role, owners included.
 *
 * A log is free text, and before PR-P2 a failure put AWS's own message in it, over
 * as many lines as AWS wrote. So a line is shown only when the whole of it is one
 * DevControl writes (or wrote: every line in the file's git history is listed). Every
 * other line is left out, so a multi-line error goes with all its continuation
 * lines, and the log then ends by saying so with a reference. The stored log is
 * never changed.
 */
import { hiddenDetailsLine } from '../config/public-error-messages';
import { ERROR_REFERENCE_PATTERN, parseStoredError, publicErrorText, reportStoredRow } from './error-reference';
import { FIXED_LOG_REFUSALS } from './remediation.service';
import { STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE } from './stop-instance-eligibility';

const STAMPED = /^(\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]) (.+)$/;
const ACTOR = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const awsId = (prefix: string) => `${prefix}-[0-9a-f]{8,17}`;
const [INSTANCE, VOLUME, SNAPSHOT, ADDRESS] = ['i', 'vol', 'snap', 'eipalloc'].map(awsId);
const INSTANCE_TYPE = '[a-z0-9-]{2,20}\\.[a-z0-9-]{2,20}';
const DB_CLASS = 'db\\.[a-z0-9-]{2,20}\\.[a-z0-9-]{2,20}';
const DB_NAME = '[A-Za-z][A-Za-z0-9-]{0,62}';
const BUCKET = '[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]';

/** Every line the service writes or has written that carries no error text. Each must match in full. */
const KNOWN_LINES: readonly RegExp[] = [
  `(?:Execution started|Rollback initiated) by ${ACTOR}`,
  'AWS credentials obtained via STS AssumeRole',
  'Execution completed successfully',
  `Instance ${INSTANCE} start command issued`,
  `Creating pre-stop snapshot of root volume ${VOLUME}\\.\\.\\.`,
  `Snapshot created: ${SNAPSHOT} \\(rollback available\\)`,
  `StopInstances command issued for ${INSTANCE}`,
  `Stopping ${INSTANCE} before resize\\.\\.\\.`,
  `Changing instance type to ${INSTANCE_TYPE}\\.\\.\\.`,
  `Starting ${INSTANCE} with new instance type\\.\\.\\.`,
  `Instance ${INSTANCE} restarted as ${INSTANCE_TYPE}`,
  `Deleting snapshot ${SNAPSHOT}\\.\\.\\.`,
  `Snapshot ${SNAPSHOT} deleted successfully`,
  `Creating pre-deletion snapshot of ${VOLUME}\\.\\.\\.`,
  `Rollback snapshot created: ${SNAPSHOT}`,
  `Deleting volume ${VOLUME}\\.\\.\\.`,
  `Volume ${VOLUME} deleted successfully`,
  `Rollback: snapshot ${SNAPSHOT} is available in AWS\\. Restore by creating a new volume from this snapshot via the AWS Console\\.`,
  `Applying lifecycle policy to bucket ${BUCKET}\\.\\.\\.`,
  'Lifecycle policy applied: Glacier transition at 90 days, expiration at 365 days',
  `Modifying RDS instance ${DB_NAME} to ${DB_CLASS}\\.\\.\\.`,
  `RDS modification queued for ${DB_NAME} → ${DB_CLASS} \\(applies at next maintenance window\\)`,
  `Releasing Elastic IP allocation ${ADDRESS}\\.\\.\\.`,
  `Elastic IP ${ADDRESS} released successfully`,
].map((line) => new RegExp(`^${line}$`));

/** A failure as the service stores it: what failed, then "<code> <reference>" in brackets. */
const FAILURE = new RegExp(`^(ERROR|Rollback ERROR|Warning: could not create rollback snapshot|Snapshot creation failed) \\[([a-z_]+ ${ERROR_REFERENCE_PATTERN})\\]$`);

/** The first line of a workflow that has only just started; the one line written without a time. */
const STARTING_LINE = '[Starting execution...]';

/** One stored line as it is shown, or null when it isn't one DevControl writes. */
function shownLine(line: string): string | null {
  if (line === STARTING_LINE) return line;
  const [, time, text] = STAMPED.exec(line) ?? [];
  if (text === undefined) return null;
  if (KNOWN_LINES.some((known) => known.test(text))) return line;
  const failure = FAILURE.exec(text);
  const error = failure && parseStoredError(failure[2]);
  if (failure && error) return `${time} ${failure[1]}: ${publicErrorText(error)}`;
  const refusal = /^(?:ERROR|Not executed): (.+)$/.exec(text)?.[1];
  return refusal !== undefined && (FIXED_LOG_REFUSALS.has(refusal) || refusal === STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE) ? line : null;
}

/** A stored execution log as anyone may read it. */
export function executionLogForReading(log: string, workflowId: string): string {
  const stored = log.split(/\r\n|[\n\r\u2028\u2029]/).filter((line) => line.trim() !== '');
  const shown = stored.map(shownLine).filter((line): line is string => line !== null);
  const hidden = stored.length - shown.length;
  if (hidden === 0) return shown.join('\n');
  const { reference } = reportStoredRow('remediation.execution_log', workflowId, 'unspecified', 'stored lines withheld', { lines: hidden });
  return [...shown, hiddenDetailsLine(reference)].join('\n');
}

/** A workflow as an API answer returns it. Every route that answers with one uses this. */
export function publicWorkflow<T extends { id: string; execution_log?: string | null }>(workflow: T): T {
  return workflow?.execution_log ? { ...workflow, execution_log: executionLogForReading(workflow.execution_log, workflow.id) } : workflow;
}
