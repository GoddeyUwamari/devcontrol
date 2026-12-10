/**
 * What a discovery job row may say outside the backend (multi-region PR-3, condition 1).
 *
 * GET /api/aws-resources/discovery/jobs used to return `SELECT *`: every column of
 * resource_discovery_jobs, including any column added later. PR-3 adds two columns that
 * must never reach a workspace member: `aws_account_id` (the full 12-digit AWS account ID,
 * MA-D12) and `region_history` (staff measurement, D16). The response is now built from
 * this allowlist only, whatever the query returns: a column is public only when it is named here.
 *
 * The fields are exactly the frontend's DiscoveryJob (lib/services/aws-resources.service.ts).
 */
export const DISCOVERY_JOB_PUBLIC_FIELDS = [
  'id',
  'organization_id',
  'status',
  'resources_discovered',
  'resources_updated',
  'resources_deleted',
  'regions',
  'resource_types',
  'error_message',
  'warnings',
  'started_at',
  'completed_at',
  'created_at',
  'compliance_scan_completed',
  'cost_analysis_completed',
] as const;

export type DiscoveryJobPublicField = (typeof DISCOVERY_JOB_PUBLIC_FIELDS)[number];
// Values are as pg returns them (the rows were untyped before this allowlist).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PublicDiscoveryJob = { [K in DiscoveryJobPublicField]: any };

/**
 * The columns the job readers select: the public fields, with `warnings` read through
 * to_jsonb so a database without that column (before multi-region M3) still answers
 * (it reads NULL). The table must be aliased `j`.
 */
export const DISCOVERY_JOB_PUBLIC_SELECT = DISCOVERY_JOB_PUBLIC_FIELDS.map((field) =>
  field === 'warnings' ? `to_jsonb(j) -> 'warnings' AS warnings` : `j.${field}`
).join(', ');

/** `row` reduced to the public fields: every other key is dropped, a missing one is null. */
export function toPublicDiscoveryJob(row: Record<string, unknown>): PublicDiscoveryJob {
  const job = {} as PublicDiscoveryJob;
  for (const field of DISCOVERY_JOB_PUBLIC_FIELDS) job[field] = row[field] ?? null;
  return job;
}
