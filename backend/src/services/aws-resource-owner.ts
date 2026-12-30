/**
 * Which AWS account a Resource Explorer result belongs to (M8 V1-B, D2 and D3).
 *
 * An organization's or a shared Resource Explorer view returns other accounts'
 * resources too, and a role that can read one can list them all. The owner is what
 * AWS states in a field made for it, and nothing else: the result's OwningAccountId,
 * or the account field of its ARN. Never twelve digits found in a name, a tag or any
 * other text.
 *
 *   own      this account's: stored, and present for the reconcile
 *   foreign  AWS names another account: not stored, and not present, so it never
 *            keeps alive a stored resource of this account whose ARN differs only by
 *            account (resourceReconciliation.service.ts matches on any account)
 *   unknown  AWS names no owner, or its two fields disagree: present, so it never
 *            makes a stored resource look deleted, and stored only while the workspace
 *            has one account (the single-account fallback, today's behaviour)
 */
import type { Resource as REResource } from '@aws-sdk/client-resource-explorer-2';

export type ResourceOwner = 'own' | 'foreign' | 'unknown';

/** AWS's partitions. An ARN of any other shape is not one this service recognises. */
const PARTITIONS = '(?:aws|aws-cn|aws-us-gov|aws-iso|aws-iso-b|aws-iso-e|aws-iso-f|aws-eusc)';
const ARN = new RegExp(`^arn:${PARTITIONS}:[a-z0-9-]+:[a-z0-9-]*:([0-9]{12}):\\S`);
const ACCOUNT_ID = /^[0-9]{12}$/;

/** The account field of a valid AWS ARN; null when the ARN is not one, or its account field is empty (S3, API Gateway). */
export function accountOfArn(arn: string | undefined): string | null {
  return ARN.exec(arn ?? '')?.[1] ?? null;
}

/** Counts only: never an account ID or an ARN. */
export interface OwnerCounts {
  /** The searched region's results, before any was left out. */
  returned: number;
  own: number;
  foreign: number;
  /** Of `own` and `foreign`: named by the ARN alone, with no OwningAccountId. */
  ownerFromArn: number;
  /** No owner named (`conflicting` included). */
  unknown: number;
  /** OwningAccountId and the ARN name different accounts. */
  conflicting: number;
}

export interface OwnedResources {
  own: REResource[];
  unknown: REResource[];
  counts: OwnerCounts;
}

/**
 * The region's own results, by owner. Results of other regions (an aggregator index
 * returns them) are each region's own search's to count, as in
 * ResourceExplorerService.normalize().
 */
export function byOwner(resources: readonly REResource[], region: string, awsAccountId: string): OwnedResources {
  const result: OwnedResources = {
    own: [], unknown: [],
    counts: { returned: 0, own: 0, foreign: 0, ownerFromArn: 0, unknown: 0, conflicting: 0 },
  };
  const { counts } = result;
  for (const resource of resources) {
    if (!resource.Arn || (resource.Region || region) !== region) continue;
    counts.returned++;
    const stated = ACCOUNT_ID.test(resource.OwningAccountId ?? '') ? resource.OwningAccountId! : null;
    const inArn = accountOfArn(resource.Arn);
    const conflicting = stated !== null && inArn !== null && stated !== inArn;
    const owner = conflicting ? null : stated ?? inArn;
    if (conflicting) counts.conflicting++;
    if (owner === null) {
      counts.unknown++;
      result.unknown.push(resource);
      continue;
    }
    if (stated === null) counts.ownerFromArn++;
    if (owner === awsAccountId) {
      counts.own++;
      result.own.push(resource);
    } else {
      counts.foreign++;
    }
  }
  return result;
}
