/**
 * The Operational Health page's copy (NEXT_PUBLIC_OBSERVABILITY_V2). Strings
 * built from data live in operationalHealthModel.ts.
 */
import type { MonitoringRange } from './observabilityTypes'
import { REGION_COVERAGE_HREF, REGION_COVERAGE_LINK } from '../../../services/servicesTruth'

export const PAGE_COPY = {
  title: 'Operational Health',
  subtitle: "Which resources are healthy, which need attention, and what we can't see yet.",
  refresh: 'Refresh',
  openCloudWatch: 'Open in CloudWatch ↗',
  rangeNote: 'The range applies to metric checks. Status checks and alarms show the current state.',
  retry: 'Retry',
  unavailable: '—',
  notAvailable: 'Not available',

  tileChecks: 'Resource checks',
  tileTelemetry: 'Telemetry coverage',
  tileAlarms: 'CloudWatch alarms',
  tileRegion: 'Region',
  checksCaption: 'Resources that have checks, by their latest result',
  checksError: "Couldn't load checks.",
  alarmsError: 'Couldn\'t read CloudWatch alarms. The banner can\'t say "no alarms".',
  inAlarm: 'in ALARM',
  configured: 'configured',
  viewAlarms: 'View alarms in CloudWatch ↗',
  // PR 3d-2 (D9): the tile's own region (the server's value, never a literal) named as the home region.
  // EKS health truth (board 0 row 10, locked Dec 8): EKS clusters in other regions are checked and listed (backend R6).
  // Curly apostrophe (founder, Dec 9: all new copy).
  regionCaption: (region: string) =>
    `This page checks your home region, ${region}. EKS clusters in other regions are checked and listed, but not counted. Other resources in other regions aren’t checked here yet.`,
  // Multi-region PR-5a (board 0 row 2, FD-6/FD-D): for EVERY workspace where multi-region is effectively OFF
  // (multi_region_effective false); never names the switch.
  regionCaptionOff: (region: string) => `This page checks your home region, ${region}. Resources in other regions aren’t checked right now.`,
  // With no region to name (loading, or it couldn't be read), the caption is unchanged.
  regionCaptionNoRegion: "This page checks one AWS region. Resources in other regions aren't checked yet.",
  regionCoverage: REGION_COVERAGE_LINK,
  regionCoverageHref: REGION_COVERAGE_HREF,
  noneMeasured: 'None measured yet',

  byTypeTitle: 'By resource type',
  byTypeCaption: 'Each type is measured with the metric AWS provides for it',

  monitorTitle: 'What we monitor',
  monitorIntro: 'Every check DevControl runs, and whether your account has that resource type.',
  /**
   * The legend's three chips (founder-approved tidy mock): the chip text, then what it means. The grey chip's meaning
   * fits every state it marks, "None running" and "Not counted here" too (founder ruling Dec 9, review RN-4).
   */
  monitorLegend: [
    { kind: 'monitored', chip: 'Monitored', meaning: 'checked now' },
    { kind: 'none', chip: 'None found', meaning: 'Nothing to count here' },
    { kind: 'not_measured', chip: 'Not measured yet', meaning: "DevControl doesn't check this yet" },
  ],
  /** PR3: the fourth legend entry, shown only while no AWS account is connected. */
  monitorLegendNeedsAws: { kind: 'needs_aws', chip: 'Needs AWS', meaning: 'connect AWS to check' },
  monitorLegendLabel: 'Status key',
  planNote:
    "On the Visibility plan, discovery covers EC2, EBS, RDS and S3 only. Lambda, load balancers, ECS, EKS, DynamoDB, CloudFront and Aurora aren't discovered.",
  setUpSlos: 'Set up SLOs →',
  rangeGroup: 'Time range',
  /** Shown once before the ranges from md ("Last 5m · 15m · …"), and before each range on a phone. */
  rangeLead: 'Last',

  /** The green banner's coverage boundary, from fleet_summary (measured of count); the S3 clause only when S3 resources exist. */
  coverage: (measured: number, total: number, hasS3: boolean) =>
    `${measured.toLocaleString()} of ${total.toLocaleString()} ${total === 1 ? 'resource has' : 'resources have'} health checks${hasS3 ? '; S3 buckets have no health metric' : ''}.`,

  sloReport: 'SLO report →',
  auditLogs: 'Audit logs →',
  costs: 'Costs →',
  serviceStatus: 'DevControl service status ↗',
} as const

export const PAGE_HREF = {
  connectAws: '/connect-aws',
  sloReport: '/monitoring/slos',
  auditLogs: '/audit-logs',
  costs: '/costs',
  serviceStatus: '/status',
} as const

export const RANGES: MonitoringRange[] = ['5m', '15m', '1h', '3h', '24h', '7d']
/** Each range button's accessible name, at every width (as the shared TimeRangeSelector's button text). */
export const rangeLabel = (range: MonitoringRange) => `Last ${range}`
export const DEFAULT_RANGE: MonitoringRange = '1h'

/** The console for the region the page checks; never a guessed default region. */
export const cloudWatchHref = (region: string) => `https://console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(region)}`
export const alarmsHref = (region: string) => `${cloudWatchHref(region)}#alarmsV2:`

/** Display names, the "By resource type" order, and the signals each check reads (backend capability registry, OB3). */
export const TYPE_ORDER = ['ec2', 'load-balancer', 'rds', 'lambda', 'dynamodb', 'ecs', 'eks', 'ebs', 'cloudfront', 'aurora', 'api-gateway', 's3']

export const TYPE_LABEL: Record<string, string> = {
  ec2: 'EC2',
  'load-balancer': 'Load balancers',
  rds: 'RDS',
  lambda: 'Lambda',
  dynamodb: 'DynamoDB',
  ecs: 'ECS',
  eks: 'EKS',
  ebs: 'EBS',
  cloudfront: 'CloudFront',
  aurora: 'Aurora',
  'api-gateway': 'API Gateway',
  s3: 'S3',
}

/** For "No <plural> found". */
export const TYPE_PLURAL: Record<string, string> = {
  ec2: 'EC2 instances',
  'load-balancer': 'load balancers',
  rds: 'RDS instances',
  lambda: 'functions',
  dynamodb: 'DynamoDB tables',
  ecs: 'ECS services',
  eks: 'EKS clusters',
  ebs: 'EBS volumes',
  // "What we monitor" names the service beside it, so the short form (tidy mock) reads "No distributions found".
  cloudfront: 'distributions',
  aurora: 'Aurora clusters',
}

export const MEASURED_BY: Record<string, string> = {
  ec2: 'status checks, CPU',
  'load-balancer': 'response time (average), requests, 5xx rate; Application Load Balancers only',
  rds: 'instance status, CPU, connections, free storage',
  lambda: 'errors, duration, throttles',
  dynamodb: 'system errors, throttled requests',
  ecs: 'running and desired tasks, deployments',
  eks: 'cluster status, health issues',
  ebs: 'volume status',
  cloudfront: 'error rates (total, 4xx, 5xx)',
  aurora: 'CPU, replica lag',
}

/** Types with no check today (backend isNotMeasured): listed, never counted in coverage. */
export const NOT_MEASURED_TYPES = new Set(['api-gateway', 's3'])

/** Of those, the types AWS publishes no health metric for: worded "No health metric" (O4 decision 7). */
export const NO_HEALTH_METRIC_TYPES = new Set(['s3'])

/** What the Free plan's discovery covers (awsResourceDiscovery.ts TIER_RESOURCE_TYPES.free). */
export const FREE_DISCOVERED_TYPES = new Set(['ec2', 'ebs', 'rds', 's3'])

export type MonitorRowDef =
  /** `signals` and `key` name one signal of a type; the row keeps that type's state. */
  | { kind: 'type'; type: string; signals?: string; key?: string }
  | { kind: 'static_not_measured'; label: string }
  | { kind: 'alarms' }
  | { kind: 'slos' }

/** "What we monitor", grouped (O1 brief §5; ElastiCache, SQS and SNS per decision D9). */
export const MONITOR_GROUPS: Array<{ title: string; rows: MonitorRowDef[] }> = [
  // EKS (board 0 row 11): the check covers the control plane only (FD-4); the type card keeps MEASURED_BY.
  { title: 'Compute', rows: [{ kind: 'type', type: 'ec2' }, { kind: 'type', type: 'lambda' }, { kind: 'type', type: 'ecs' }, { kind: 'type', type: 'eks', signals: 'cluster status, health issues · control plane only' }] },
  {
    title: 'Storage and databases',
    rows: [
      { kind: 'type', type: 'ebs' },
      { kind: 'type', type: 'rds' },
      { kind: 'type', type: 'aurora' },
      { kind: 'type', type: 'dynamodb' },
      { kind: 'type', type: 's3' },
      { kind: 'static_not_measured', label: 'ElastiCache' },
    ],
  },
  {
    title: 'Traffic',
    rows: [
      // Both signals come from the same load balancer check, so both rows show its state (O4 decision 1).
      { kind: 'type', type: 'load-balancer', signals: 'response time (average)' },
      { kind: 'type', type: 'load-balancer', signals: '5xx rate', key: 'type:load-balancer:5xx' },
      { kind: 'static_not_measured', label: 'Network and Gateway Load Balancers' },
      { kind: 'type', type: 'cloudfront' },
      { kind: 'type', type: 'api-gateway' },
      { kind: 'static_not_measured', label: 'SQS' },
      { kind: 'static_not_measured', label: 'SNS' },
    ],
  },
  { title: 'Alerting', rows: [{ kind: 'alarms' }] },
  { title: 'Configuration', rows: [{ kind: 'slos' }] },
]

/** The two desktop columns (tidy mock): Compute and Traffic left; the rest right. One column on a phone, in this order. */
export const MONITOR_COLUMNS: string[][] = [
  ['Compute', 'Traffic'],
  ['Storage and databases', 'Alerting', 'Configuration'],
]

export const STATE_LABEL = {
  monitored: 'Monitored',
  none_found: (plural: string) => `No ${plural} found`,
  not_measured: 'Not measured yet',
  no_health_metric: 'No health metric',
  no_activity: 'No activity',
  couldnt_check: "Couldn't check",
  needs_aws: 'Needs AWS',
  none_set: 'None set',
  not_in_plan: 'Not included in your plan',
  checking: 'Checking…',
  partly_checked: 'Partly checked',
  /** Multi-region PR-5a (board 0 rows 7-8, FD-E): neutral; a type found only outside the home region. */
  not_checked: 'Not checked',
} as const

/**
 * Multi-region PR-5a (board 0 rows 7-8, FD-E, RC-1): a type found only outside the home region, every out-of-scope
 * row outside the REGION (a row in another AWS account keeps the live wording).
 */
export const OUTSIDE_HOME_COPY = {
  /** Multi-region effectively ON, any type but EKS (EKS keeps #422's "Not counted here"). */
  notCheckedHereYet: (home: string) => `Found only outside ${home}; not checked here yet`,
  /** Multi-region effectively OFF, every type (EKS included). */
  notCheckedRightNow: (home: string) => `Found only outside ${home}; not checked right now`,
  /** The SLO row (board 0 row 9, FD-C): outside-home SLO checks actually performed this load. */
  sloChecked: (count: string, home: string) => `${count} outside ${home}, checked because you set them up`,
  /**
   * The SLO row, OFF (PR-5a locked board 0 row 12): outside-home SLOs skipped by scope only. Wired in PR-5b's review
   * fix pass (L-4, founder Dec 11), when the SLO check first skips them.
   */
  sloNotChecked: (count: string, home: string) => `${count} outside ${home}, not checked right now`,
} as const

// ---------------------------------------------------------------- Resource Explorer discovery (ECS, EKS, DynamoDB, Aurora)

/**
 * Founder-approved (Dec 3, discovery states §5 and rulings 1-4): what a type that only Resource Explorer lists
 * says when the home region's search didn't run in full (discoveryEvidence.ts). The causes reuse the approved
 * Resource Explorer sentences' words (services/coverage.ts); the fixes name the AWS console step and what
 * DevControl checks once it's done (CHECKED_SIGNALS). `region` is always the workspace's home region as the
 * server sent it (the resources answer's `region`), never a literal.
 */
export const DISCOVERY_COPY = {
  /** The cause, as the start of a sentence. */
  cause: {
    no_index: (region: string) => `Resource Explorer isn't turned on in ${region}`,
    no_view: (region: string) => `Resource Explorer has no default view in ${region}`,
    denied: (region: string) => `AWS refused DevControl's access to Resource Explorer in ${region}`,
    throttled: (region: string) => `AWS was busy and limited our Resource Explorer requests in ${region}`,
    failed: (region: string) => `Resource Explorer ran into an error in ${region}`,
    truncated: (region: string) => `Resource Explorer's results for ${region} were cut off`,
    home_not_checked: (region: string) => `${region} couldn't be checked in the last scan`,
  },
  /** Couldn't check: none listed, so none can be claimed. */
  couldntList: (plural: string) => `so DevControl couldn't list ${plural} there.`,
  /** Partly checked: some listed (by an earlier scan, or before the cut-off). */
  mayBeIncomplete: (plural: string) => `so the ${plural} listed may be incomplete or out of date.`,
  /** The customer's fix, and what DevControl checks once it's done. */
  fix: {
    no_index: (region: string, plural: string, signals: string) =>
      `To fix this, turn on Resource Explorer in ${region}, with a default view there, in the AWS Resource Explorer console. Scans after that list your ${plural} and check their ${signals}.`,
    no_view: (region: string, plural: string, signals: string) =>
      `To fix this, create a default view for ${region} in the AWS Resource Explorer console. Scans after that list your ${plural} and check their ${signals}.`,
    throttled: () => 'The next scan tries again.',
    failed: () => 'The next scan tries again.',
  } as Partial<Record<string, (region: string, plural: string, signals: string) => string>>,
  /**
   * The refused-access fix (ruling 3): the Connect AWS page's permission checks include Resource Explorer
   * (connect-permission-check.ts CheckedAction 'resource-explorer-2:Search', "Search Resource Explorer"; the
   * button is CHECK_AGAIN). Check again is owner-only (ConnectedView.tsx isOwner), so anyone else, and an
   * unknown role, is told to ask the owner (useCheckAgainRole.ts).
   */
  deniedFix: {
    owner: 'Use Check again under Integrations > Manage AWS connection to see which permission checks fail.',
    other: 'Ask your workspace owner to use Check again under Integrations > Manage AWS connection to see which permission checks fail.',
  },
  /** Not confirmed (no gap known, nothing proves the search complete): the existing D12 sentence, or why it's unknown. */
  notFinished: "Discovery didn't finish, so we can't say none exist.",
  unknown: "DevControl couldn't confirm what the last scan listed, so we can't say none exist.",
  /** The banner's unconfirmed line and the table's caption and empty text, while the search isn't confirmed complete. */
  bannerLine: (passing: number, measured: number, region: string) =>
    `${passing.toLocaleString()} of ${measured.toLocaleString()} measured resources are passing, but DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in ${region}.`,
  tableIncomplete: (region: string) => `This list may be incomplete: DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in ${region}.`,
  tableEmpty: (region: string) => `No resources found yet. DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in ${region}, so some may be missing.`,
  /** The by-type card's first detail while its list may be incomplete. */
  typeCardDetail: 'Partly checked',
} as const

/**
 * What the fix sentence says DevControl checks ("check their …"): MEASURED_BY, in sentence form (ruling 4:
 * Aurora "CPU and replica lag"; review N-2, Dec 4: EKS and DynamoDB the same way; ECS UI follow-up D4: ECS).
 * The row labels keep MEASURED_BY.
 */
export const CHECKED_SIGNALS: Record<string, string> = {
  ...MEASURED_BY,
  aurora: 'CPU and replica lag',
  eks: 'cluster status and health issues',
  dynamodb: 'system errors and throttled requests',
  ecs: 'task counts and deployments',
}

// ---------------------------------------------------------------- resource checks table (O2)

export const TABLE_COPY = {
  title: 'Resource checks',
  caption: 'Latest check result for each resource, most urgent first',
  tableCaption: 'Resource checks, most urgent first',
  search: 'Search resources',
  filterGroup: 'Filter by type',
  all: 'All',
  attention: 'Needs attention',
  columns: { resource: 'Resource', type: 'Type', status: 'Status', metric: 'Key metric', lastSeen: 'Last seen' },
  loading: 'Loading resource checks…',
  error: "Couldn't load resource checks.",
  notConnected: 'Connect AWS to see resource checks.',
  multipleAccounts: 'More than one AWS account is connected, so nothing is shown yet.',
  incomplete: "This list may be incomplete: discovery didn't finish.",
  partial: "Some checks didn't complete; those rows say why.",
  emptyIncomplete: "No resources found yet. Discovery didn't finish, so some may be missing.",
  emptyIn: (region: string) => `No resources found in ${region}.`,
  clearSearch: 'Clear search',
  showAll: 'Show all',
  previous: 'Previous',
  next: 'Next',
  pages: 'Resource checks pages',
  // PR 3d-2 (audit O3): the page is called Services & Ownership.
  allServices: 'Services & Ownership →',
  lastDatapoint: 'Last datapoint',
  lastStatusCheck: 'Last status check',
} as const

export const TABLE_HREF = { allServices: '/services' } as const

/** One resource's type, singular (the filter buttons use TYPE_LABEL). */
export const TYPE_NAME: Record<string, string> = { ...TYPE_LABEL, 'load-balancer': 'Load balancer' }

/** Status labels (States board B). */
export const ROW_STATUS = {
  failing: 'Failing',
  needs_attention: 'Needs attention',
  no_telemetry: 'No telemetry',
  unknown: 'Unknown',
  passing: 'Passing',
  not_enough_traffic: 'Not enough traffic',
  no_activity: 'No activity',
  stopped: 'Stopped',
  not_measured: 'Not measured yet',
  /** A not-measured row of a type AWS gives no health metric for (S3, O4 decision 7). */
  no_health_metric: 'No health metric',
  /** Multi-region PR-5a (board 0 row 3, FD-F): an outside-region row while multi-region is effectively ON. */
  not_checked_yet: 'Not checked yet',
  /** Multi-region PR-5a (board 0 row 4, FD-F): an outside-region row while multi-region is effectively OFF. */
  not_checked: 'Not checked',
} as const

/**
 * ECS rows (ECS UI follow-up, founder-approved Dec 4): the state the backend sent (row.ecs) words the row;
 * check_status still decides its tone, filter and order. Labels replace "Stopped" for the neutral states;
 * reasons replace the generic ones. The Key metric column already shows Running and Desired, so no counts here.
 */
export const ECS_ROW = {
  label: { scaled_to_zero: 'Scaled to zero', deleting: 'Being deleted', inactive: 'Deleted' },
  reason: {
    deploying: 'A deployment is in progress',
    tasks_below_desired: 'Fewer tasks running than desired',
    no_tasks_running: 'No tasks running',
    deployment_tasks_failing: 'Tasks in the current deployment are failing',
    deployment_failed: 'The latest deployment failed to roll out',
    scaled_to_zero: 'Desired task count is 0',
    scaled_to_zero_stopping: 'Desired task count is 0; its tasks are stopping',
    deleting: 'ECS is deleting this service and stopping its tasks',
    inactive: 'ECS lists this service as deleted',
  },
  /** The by-type card's detail for ECS's stopped rows (every one is a neutral ECS state). */
  typeCardStopped: (n: string) => `${n} scaled to zero or deleted`,
} as const

/**
 * EKS rows (EKS health truth, board 0 rows 1-5, founder lock Dec 8): the cluster's `eks` block (lifecycle,
 * health, issue codes) words the row. Lifecycle first: a cluster being created with no health data yet, being
 * deleted, or no longer listed reads by its lifecycle, never by a health result. A cluster being created WITH
 * health data is judged on it, and says it is being created. Issue codes are AWS's own, as sent.
 */
export const EKS_ROW = {
  label: { creating: 'Creating', deleting: 'Being deleted', not_found: 'Deleted' },
  reason: {
    creating: 'EKS is creating this cluster',
    deleting: 'EKS is deleting this cluster',
    not_found: 'EKS no longer lists this cluster; it was probably deleted. The next scans remove it.',
    /** Appended to a judged cluster's reason while AWS still reports it as being created. */
    beingCreated: 'Being created',
    /** Named AWS issue codes (failing), as AWS sends them; "issues" when more than one (founder, Dec 8). */
    issue: (codes: string[]) => `AWS health ${codes.length === 1 ? 'issue' : 'issues'}: ${codes.join(', ')}`,
    /** Only AWS's generic `Other` code: needs attention, no severity claimed. */
    other: 'AWS reported a health issue it labels Other',
    /** No health object (or no issues list) in AWS's answer: never read as "no issues". Curly (founder, Dec 9). */
    healthMissing: 'Couldn’t check: AWS returned no health data for this cluster',
  },
  /** The Key metric's note under "—" when AWS returned no health data (R7): never 0. */
  noHealthData: 'AWS returned no health data',
  /**
   * A cluster outside the home region (board 0 rows 6-7, R6): its own result, then where it is. "checked" only when
   * the check answered; a cluster that couldn't be checked keeps its couldn't-check reason and says only where it is.
   */
  otherRegion: {
    checked: (region: string, home: string) => `In ${region} · checked, not counted in ${home} totals`,
    notChecked: (region: string, home: string) => `In ${region}, not counted in ${home} totals`,
  },
} as const

/**
 * EKS in the page's summaries (EKS health truth, founder lock Dec 8): the green banner's scope sentences (board 0
 * row 9) and the "What we monitor" EKS row (rows 11-13, 15, 16; V3's never-succeeded form approved Dec 8).
 */
export const EKS_COPY = {
  /** Every stopped EKS row is a cluster being created (no health data yet), being deleted, or deleted. */
  bannerNeutral: (n: number) =>
    n === 1 ? '1 EKS cluster being created or deleted isn’t counted.' : `${n.toLocaleString()} EKS clusters being created or deleted aren’t counted.`,
  /**
   * Founder ruling Dec 9 (review M-1, amends row 9): the whole-fleet count of EKS clusters in other regions, never
   * called "checked" (some couldn't be). Each table row keeps its own result.
   */
  bannerOutside: (n: number) =>
    n === 1 ? '1 EKS cluster in another region isn’t counted here.' : `${n.toLocaleString()} EKS clusters in other regions aren’t counted here.`,
  monitorSignals: 'cluster status, health issues · control plane only',
  notChecked: 'Node groups, workloads and application availability aren’t checked.',
  lastDiscovery: (time: string) => `Last successful discovery: ${time}`,
  stale: (region: string, time: string) =>
    `No successful discovery of ${region} in the last 24 hours (last: ${time}), so DevControl can’t say you have none.`,
  neverDiscovered: (region: string) => `No successful discovery of ${region} yet, so DevControl can’t confirm whether any EKS clusters are present.`,
  mismatch: 'Your extended-support cost check found EKS clusters this list doesn’t show. The list may be incomplete.',
  /**
   * Founder ruling Dec 9 (review L-2): every EKS cluster found is in another region. `notCountedHere` is its state
   * label, neutral (founder ruling Dec 9); `onlyOtherRegions` is its reason, which replaces "Found only outside the
   * checked account or region." for EKS only; other types keep it.
   */
  notCountedHere: 'Not counted here',
  onlyOtherRegions: (home: string) => `Every EKS cluster found is outside ${home}. Each row shows its own result; none is counted here.`,
  /**
   * Board 0 row 8: the type card's parts for EKS's "stopped" (being created with no health data, being deleted,
   * deleted) and the clusters checked in other regions, from type_breakdown.eks's own counts (round 5 G2).
   */
  typeCardCreating: (n: string) => `${n} being created`,
  typeCardDeletedOrDeleting: (n: string) => `${n} being deleted or deleted`,
  typeCardOtherRegions: (count: number, n: string) => (count === 1 ? `${n} in another region, not counted` : `${n} in other regions, not counted`),
  /**
   * Board 0 row 14 (V4, copy extension Dec 8): every listed cluster is being created with no health data, being
   * deleted, or deleted. Only the parts that apply, "being deleted" and "deleted" apart. It names its scope, the home
   * region (founder ruling Dec 9, review RN-1): the count is of home-region clusters only.
   */
  noneRunning: 'None running',
  onlyNeutral: (total: number, parts: { creating: number; beingDeleted: number; deleted: number }, home: string) => {
    const list = [
      parts.creating > 0 ? `${parts.creating.toLocaleString()} being created` : null,
      parts.beingDeleted > 0 ? `${parts.beingDeleted.toLocaleString()} being deleted` : null,
      parts.deleted > 0 ? `${parts.deleted.toLocaleString()} deleted` : null,
    ].filter(Boolean).join(', ')
    return `${total.toLocaleString()} EKS ${total === 1 ? 'cluster' : 'clusters'} found in ${home}: ${list}. No active clusters to check.`
  },
} as const

/** One eligible account whose connection couldn't be used (reason connection_failed): the page's pill and the Dashboard's Monitoring row. */
export const CONNECTION_FAILED_LABEL = "Couldn't connect to AWS"

/** Reason lines; every one restates a field the backend sent (o2-step1.md §2.2, decision D4). */
export const ROW_REASON = {
  status: (detail: string) => `Status: ${detail}`,
  noTelemetry: (range: string) => `No telemetry in the last ${range}`,
  requiredMetricEmpty: (range: string) => `A required metric had no data in the last ${range}`,
  access_denied: "Couldn't check: access denied",
  throttled: "Couldn't check: AWS throttled the request",
  query_failed: "Couldn't check: the query failed",
  notSupportedIn: (detail: string) => `Can't be judged in status: ${detail}`,
  notSupported: "This resource can't be evaluated by its check yet",
  notEnoughTraffic: (range: string) => `Too few requests in the last ${range} to judge the 5xx rate`,
  noInvocations: (range: string) => `No invocations in the last ${range}`,
  noRequests: (range: string) => `No requests in the last ${range}`,
  noActivity: (range: string) => `No activity in the last ${range}`,
  stopped: 'Not checked while stopped',
  // Multi-region PR-5a (board 0 rows 3-4): the label now says "Not checked (yet)", so the reason names only where.
  outsideRegion: (rowRegion: string | null, region: string) => `In ${rowRegion ?? 'another region'}, outside ${region}`,
  fromEarlierScan: ' · from an earlier scan',
  /**
   * PR-5a fix round 1 (founder decision 3; founder-approved light lane, outside the locked mock): a
   * regional row with a missing or empty region. With ROW_STATUS.not_checked it reads
   * "Not checked · Region not recorded" in both states; never read, never counted.
   */
  regionNotRecorded: 'Region not recorded',
  outsideAccount: 'In another AWS account; not checked here',
  notMeasured: 'Listed so you can see it exists; not counted in coverage',
  unrecognised: 'Status not recognised',
} as const

/**
 * The key metric(s) per type, in order, by the label (and unit) the backend
 * sends; each shown only when the row carries it (decision D5). The
 * status-driving value comes first, then one context value (Oct 30 decision).
 * `also` adds a second value of the same query after a comma; `positive` hides
 * a zero; `over` labels the window without the statistic, "(over 1h)", for a
 * rate whose API statistic ("Sum", a ratio of two sums) would read oddly. The
 * load balancer's 5xx rate is sent only when the verdict judged it
 * (observability-states.ts ob3Metrics); there is no fallback to the 5xx count.
 */
export type KeyMetricDef = { label: string; unit?: string; name: string; positive?: boolean; over?: boolean; also?: { label: string; unit?: string } }

export const KEY_METRICS: Record<string, KeyMetricDef[]> = {
  ec2: [{ label: 'CPU', name: 'CPU' }],
  'load-balancer': [{ label: '5xx rate', name: '5xx', over: true }, { label: 'Avg latency', name: 'Response' }],
  rds: [{ label: 'CPU', name: 'CPU' }, { label: 'Free storage', unit: 'GiB', name: 'Free storage', also: { label: 'Free storage', unit: '% of allocated' } }],
  // Throttles drive needs_attention (T1), so they're shown whenever there are any.
  lambda: [{ label: 'Errors', name: 'Errors' }, { label: 'Invocations', name: 'Invocations' }, { label: 'Throttles', name: 'Throttles', positive: true }],
  dynamodb: [{ label: 'System errors', name: 'System errors' }, { label: 'Throttled', name: 'Throttled' }],
  ecs: [{ label: 'Running', name: 'Running' }, { label: 'Desired', name: 'Desired' }],
  eks: [{ label: 'Health issues', name: 'Health issues' }],
  ebs: [{ label: 'Status check events', name: 'Status check events' }],
  cloudfront: [{ label: '5xx rate', name: '5xx' }, { label: '4xx rate', name: '4xx' }],
  aurora: [{ label: 'CPU', name: 'CPU' }, { label: 'Replica lag', name: 'Replica lag' }],
}

/**
 * The load balancer key metric's "5xx X% of N requests" (O3b, decisions 4-6), from
 * the table row's own 5xx rate, 5xx errors and Requests. Without Requests the row
 * reads as KEY_METRICS says (O2), never "of — requests".
 */
export const LB_FIVE_XX = {
  requests: (n: string, one: boolean) => `${n} ${one ? 'request' : 'requests'}`,
  rateOf: (rate: string, requests: string, range: string) => `5xx ${rate} of ${requests} (over ${range})`,
  counts: (errors: string, requests: string, range: string) => `${errors} 5xx, ${requests} routed to targets (over ${range})`,
} as const

// ---------------------------------------------------------------- load balancer response time (O3b)

/** Board D of the states mock: heading, statistic, caption. Nothing is shown without data. */
export const RESPONSE_TIME_COPY = {
  title: 'Load balancer response time',
  statistic: '(average)',
  caption: (name: string, range: string) => `From ${name} · ${range} · Average, as CloudWatch reports it`,
  noData: 'no data',
} as const

// ---------------------------------------------------------------- active alarms list (O3a)

export const ALARMS_COPY = {
  title: 'Active alarms',
  caption: 'CloudWatch alarms in ALARM, newest first',
  tableCaption: 'Active alarms: CloudWatch alarms in ALARM, newest first',
  columns: { alarm: 'Alarm', metric: 'Metric', resource: 'Resource', since: 'In ALARM since' },
  viewAll: 'View all in CloudWatch ↗',
  openAlarm: (name: string) => `Open ${name} in CloudWatch`,
  loading: 'Loading CloudWatch alarms…',
  error: "Couldn't read CloudWatch alarms.",
  accessDenied: "DevControl's role isn't allowed to read alarms.",
  throttled: 'AWS limited the request rate. Try again shortly.',
  notConnected: 'Connect AWS to see CloudWatch alarms.',
  multipleAccounts: 'More than one AWS account is connected, so no alarms are shown yet.',
  none: 'No CloudWatch alarms are in ALARM.',
  incompleteEmpty: "CloudWatch didn't return the full list of alarms in ALARM, so DevControl can't say none are firing.",
  partial: (count: number) => `Showing ${count.toLocaleString()} ${count === 1 ? 'alarm' : 'alarms'} in ALARM. There may be more; this list isn't complete.`,
  composite: 'Composite alarm',
  nameMissing: 'Name not sent',
  showAll: (count: number) => `Show all ${count.toLocaleString()}`,
} as const

/** Rows shown before "Show all N" (decision D8). */
export const ALARMS_SHOWN = 25

/** CloudWatch ComparisonOperator → text. The band operators belong to anomaly-detection alarms, which have no numeric threshold. */
export const COMPARISON_TEXT: Record<string, string> = {
  GreaterThanOrEqualToThreshold: '≥',
  GreaterThanThreshold: '>',
  LessThanThreshold: '<',
  LessThanOrEqualToThreshold: '≤',
  LessThanLowerOrGreaterThanUpperThreshold: 'outside the band',
  LessThanLowerThreshold: 'below the band',
  GreaterThanUpperThreshold: 'above the band',
}
export const BAND_COMPARISONS = new Set(['LessThanLowerOrGreaterThanUpperThreshold', 'LessThanLowerThreshold', 'GreaterThanUpperThreshold'])
