/**
 * AWS Resource Explorer — generic inventory/discovery layer (Phase 2B).
 *
 * Replaces the old Describe*-based discovery for resource types that aren't
 * deep-monitored (see DEEP_MONITORED_CFN_TYPES below). Resource Explorer's
 * Search only returns {arn, type, region, service, tags} — no per-resource
 * config (encryption, public access, capacity, etc.) — so generically
 * discovered resources carry thinner metadata than the old Describe*-based
 * rows did. That's an accepted tradeoff of this architecture, not a bug.
 *
 * This service never throws: `search()` returns a discriminated union so
 * callers can tell "confirmed nothing found" apart from "the query itself
 * failed" — that distinction is what the conservative reconciliation state
 * machine (resourceReconciliation.service.ts) depends on.
 */
import { failedSourceStatus, type SourceStatus } from './source-outcome';
import { GetDefaultViewCommand, GetIndexCommand, ResourceExplorer2Client, SearchCommand, Resource as REResource } from '@aws-sdk/client-resource-explorer-2';
import { ResourceType, TagsState } from '../types/aws-resources.types';
import { listAllPages } from '../utils/awsCallPolicy';
import { awsErrorForLog } from '../utils/aws-error-log';

/**
 * Resource types whose deep CloudWatch monitoring (see cloudwatch.service.ts's
 * resourceTypeRegistry) depends on rich fields — status, instance/engine
 * metadata — that only the original Describe*-based discovery populates.
 * Resource Explorer results for these types are used for presence/reconciliation
 * only; they are never upserted as inventory rows by this service.
 */
export const DEEP_MONITORED_CFN_TYPES: Partial<Record<string, ResourceType>> = {
  'AWS::EC2::Instance': 'ec2',
  'AWS::RDS::DBInstance': 'rds',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'load-balancer',
  'AWS::Lambda::Function': 'lambda',
};

/**
 * Resource types with their OWN dedicated Describe*-/List*-based discovery method
 * (like DEEP_MONITORED_CFN_TYPES, but for coverage/fidelity reasons rather than
 * CloudWatch monitoring needs) — Resource Explorer results for these types are
 * used for presence/reconciliation only, never upserted generically:
 *
 * - S3: `ListBuckets` is account-wide and region-independent; Resource Explorer's
 *   Search is scoped to a single region's LOCAL index (no aggregator index exists
 *   — see aws_resource_explorer_phase0_findings memory), so a generic search from
 *   the org's configured region would miss buckets physically located elsewhere.
 *   `discoverS3Buckets` also fetches real encryption/public-access state via the
 *   S3 API directly, which Resource Explorer's {arn, type, region, tags} shape
 *   can't provide.
 * - CloudFront: live-verified (via a truly-global IAM resource appearing only in
 *   the us-east-1 index and nowhere else) that Resource Explorer indexes
 *   global-service resources exclusively through the us-east-1 index, regardless
 *   of which region's index is searched. `discoverCloudFrontDistributions`
 *   force-pins its client to us-east-1 for exactly this reason; a generic search
 *   scoped to the org's configured region would silently return zero CloudFront
 *   distributions for any org whose region isn't us-east-1.
 */
export const OWN_DISCOVERY_CFN_TYPES: Partial<Record<string, ResourceType>> = {
  'AWS::S3::Bucket': 's3',
  'AWS::CloudFront::Distribution': 'cloudfront',
};

/**
 * Resource types this service treats as "generic inventory" — populated
 * directly from Resource Explorer Search results. Keyed by CfnResourceType,
 * the most stable identifier Resource Explorer returns (live-verified against
 * test account 123456789012: AWS::EC2::VPC and AWS::SNS::Topic matched exactly
 * this format; other entries here follow the same documented AWS::Service::Type
 * convention but weren't all present in that account to verify live).
 *
 * S3 and CloudFront are deliberately NOT here — see OWN_DISCOVERY_CFN_TYPES.
 *
 * AWS::RDS::DBCluster maps to 'aurora' as a best-effort approximation —
 * Resource Explorer doesn't surface engine family, so a non-Aurora Multi-AZ
 * RDS cluster (rare) would also land here. The old discoverAuroraClusters
 * Describe*-based method could filter on Engine; this can't.
 */
export const GENERIC_CFN_TYPE_MAP: Record<string, ResourceType> = {
  'AWS::ECS::Service': 'ecs',
  'AWS::EC2::VPC': 'vpc',
  'AWS::EKS::Cluster': 'eks',
  'AWS::DynamoDB::Table': 'dynamodb',
  'AWS::ApiGateway::RestApi': 'api-gateway',
  'AWS::ElastiCache::CacheCluster': 'elasticache',
  'AWS::RDS::DBCluster': 'aurora',
  'AWS::SQS::Queue': 'sqs',
  'AWS::SNS::Topic': 'sns',
};

export const GENERIC_RESOURCE_TYPES: ResourceType[] = Array.from(new Set(Object.values(GENERIC_CFN_TYPE_MAP)));

/**
 * Resource Explorer's own type for an EKS cluster (its documented `service:type` form).
 * EKS health truth R4: only `AWS::EKS::Cluster` was ever matched, and whether AWS fills
 * CfnResourceType for an EKS cluster is unverified (P-2 / FD-10 sandbox checklist). A
 * result whose CfnResourceType names no type this service knows, but whose ResourceType is
 * exactly this value, is an EKS cluster too. Only this one value: never another `eks:*`
 * type (node groups, add-ons, ...), and never a result whose CfnResourceType names another
 * known type, so no other type's matching changes.
 */
export const EKS_CLUSTER_RE_RESOURCE_TYPE = 'eks:cluster';

function eksClusterFallbackOf(resource: REResource): ResourceType | undefined {
  return resource.ResourceType === EKS_CLUSTER_RE_RESOURCE_TYPE ? 'eks' : undefined;
}

/**
 * Every resource type the single-region Resource Explorer Search pass is a valid
 * presence signal for: the deep-monitored types (their own discovery supplies content,
 * RE only supplies presence) plus the generic types (RE supplies both). Deliberately
 * excludes S3 and CloudFront, which get their own independent reconcile() calls in
 * awsResourceDiscovery.ts using their own dedicated discovery's ARN list instead —
 * see OWN_DISCOVERY_CFN_TYPES.
 */
export const RE_RECONCILED_TYPES: ResourceType[] = [
  ...Object.values(DEEP_MONITORED_CFN_TYPES) as ResourceType[],
  ...GENERIC_RESOURCE_TYPES,
];

export interface NormalizedResourceEntry {
  arn: string;
  resourceType: ResourceType;
  region: string;
  service: string | undefined;
  tags: Record<string, string>;
  /** 'unavailable' when the result carried no tags property: the tags are then unknown, not empty. */
  tagsState: TagsState;
}

/**
 * The most results one Search returns, however many pages it spans ("The operation can
 * return only the first 1,000 results", SearchInput.QueryString in the SDK's model docs).
 * A result that reaches it may have been cut off.
 */
export const SEARCH_RESULT_LIMIT = 1000;

/**
 * `complete: false` means the search succeeded but may not hold every matching resource:
 * AWS reported its count as not exhaustive (Count.Complete false), or the result reached
 * SEARCH_RESULT_LIMIT, or the search stopped at listAllPages' page limit. Its resources are real, but a resource missing from it is not
 * evidence of absence, so it must never drive reconciliation.
 */
export type SearchResult =
  | { success: true; resources: REResource[]; complete: boolean }
  | {
      success: false;
      error: string;
      /** The AWS error, classified as a scan source outcome (source-outcome.ts); AWS connect PR D1. */
      status: SourceStatus;
      /** The error itself, for a multi-region scan's reason code (region-run.ts). Never stored; logged only through awsErrorForLog. */
      cause?: unknown;
    };

/**
 * Whether a region has a Resource Explorer index a Search may use (multi-region PR 1,
 * A5). Asked with GetIndex before every Search, because a Search in a region with no
 * index can make AWS create one in the customer's account ("Resource Explorer
 * automatically creates user-owned indexes when users with appropriate permissions
 * perform search operations in a Region", AWS Resource Explorer User Guide, Enabling
 * cross-Region search). DevControl is read-only: it never creates an index.
 *
 *   indexed      the region's index is ACTIVE or UPDATING: Search may run
 *   not_indexed  no index (ResourceNotFoundException), or one being created or
 *                deleted: no Search; the generic types are not listed here this scan
 *   failed       GetIndex itself failed (refused, throttled, timed out...): no
 *                Search, recorded as a failure of the Resource Explorer source
 */
export type IndexState =
  | { state: 'indexed'; type: string | undefined }
  | { state: 'not_indexed' }
  | { state: 'failed'; error: unknown; status: SourceStatus };

const USABLE_INDEX_STATES = new Set(['ACTIVE', 'UPDATING']);

/** Whether GetIndex's State lets a Search use the index (ACTIVE or UPDATING). Shared with the Connect probe. */
export function isUsableIndexState(state: unknown): boolean {
  return typeof state === 'string' && USABLE_INDEX_STATES.has(state);
}

/**
 * The region's default view (region-access PR 1), asked with GetDefaultView after GetIndex
 * says the region has a usable index. Search is always sent WITH this view's ARN: a Search
 * without a ViewArn makes AWS authorize it against no view, and the role's Search grant
 * (view/* ARNs only) then cannot match, so AWS refuses it with a 403 that looks exactly
 * like a real refusal (region-access stage-a.md, Addendum 1).
 *
 *   view     GetDefaultView answered with a ViewArn: Search with it
 *   no_view  GetDefaultView answered, with no ViewArn: the region has no default view;
 *            no Search (the existing "no default view" warning)
 *   failed   GetDefaultView itself failed: classified like any failed call
 *            (failedSourceStatus); never read as "no view"
 */
export type DefaultViewState =
  | { state: 'view'; viewArn: string }
  | { state: 'no_view' }
  | { state: 'failed'; error: unknown; status: SourceStatus };

/** The Resource Explorer calls a scan makes, for its diagnostics (region-log-context.ts sourceDiagnostic). */
export type ResourceExplorerOperation = 'GetIndex' | 'GetDefaultView' | 'Search';

/**
 * Whether a Search failure is AWS's "no default view" answer (multi-region PR 1, review
 * M-3): 401 UnauthorizedException. With no ViewArn, Search uses the region's default
 * view; when the region has none, or the caller cannot use it, AWS answers 401
 * (AWS Resource Explorer API Reference, Search). Not an AccessDenied (403).
 *
 * Region-access PR 1: every Search now names its view, and a region with no default view
 * is found by GetDefaultView before any Search. This stays as a fallback for a 401 on a
 * Search with a view (the view could not be used). A 403 is never read as "no view".
 */
export function isNoDefaultView(error: unknown): boolean {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null | undefined;
  return e?.name === 'UnauthorizedException' || e?.$metadata?.httpStatusCode === 401;
}

export interface NormalizedSearchResult {
  /** Every ARN Resource Explorer returned, deep-monitored and generic alike — the presence
   * signal reconciliation needs to decide what's still there vs. missing. */
  allArns: Set<string>;
  /** Only the types this service treats as generic inventory, normalized for upserting. */
  genericEntries: NormalizedResourceEntry[];
}

export class ResourceExplorerService {
  /** Whether `region` (the client's) has an index a Search may use. Never throws; never creates anything. */
  async indexState(client: ResourceExplorer2Client): Promise<IndexState> {
    try {
      const index = await client.send(new GetIndexCommand({}));
      return isUsableIndexState(index.State) ? { state: 'indexed', type: index.Type } : { state: 'not_indexed' };
    } catch (error: unknown) {
      if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') return { state: 'not_indexed' };
      return { state: 'failed', error, status: failedSourceStatus(error) };
    }
  }

  /**
   * The region's (the client's) default view (DefaultViewState). Asked only once GetIndex
   * says the region has a usable index. Never throws; never creates anything: a region
   * with no default view is reported, never given one.
   */
  async defaultView(client: ResourceExplorer2Client): Promise<DefaultViewState> {
    try {
      const answer = await client.send(new GetDefaultViewCommand({}));
      const viewArn = answer?.ViewArn;
      return typeof viewArn === 'string' && viewArn.length > 0 ? { state: 'view', viewArn } : { state: 'no_view' };
    } catch (error: unknown) {
      return { state: 'failed', error, status: failedSourceStatus(error) };
    }
  }

  /**
   * Searches the connected account's Resource Explorer index for the given region,
   * through `viewArn` (the region's default view, from defaultView()). The view is
   * always passed explicitly: never a Search without a ViewArn (region-access PR 1).
   * Never throws — a failed/errored call (throttling, permission error, network
   * failure, a failure partway through pagination, etc.)
   * comes back as `{ success: false }` so callers never mistake "the query broke"
   * for "the query succeeded and found nothing." A successful search that may have
   * been cut off comes back with `complete: false` (see SearchResult).
   */
  async search(client: ResourceExplorer2Client, region: string, viewArn: string): Promise<SearchResult> {
    try {
      let countIncomplete = false;
      const listing = await listAllPages('Resource Explorer: Search', async (token) => {
        const page = await client.send(new SearchCommand({ ViewArn: viewArn, QueryString: '', NextToken: token }));
        if (page.Count?.Complete === false) countIncomplete = true;
        return { items: page.Resources || [], nextToken: page.NextToken };
      });
      const resources: REResource[] = listing.items;
      const complete = listing.complete && !countIncomplete && resources.length < SEARCH_RESULT_LIMIT;
      if (!complete) {
        console.error(
          `[ResourceExplorer] Search in region ${region} may be truncated ` +
            `(${resources.length} results, count ${countIncomplete ? 'not exhaustive' : 'at the result limit'})`
        );
      }
      return { success: true, resources, complete };
    } catch (error: any) {
      console.error(`[ResourceExplorer] Search failed for region ${region}:`, awsErrorForLog(error));
      return { success: false, error: error.message || 'Unknown Resource Explorer error', status: failedSourceStatus(error), cause: error };
    }
  }

  /**
   * Normalizes raw Search results into the full ARN presence set (for reconciliation)
   * and the subset of generic-inventory entries (for upserting into aws_resources).
   *
   * Only the results whose own region is `region` (the region searched) are kept
   * (multi-region PR 1, A4). A region whose index is the account's aggregator also
   * returns other regions' resources; those are listed and reconciled only by their
   * own region's search, and only when that search was complete. Before PR 1 they
   * were stored here at their own region and never reconciled at all. A result with
   * no Region is taken to be in the region searched.
   */
  normalize(resources: REResource[], region: string): NormalizedSearchResult {
    const allArns = new Set<string>();
    const genericEntries: NormalizedResourceEntry[] = [];
    const eksClusterArns = new Set<string>();

    for (const resource of resources) {
      if (!resource.Arn) continue;
      if ((resource.Region || region) !== region) continue;
      allArns.add(resource.Arn);

      const cfnType = resource.CfnResourceType;
      if (cfnType && (DEEP_MONITORED_CFN_TYPES[cfnType] || OWN_DISCOVERY_CFN_TYPES[cfnType])) continue;

      const resourceType = (cfnType ? GENERIC_CFN_TYPE_MAP[cfnType] : undefined) ?? eksClusterFallbackOf(resource);
      if (!resourceType) continue;

      // An EKS cluster is recorded once per ARN, whichever field matched it and however
      // often the search returned it (R4). Every other type is recorded as before.
      if (resourceType === 'eks') {
        if (eksClusterArns.has(resource.Arn)) continue;
        eksClusterArns.add(resource.Arn);
      }

      const tags = this.extractTags(resource);
      genericEntries.push({
        arn: resource.Arn,
        resourceType,
        region,
        service: resource.Service,
        tags: tags ?? {},
        tagsState: tags ? 'observed' : 'unavailable',
      });
    }

    return { allArns, genericEntries };
  }

  /**
   * Resource Explorer inlines tags as a Properties entry named "tags" (lowercase,
   * live-verified) whose Data is an array of {Key, Value} pairs — the same shape
   * DescribeTags-family calls return elsewhere in this codebase.
   *
   * Returns null when the result carries no such property (or one that is not a
   * list): the tags were not reported, which is not the same as there being none.
   * An empty list is a resource with no tags.
   */
  private extractTags(resource: REResource): Record<string, string> | null {
    const tagsProperty = (resource.Properties || []).find((p) => p.Name === 'tags');
    const data = tagsProperty?.Data;
    if (!Array.isArray(data)) return null;

    return data.reduce((acc: Record<string, string>, tag: any) => {
      if (tag?.Key && tag?.Value) acc[tag.Key] = tag.Value;
      return acc;
    }, {});
  }

  /**
   * Derives a stable resource_id from an ARN: everything after the last '/' or
   * ':', whichever is further right. Matches the id every existing per-type
   * discovery method already extracted (bucket name, cluster id, function name,
   * etc.) without needing a per-type parser.
   */
  extractResourceId(arn: string): string {
    const lastSlash = arn.lastIndexOf('/');
    const lastColon = arn.lastIndexOf(':');
    const idx = Math.max(lastSlash, lastColon);
    return idx >= 0 ? arn.slice(idx + 1) : arn;
  }
}
