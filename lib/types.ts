export type UserRole = 'SUPER_ADMIN' | 'ADMIN' | 'BILLING_ADMIN' | 'USER' | 'VIEWER';
export type UserStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED' | 'PENDING';

// User type matching backend API response
export interface User {
  id: string;
  email: string;
  fullName: string;
  firstName?: string;
  lastName?: string;
  organizationId?: string;
  avatarUrl?: string | null;
  isEmailVerified: boolean;
  tenantId?: string; // Optional for multi-tenant features
  role?: UserRole; // Optional for RBAC features
  status?: UserStatus; // Optional for user management
  lastLoginAt?: string;
  /**
   * The sign-in before the current one (GET /api/auth/me, DB-D8). null when
   * there is none; absent from a backend without it. Never the current sign-in.
   */
  previousLoginAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface AuthResponse {
  success: boolean;
  data: {
    user: User;
    accessToken: string;
    sessionId: string;
    expiresIn: number;
  };
  message: string;
  timestamp: string;
}

export interface Tenant {
  id: string;
  name: string;
  email: string;
  status: string;
  plan?: string;
  createdAt: string;
}

export interface Subscription {
  id: string;
  tenantId: string;
  tenantName?: string;
  planId: string;
  plan?: string;
  status: 'active' | 'cancelled' | 'expired' | 'suspended' | 'past_due';
  billingCycle: 'monthly' | 'yearly';
  currentPrice: number;
  currency: string;
  startedAt: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  nextBillingDate?: string;
  cancelledAt?: string;
  expiresAt?: string;
  autoRenew: boolean;
  isTrial: boolean;
  trialEndsAt?: string;
  amount?: number; // alias for currentPrice
  createdAt: string;
  updatedAt: string;
}

export interface CreateSubscriptionPayload {
  tenantId: string;
  planId: string;
  billingCycle: 'monthly' | 'yearly';
  currentPrice: number;
  currentPeriodEnd: string;
  currency?: string;
  startedAt?: string;
  autoRenew?: boolean;
  isTrial?: boolean;
  trialEndsAt?: string;
}

export interface UpdateSubscriptionPayload {
  billingCycle?: 'monthly' | 'yearly';
  currentPrice?: number;
  autoRenew?: boolean;
}

export interface Invoice {
  id: string;
  tenantId: string;
  tenantName?: string;
  subscriptionId?: string;
  invoiceNumber: string;
  subtotal: number;
  taxAmount: number;
  discountAmount: number;
  totalAmount: number;
  amountPaid: number;
  amountDue: number;
  amount?: number; // alias for totalAmount
  currency: string;
  status: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';
  periodStart: string;
  periodEnd: string;
  issueDate: string;
  dueDate: string;
  paidAt?: string;
  paymentMethod?: string;
  paymentReference?: string;
  notes?: string;
  pdfUrl?: string;
  pdfGeneratedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceItem {
  id: string;
  invoiceId: string;
  description: string;
  itemType: 'subscription' | 'usage' | 'credit' | 'fee' | 'discount';
  quantity: number;
  unitPrice: number;
  amount: number;
  taxRate: number;
  taxAmount: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface InvoiceWithItems extends Invoice {
  items: InvoiceItem[];
}

export interface CreateInvoicePayload {
  tenantId: string;
  subscriptionId?: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  issueDate?: string;
  currency?: string;
  notes?: string;
}

export interface AddInvoiceItemPayload {
  description: string;
  itemType: 'subscription' | 'usage' | 'credit' | 'fee' | 'discount';
  quantity: number;
  unitPrice: number;
}

export interface RecordPaymentPayload {
  paymentAmount: number;
  paymentMethod: string;
  paymentReference?: string;
}

export interface DashboardStats {
  totalRevenue: number;
  revenueChange: number;
  activeSubscriptions: number;
  subscriptionsChange: number;
  totalInvoices: number;
  invoicesChange: number;
  activeTenants: number;
  tenantsChange: number;
}

export interface ApiResponse<T> {
  data: T;
  message?: string;
  success: boolean;
}

// Profile management
export interface UpdateProfilePayload {
  firstName?: string;
  lastName?: string;
  email?: string;
}

export interface ChangePasswordPayload {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

// Revenue timeline for chart
export interface RevenueTimelineData {
  date: string;
  revenue: number;
}

// Subscription actions
export interface ChangePlanPayload {
  newPlanId: string;
}

export interface CancelSubscriptionPayload {
  immediately?: boolean;
}

// Payment Management
export type PaymentStatus = 'succeeded' | 'pending' | 'failed' | 'cancelled' | 'refunded';

export interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  paymentMethod: string;
  paymentMethodType?: string;
  invoiceId?: string;
  customerId?: string;
  customerName?: string;
  transactionId: string;
  description?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** Stripe-hosted invoice page for this payment (external link). */
  hostedUrl?: string;
  /** Stripe-hosted invoice PDF for this payment (external link). */
  pdfUrl?: string;
}

// There is deliberately no PaymentMethod type here. Payment methods are
// managed entirely through the Stripe Customer Portal (see
// app/(app)/payment-methods/page.tsx) -- DevControl never collects,
// receives, or stores raw card data, so there is no local representation
// of one to type.

export interface PaymentIntent {
  id: string;
  amount: number;
  currency: string;
  status: string;
  clientSecret?: string;
  paymentMethodId?: string;
  customerId?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface Refund {
  id: string;
  paymentId: string;
  amount: number;
  currency: string;
  status: string;
  reason?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface PaymentStats {
  totalAmount: number;
  totalCount: number;
  successfulCount: number;
  failedCount: number;
  refundedAmount: number;
}

export interface RefundStats {
  totalAmount: number;
  totalCount: number;
}

export interface PaymentFilters {
  status?: PaymentStatus;
  startDate?: string;
  endDate?: string;
  minAmount?: number;
  maxAmount?: number;
  search?: string;
  page?: number;
  limit?: number;
}

export interface CreatePaymentIntentPayload {
  amount: number;
  currency?: string;
  paymentMethodId?: string;
  customerId?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateRefundPayload {
  paymentId: string;
  amount?: number;
  reason?: string;
  metadata?: Record<string, unknown>;
}

// Monitoring & Health Check
export type HealthStatus = 'healthy' | 'unhealthy' | 'degraded';
export type OverallSystemStatus = 'operational' | 'degraded' | 'disrupted';

// Actual backend response format (direct, not wrapped)
export interface BackendServiceHealth {
  status: string;
  responseTime: number;
}

export interface GatewayHealthResponse {
  status: string;
  timestamp: string;
  uptime: number;
  version: string;
  environment: string;
  gateway: {
    status: string;
    memory?: {
      heapUsed: number;
      heapTotal: number;
      rss: number;
      unit: string;
    };
    cpu?: {
      user: number;
      system: number;
    };
  };
  services: {
    'auth-service'?: BackendServiceHealth;
    'billing-service'?: BackendServiceHealth;
    'payment-service'?: BackendServiceHealth;
    'notification-service'?: BackendServiceHealth;
    postgresql?: BackendServiceHealth;
    redis?: BackendServiceHealth;
  };
  checks: {
    duration: string;
    total: number;
    healthy: number;
    unhealthy: number;
  };
}

// Individual microservice health response (Auth, Billing, Payment, Notification)
export interface MicroserviceHealthResponse {
  status: string;
  timestamp: string;
  uptime: number;
  version: string;
  service: string;
}

export interface ServiceHealth {
  name: string;
  url: string;
  port?: number;
  status: HealthStatus;
  responseTime: number;
  uptime: number;
  lastCheck: string;
  version?: string;
  error?: string;
}

export interface SystemHealth {
  status: OverallSystemStatus;
  servicesUp: number;
  totalServices: number;
  healthPercentage: number;
  services: ServiceHealth[];
  lastUpdate: string;
}

// =====================================================
// PLATFORM ENGINEERING PORTAL TYPES
// =====================================================

// Service Types
export type ServiceTemplate = 'api' | 'microservices' | 'frontend' | 'worker' | 'database';
export type ServiceStatus = 'active' | 'inactive' | 'deploying' | 'failed';

export interface Service {
  id: string;
  name: string;
  template: ServiceTemplate;
  owner: string;
  teamId: string;
  githubUrl?: string;
  status: ServiceStatus;
  description?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/**
 * A row of the services table as GET /api/services/registered returns it:
 * a service registered through Add Service, not a discovered AWS resource.
 */
export interface RegisteredService {
  id: string;
  name: string;
  owner: string;
  teamId: string | null;
  /** Null when the service has no team or its team is not this organization's. */
  teamName: string | null;
  githubUrl: string | null;
  /**
   * The status recorded for the service (active, inactive or archived), never
   * its live health. Text: the database does not restrict it.
   */
  status: string;
  createdAt: string;
}

/**
 * The services limit as GET /api/services/limit reports it, from the same
 * resolver POST /api/services enforces. Explanatory only: the 402 is the
 * guarantee.
 */
export interface ServiceLimit {
  used: number;
  /** null = unlimited. */
  max: number | null;
  /** The effective plan's customer-facing name (null for a plan the catalog does not know). */
  plan: string | null;
  /** The Free plan's name, for the billing-hold notice. */
  freePlan: string;
  /** used >= max: no new service can be created. */
  reached: boolean;
  /** Whether "See plans" is offered (never for a managed plan or the top plan). */
  upgradeAvailable: boolean;
  /** Set when a billing hold is why the Free limit applies. */
  reason: 'BILLING_RESTRICTED' | 'SUBSCRIPTION_INACTIVE' | null;
}

export interface CreateServicePayload {
  name: string;
  template: ServiceTemplate;
  owner: string;
  /** Absent = no team (onboarding D1); sent as no team_id at all. */
  teamId?: string;
  githubUrl?: string;
  description?: string;
}

export interface UpdateServicePayload {
  name?: string;
  status?: ServiceStatus;
  githubUrl?: string;
  description?: string;
}

// Deployment Types
export type DeploymentEnvironment = 'development' | 'staging' | 'production';
export type DeploymentStatus = 'running' | 'stopped' | 'failed' | 'deploying';

export interface Deployment {
  id: string;
  serviceId: string;
  serviceName?: string; // Joined from services table
  environment: DeploymentEnvironment;
  /** Null when no region was recorded: GitHub carries none (D8-D8). Shown as "Not recorded". */
  awsRegion: string | null;
  status: DeploymentStatus;
  /** Null when no cost was recorded for the deployment. */
  costEstimate: number | null;
  deployedBy: string;
  deployedAt: string;
  resources?: Record<string, unknown>;
  logs?: string;
  metadata?: Record<string, unknown>;
  /** D8b-2: the repository a GitHub App row came from (detail only), or null. */
  githubRepository?: string | null;
  createdAt: string;
  updatedAt: string;
}

// Infrastructure Types
export type ResourceType = 'ec2' | 'rds' | 'vpc' | 's3' | 'lambda' | 'cloudfront' | 'elb' | 'ecs' | 'eks' | 'dynamodb' | 'api-gateway' | 'elasticache' | 'aurora' | 'sqs' | 'sns';
export type ResourceStatus = 'running' | 'stopped' | 'terminated' | 'pending';

// An EBS volume's own AWS state, reported as-is: 'available' means not attached
// to any instance, 'in-use' means attached. A volume is never 'running'.
export type EbsVolumeState = 'available' | 'in-use' | 'creating' | 'deleting' | 'deleted' | 'error';

/**
 * The backend pricing rule's result for one inventory resource (placeholder-costs PR 2;
 * backend/src/services/inventory-cost.ts). Words and totals: lib/inventory-cost-display.ts.
 * Declared here, not there, so pages that only need the types (marketing included) do not
 * import the display module.
 */
export type InventoryCostKind = 'priced' | 'not_running' | 'no_direct_charge' | 'no_billable_usage' | 'no_price';
export type InventoryCostView =
  | { kind: 'priced'; amount: number; basis: string; detail: string }
  | { kind: Exclude<InventoryCostKind, 'priced'>; reason?: string };

export interface InfrastructureResource {
  id: string;
  serviceId: string;
  serviceName?: string; // Joined from services table
  resourceType: ResourceType;
  awsId: string;
  awsRegion: string;
  // null means there is no lifecycle state to show: the resource type has none
  // (S3, SNS, VPC) or it was not read. Never defaulted to 'running'. An EBS
  // volume carries its own state (EbsVolumeState).
  status: ResourceStatus | EbsVolumeState | null;
  // The backend pricing rule's result (placeholder-costs PR 2): a priced figure with its basis,
  // or "No price" / "Not running" / "No direct charge" / "No billable usage recorded". Shown
  // through lib/inventory-cost-display.ts; never a stored figure, never coerced to 0.
  cost: InventoryCostView;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateInfrastructurePayload {
  serviceId: string;
  resourceType: ResourceType;
  awsId: string;
  awsRegion: string;
  costPerMonth?: number;
  metadata?: Record<string, unknown>;
}

// Team Types
export interface Team {
  id: string;
  name: string;
  description?: string;
  members: string[];
  slackChannel?: string;
  owner: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTeamPayload {
  name: string;
  description?: string;
  members?: string[];
  slackChannel?: string;
  owner: string;
}

export interface UpdateTeamPayload {
  name?: string;
  description?: string;
  members?: string[];
  slackChannel?: string;
}

// Platform Dashboard Stats
export interface PlatformDashboardStats {
  totalServices: number;
  servicesChange: number;
  activeDeployments: number;
  deploymentsChange: number;
  monthlyAwsCost: number;
  costChange: number;
  totalTeams: number;
  teamsChange: number;
  costSource?: 'actual' | 'estimated';
  /** costSource 'estimated' only: K of N priced resources behind the estimate (placeholder-costs F-5). */
  costEstimateCoverage?: { pricedResources: number; totalResources: number; excludedResources?: number; pricedLambdaResources?: number } | null;
  /**
   * Multi-region PR-6a: every in-scope row, retained and held ones included, sent only when it differs
   * from total_services (which leaves those out). For "anything discovered?" decisions only (PR-6b).
   */
  listedResources?: number;
}

/**
 * Wire shape of the backend's shared evidence contract, ContextSection<T>
 * (backend/src/services/ai-context-contract.ts) -- typing only. State and
 * provenance are decided server-side; the client never infers them from a
 * value (a missing figure is a state, never 0).
 */
export interface ContextSection<T> {
  state: 'available' | 'partial' | 'unavailable' | 'error' | 'not_supported';
  source: string;
  provenance: 'actual' | 'estimated' | 'derived' | null;
  asOf: string | null;
  /** The time the data represents (EvidencePeriod); optional here because not every fixture carries it. */
  period?: { kind: 'range'; start: string; endExclusive: string } | { kind: 'rolling'; window: string } | { kind: 'point_in_time' } | null;
  /**
   * What the data covers (ContextScope). Typed here only for the fields a page reads:
   * a Cost Explorer section's billing scope (billing-scope.ts) -- consolidatedBilling
   * true / false / 'unknown', and when true the number of linked accounts on the bill.
   * Counts only, never a linked account's ID or name. Optional: not every fixture carries it.
   */
  scope?: { kind: string; consolidatedBilling?: boolean | 'unknown'; linkedAccountCount?: number } | null;
  coverage: string | null;
  reason: string | null;
  data: T | null;
}

/**
 * CostMonthState in backend/src/services/cost-month-state.ts: the one backend
 * truth about the current UTC month's Cost Explorer month-to-date figure.
 * `state` is an open set: a value this code does not know means the amount
 * is not usable (show `reason.text`).
 */
export interface CostMonthState {
  version: number;
  state: 'no_billed_days_yet' | 'latest_days_updating' | 'month_to_date' | 'unavailable' | (string & {});
  period: { month: string; start: string; endExclusive: string; calendar: 'UTC' };
  /** USD, net after credits and refunds; null unless amountUsable. */
  amount: number | null;
  amountUsable: boolean;
  costBasis: string;
  lineItems: number;
  finishedThrough: string;
  /** Evidence: the last UTC day of this month with a Cost Explorer line item; null = none or not determined. */
  billedThrough: string | null;
  /**
   * Evidence: this month's days by the daily trend's reportState. An updating
   * day, or a not-reported day after a recent charge (afterRecentCharge, review
   * M-1; absent = counted, as before), means "latest days still updating"
   * (trend-lag-build.md rule 6). null or absent = not determined.
   */
  reportDays?: { final: number; updating: number; notReported: number; afterRecentCharge?: boolean } | null;
  ceEstimated: boolean | null;
  asOf: string | null;
  reason: { code: string; text: string } | null;
  previousMonth: { month: string; start: string; endExclusive: string; amount: number; latestDaysUpdating: boolean } | null;
}

/** SpendEvidence in backend/src/services/cost-context-sections.ts. */
export interface CostSpendEvidence {
  /**
   * USD. May be 0 or negative (credits exceed charges) for billed spend; null
   * when the month's state says there is no usable amount (no billed days
   * yet). Never 0 as a stand-in.
   */
  amount: number | null;
  basis: 'billed_month_to_date' | 'estimated_monthly_run_rate';
  /**
   * Inventory estimate only: K of N -- the estimate sums the pricedResources of the
   * totalResources discovered (placeholder-costs F-5). An estimate without it is not shown.
   */
  estimateCoverage?: { pricedResources: number; totalResources: number; excludedResources?: number; pricedLambdaResources?: number } | null;
  lastDayInProgress: boolean;
  /**
   * Billed spend: the last UTC day AWS Cost Explorer has finished reporting
   * (the month-over-month comparison never goes past it). null for estimates;
   * absent from responses of a backend that predates it.
   */
  finishedThrough?: string | null;
  /**
   * Billed spend: the top 5 AWS services by month-to-date spend, largest
   * first; sharePercent is null when the total is not positive. null for
   * estimates; absent from responses of a backend that predates it.
   */
  topServices?: Array<{ service: string; amount: number; sharePercent: number | null }> | null;
  /**
   * Billed spend: the previous UTC calendar month's net AWS Cost Explorer
   * total (from the same request as the month to date); null when there is
   * none; absent from responses of a backend that predates it.
   */
  previousMonth?: { start: string; endExclusive: string; amount: number } | null;
  /** The current UTC month's state; absent from responses of a backend that predates it. */
  monthState?: CostMonthState;
}

/** MonthOverMonthEvidence in backend/src/services/cost-context-sections.ts. */
export interface CostMonthOverMonthEvidence {
  currentWindow: { start: string; end: string };
  previousWindow: { start: string; end: string };
  currentWindowTotal: number;
  previousWindowTotal: number;
  changeAmount: number;
  /** null when the previous window totals $0 (a percentage is undefined). */
  changePercent: number | null;
  currentWindowIncludesToday: boolean;
}

/** GET /api/platform/costs/summary */
export interface CostSummary {
  spend: ContextSection<CostSpendEvidence>;
  monthOverMonth: ContextSection<CostMonthOverMonthEvidence>;
  /**
   * Cost Explorer not-ready fix (F6): present only when Cost Explorer isn't enabled for the account
   * or its data isn't ready yet (backend stats.controller getCostSummary). Both codes read as one state
   * (isCostExplorerNotReadyCode).
   */
  costExplorerCode?: 'cost_explorer_not_enabled' | 'cost_explorer_not_ready' | (string & {});
  /**
   * Fargate spend UI (review L-4, founder ruling 9): true only while the backend's
   * FARGATE_SPEND_BREAKDOWN_ENABLED is on; absent otherwise. The Costs page offers the Fargate
   * breakdown (GET /api/platform/costs/fargate) only when this is exactly true.
   */
  fargateSpendBreakdown?: true;
  /**
   * Billing-scope truth fix, review N-3 follow-up: present (true) only while the connection's
   * billing-scope read for today is in flight or not yet done, so this answer may not show the
   * scope yet. useCostSummary then asks for the summary exactly once more, after
   * BILLING_SCOPE_REFETCH_DELAY_MS. Absent means false.
   */
  billingScopePending?: true;
  /**
   * When the consolidated billing scope in `spend.scope` was read (ISO). Present only while that scope
   * is current; absent for one account, an unknown, pending or out-of-date scope.
   */
  billingScopeAsOf?: string;
}

// Cost Metrics
export interface CostMetrics {
  totalMonthlyCost: number;
  costByService: Array<{
    serviceId: string;
    serviceName: string;
    cost: number;
  }>;
  costByResourceType: Array<{
    resourceType: ResourceType;
    cost: number;
    count: number;
  }>;
  costByRegion: Array<{
    region: string;
    cost: number;
  }>;
}

// Service Filters
export interface ServiceFilters {
  status?: ServiceStatus;
  template?: ServiceTemplate;
  owner?: string;
  teamId?: string;
  search?: string;
}

// Deployment Filters
export interface DeploymentFilters {
  serviceId?: string;
  environment?: DeploymentEnvironment;
  status?: DeploymentStatus;
  startDate?: string;
  endDate?: string;
  limit?: number;
}

// Infrastructure Filters
export interface InfrastructureFilters {
  serviceId?: string;
  resourceType?: ResourceType;
  status?: ResourceStatus;
  awsRegion?: string;
}

// Cost Recommendations
export type RecommendationSeverity = 'LOW' | 'MEDIUM' | 'HIGH';
export type RecommendationStatus = 'ACTIVE' | 'RESOLVED' | 'DISMISSED';

export interface CostRecommendation {
  id: string;
  resourceId: string;
  resourceName?: string;
  resourceType: string;
  issue: string;
  description?: string;
  potentialSavings: number;
  severity: RecommendationSeverity;
  status: RecommendationStatus;
  awsRegion?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface RecommendationStats {
  totalRecommendations: number;
  activeRecommendations: number;
  /** Estimates only; never includes a ceiling. null when the API sent no total ("—", never $0). */
  totalPotentialSavings: number | null;
  /** Estimated potential savings per resource type, de-duplicated server-side like the total. */
  potentialSavingsByResourceType: Record<string, number>;
  /** Upper bounds (savings_basis 'ceiling: ...', e.g. S3 lifecycle), kept out of the total above. */
  potentialSavingsCeiling: number;
  potentialSavingsCeilingByResourceType: Record<string, number>;
  /**
   * Open findings whose estimate adds more than $0 to the total, and open
   * findings with neither an estimate nor an upper bound (the weekly email's
   * counts). null when the API does not send them (a backend before
   * PR-ICONS-b): never computed here.
   */
  estimatedFindings?: number | null;
  unestimatedFindings?: number | null;
  /** Open findings that show a USD figure of AWS's own: a count, never in a total. null when the API does not send it. */
  awsFigureFindings?: number | null;
  /** The account's EC2 rightsizing state now. Absent while the feature is off, or when it isn't fully recognized. */
  ec2Rightsizing?: Ec2RightsizingAccountState;
  bySeverity: {
    high: number;
    medium: number;
    low: number;
  };
}

/** GET /cost-recommendations/stats `ec2_rightsizing` (backend compute-optimizer-view.service.ts). Keys and dates only: the words are the page's. */
export interface Ec2RightsizingAccountState {
  entitled: boolean;
  planHold: 'payment' | 'subscription_inactive' | null;
  regionAvailable: boolean;
  updatePrompt: boolean;
  readiness:
    | 'not_available_in_region' | 'update_required' | 'not_capable' | 'unknown_role' | 'not_enrolled'
    | 'enrollment_pending' | 'enrollment_failed' | 'active_not_ready' | 'available' | 'couldnt_check' | null;
  /** The one message that applies, in the approved order. */
  messageKey:
    | 'plan' | 'not_available_in_region' | 'update_connection' | 'policies_incomplete' | 'access_denied_hold' | 'transient_hold'
    | 'couldnt_check' | 'turn_on_compute_optimizer' | 'turning_on' | 'enrollment_failed' | 'still_analysing' | 'not_checked' | 'available';
  /** Only while it runs. */
  hold: { reason: 'not_enrolled' | 'access_denied' | 'transient'; until: string } | null;
  failure: 'access_denied' | 'rate_limited' | 'timeout' | 'too_many_resources' | 'error' | null;
  checkedAt: string | null;
  /** When the role's policies were last compared; only while they couldn't be read. */
  policyCheckedAt: string | null;
  /** The viewer is an owner. */
  owner: boolean;
  /** The latest evaluation among the open rightsizing findings shown. */
  findingsEvaluatedAt: string | null;
  /** Open rightsizing findings exist that the plan hides. */
  hiddenFindings: boolean;
}

export interface AnalysisResult {
  recommendationsFound: number;
  totalPotentialSavings: number;
  bySeverity: {
    high: number;
    medium: number;
    low: number;
  };
  timestamp: string;
  // From the run record (PR 1). Absent from an older backend; counts null when not known, never 0.
  runState?: 'completed' | 'partial';
  unknownResourceCount?: number | null;
  counts?: AnalysisCounts | null;
  /** The scan result banner: this run's row id (null when it couldn't be created) and its facts. */
  runId?: string | null;
  result?: CostRunResult | null;
}

/** How one analysis's findings ended (POST /analyze `counts`). */
export interface AnalysisCounts {
  detected: number;
  new: number;
  refreshed: number;
  suppressedResolved: number;
  suppressedDismissed: number;
  duplicate: number;
  persisted: number;
}

// DORA Metrics Types
export type BenchmarkLevel = 'elite' | 'high' | 'medium' | 'low';
export type TrendDirection = 'improving' | 'stable' | 'declining';
export type DateRangeOption = '7d' | '30d' | '90d';

export interface DORAMetric {
  value: number;
  unit: string;
  benchmark: BenchmarkLevel;
  isCustomBenchmark?: boolean;
  trend: TrendDirection;
  breakdown?: { [key: string]: number };
  description?: string;
}

export interface DORAMetricsData {
  deploymentFrequency: DORAMetric;
  leadTime: DORAMetric;
  changeFailureRate: DORAMetric;
  mttr: DORAMetric;
  period: {
    start: string;
    end: string;
    days: number;
  };
}

export interface DORAMetricsResponse {
  success: boolean;
  data: DORAMetricsData;
}

export interface DORAMetricsFilters {
  dateRange?: DateRangeOption;
  serviceId?: string;
  teamId?: string;
  environment?: string;
}

// Alert History Types
export type AlertSeverity = 'critical' | 'warning';
export type AlertStatus = 'firing' | 'acknowledged' | 'resolved';

export interface Alert {
  id: string;
  alertName: string;
  serviceId?: string;
  serviceName?: string;
  severity: AlertSeverity;
  status: AlertStatus;
  description: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startedAt: string;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  resolvedAt?: string;
  durationMinutes?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AlertStats {
  total: number;
  active: number;
  acknowledged: number;
  resolved: number;
  criticalCount: number;
  warningCount: number;
  avgResolutionTime: number;
}

export interface AlertFilters {
  dateRange?: DateRangeOption;
  serviceId?: string;
  severity?: AlertSeverity;
  status?: AlertStatus;
}

export interface AlertHistoryResponse {
  success: boolean;
  data: Alert[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface AlertStatsResponse {
  success: boolean;
  data: AlertStats;
}

// =====================================================
// DEPENDENCY MANAGEMENT TYPES
// =====================================================

export type DependencyType = 'runtime' | 'data' | 'deployment' | 'shared-lib';

export interface ServiceDependency {
  id: string;
  organizationId: string;
  sourceServiceId: string;
  targetServiceId: string;
  sourceServiceName?: string;
  targetServiceName?: string;
  sourceServiceStatus?: string;
  targetServiceStatus?: string;
  dependencyType: DependencyType;
  description?: string;
  isCritical: boolean;
  metadata?: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDependencyPayload {
  sourceServiceId: string;
  targetServiceId: string;
  dependencyType: DependencyType;
  description?: string;
  isCritical?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UpdateDependencyPayload {
  dependencyType?: DependencyType;
  description?: string;
  isCritical?: boolean;
  metadata?: Record<string, unknown>;
}

export interface DependencyFilters {
  sourceServiceId?: string;
  targetServiceId?: string;
  dependencyType?: DependencyType;
  isCritical?: boolean;
}

export interface DependencyGraphNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: {
    label: string;
    status?: string;
    owner?: string;
    template?: string;
  };
}

export interface DependencyGraphEdge {
  id: string;
  source: string;
  target: string;
  type?: string;
  label?: string;
  animated?: boolean;
  data?: {
    dependencyType?: string;
    isCritical?: boolean;
    description?: string;
  };
}

export interface DependencyGraph {
  nodes: DependencyGraphNode[];
  edges: DependencyGraphEdge[];
}

export interface ImpactAnalysisDependency {
  id: string;
  name: string;
  dependencyType: string;
  isCritical: boolean;
}

export interface ImpactAnalysis {
  serviceId: string;
  serviceName: string;
  upstreamDependencies: ImpactAnalysisDependency[];
  downstreamDependencies: ImpactAnalysisDependency[];
  totalUpstream: number;
  totalDownstream: number;
  totalAffectedIfFails: number;
  criticalPath: boolean;
}

export interface CircularDependencyService {
  serviceId: string;
  serviceName: string;
}

export interface CircularDependency {
  cycle: CircularDependencyService[];
  path: string;
  dependencyIds: string[];
  severity: string;
}

/** Why a check couldn't run (backend cost-analysis-outcome.ts): a class, never error text. */
export type CheckFailureReason = 'permissions' | 'rate_limited' | 'timeout' | 'too_many_resources' | 'error';

/**
 * The scan result banner's facts for ONE manual run (backend cost-run-result.ts):
 * GET /analysis-runs/my-result, and POST /analyze's `result`. Built by the
 * server from that run's own record, never from live totals.
 */
export interface CostRunResult {
  /** null only when the run's row couldn't be created: that result is shown for the session and never acknowledged. */
  id: string | null;
  state: 'running' | 'completed' | 'partial' | 'failed' | 'interrupted';
  completedAt: string | null;
  checksTotal: number;
  checksRan: number;
  /** Largest count first. */
  failedChecks: { reason: CheckFailureReason; count: number }[];
  /** Display names of the services whose checks ran. */
  services: string[];
  newCount: number | null;
  openCount: number | null;
  /** openCount - newCount; null when either is unknown. */
  stillOpen: number | null;
  /** Resources the checks that ran couldn't fully evaluate (the run's unknown_resource_count); above 0 = amber. null when not recorded. */
  unknownResourceCount: number | null;
  /** A failed or interrupted run's fixed text; null otherwise. */
  message: string | null;
  /** Only for a failure known to happen before anything was written. */
  findingsUnchanged: boolean;
  /**
   * C4b-on ON-7: the state this run's EC2 rightsizing check recorded, as sent, known or not (lib/ec2-rightsizing-run.ts
   * classifies it); null when it recorded none. Absent when the run has no such check.
   */
  ec2RightsizingState?: string | null;
}
