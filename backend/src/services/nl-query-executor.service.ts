/**
 * Ask AI (NL query) executor: runs one validated intent against this
 * organization's data and says exactly what the answer is based on.
 *
 * Every target is gathered as a shared ContextSection (ai-context-contract.ts),
 * and the result's `outcome` comes from that section's state, so the UI can
 * tell "we checked and found nothing" (no_results) from "we could not answer"
 * (unavailable / not_supported / error):
 *   answered      = evidence obtained (including an actual $0 spend)
 *   no_results    = the query ran over available data and matched nothing
 *   unavailable   = the data source has nothing to query (e.g. no AWS connection)
 *   not_supported = DevControl has no evidence for this kind of question
 *   error         = the query failed; never reported as an empty result
 *
 * Costs come from the PR #135 evidence-aware cost path
 * (AIChatContextRepository.gatherCostContext() -> spendSection()), not from
 * getMonthlySpendWithFallback() and not from aws_resources: actual Cost
 * Explorer spend (including $0 and net-negative) stays actual, the inventory
 * estimate is labeled an estimate, and missing data is never $0.
 *
 * Every query is scoped to the organizationId passed in, which the route
 * takes from the authenticated request -- never from the question or the
 * parser. All values are bound parameters.
 */

import { Pool } from 'pg';
import {
  collectSection,
  hasEvidence,
  notSupported,
  type ContextDataState,
  type ContextSection,
  type EvidencePeriod,
  type EvidenceProvenance,
} from './ai-context-contract';
import { AIChatContextRepository } from '../repositories/ai-chat-context.repository';
import { spendSection, type SpendEvidence } from './cost-context-sections';
import { lastIncludedDay } from './ai-chat.service';
import { monthHasUnfinishedDays, monthOnly } from './cost-month-state';
import { COST_CURRENCY_NOT_SHOWN_TEXT, CURRENCY_NOT_USD } from './cost-currency';
import { describeIntent, validateIntent, type ValidatedIntent } from './nl-query-guard';
import type { NLQueryIntent } from './nl-query.service';
import {
  aggregateInventoryCosts,
  formatInventoryUsd,
  inventoryCost,
  inventoryCostColumns,
  inventoryCostShortText,
  inventoryCoverageText,
  inventoryRunRateCoverageText,
  inventoryTotalBasis,
  type InventoryCost,
} from './inventory-cost';

export type NLQueryOutcome = 'answered' | 'no_results' | 'unavailable' | 'not_supported' | 'error';

/** The evidence behind an answer -- a subset of the section it came from. */
export interface NLQueryEvidence {
  state: ContextDataState;
  source: string;
  provenance: EvidenceProvenance | null;
  period: EvidencePeriod | null;
  asOf: string | null;
  reason: string | null;
}

export interface NLQueryResultData {
  type: 'resources' | 'costs' | 'deployments' | 'services' | 'none';
  outcome: NLQueryOutcome;
  rows: any[];
  summary: string;
  columns: string[];
  evidence: NLQueryEvidence;
}

export interface NLQueryResult {
  /** The validated intent, with a deterministic explanation (never model-written text). */
  intent: { target: string; filters: Record<string, unknown>; explanation: string };
  data: NLQueryResultData;
  executedAt: Date;
  rowCount: number;
  executionMs: number;
}

const INVENTORY_SOURCE = 'DevControl resource inventory';
const RESULT_LIMIT = 25;

type Rows = Record<string, unknown>[];

function money(amount: number): string {
  const abs = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return amount < 0 ? `-$${abs}` : `$${abs}`;
}

/**
 * Review N-4: the cost filter note names each left-out kind in the pricing rule's own terms --
 * an unpriced row is "no price", a stopped one "not running", a VPC "no direct charge" -- never
 * all of them "with no price".
 */
const COST_FILTER_EXCLUDED_WORDS: Record<Exclude<InventoryCost['kind'], 'priced'>, string> = {
  no_price: 'no price',
  not_running: 'not running',
  no_direct_charge: 'no direct charge',
  no_billable_usage: 'no billable usage',
};

/** "; N excluded: 2 no price, 1 not running, 1 no direct charge" (empty when none was left out). */
export function costFilterExcludedText(costs: readonly InventoryCost[]): string {
  const counts = new Map<string, number>();
  for (const c of costs) if (c.kind !== 'priced') counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return '';
  const parts = (Object.keys(COST_FILTER_EXCLUDED_WORDS) as Array<keyof typeof COST_FILTER_EXCLUDED_WORDS>)
    .filter((k) => counts.has(k))
    .map((k) => `${counts.get(k)} ${COST_FILTER_EXCLUDED_WORDS[k]}`);
  return `; ${total} excluded: ${parts.join(', ')}`;
}

/**
 * Review N-7: the inventory run-rate figure. The repository rounds the priced total to cents, so
 * a lone sub-cent Lambda arrives here as 0 with K >= 1 priced. Every priced figure is above $0
 * (inventory-cost.ts: RDS instance hours, an EBS size above 0, Lambda only with invocations above
 * 0), so a $0 total over K >= 1 priced resources is a positive amount under half a cent: it reads
 * with formatInventoryUsd's sub-cent rule, "<$0.01", never "$0.00". With no priced resource the
 * figure is what it is.
 */
const SOME_POSITIVE_SUB_CENT_AMOUNT = Number.MIN_VALUE; // any amount in (0, 0.005) formats alike

export function runRateFigureText(amount: number, pricedResources: number | null): string {
  if (amount === 0 && (pricedResources ?? 0) > 0) return formatInventoryUsd(SOME_POSITIVE_SUB_CENT_AMOUNT);
  return formatInventoryUsd(amount);
}

function evidenceOf(section: ContextSection<unknown>): NLQueryEvidence {
  return {
    state: section.state,
    source: section.source,
    provenance: hasEvidence(section) ? section.provenance : null,
    period: section.period,
    asOf: section.asOf,
    reason: section.reason,
  };
}

/** Bound-parameter builder: every value added returns its own $n, so placeholders always equal bindings. */
class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export class NLQueryExecutorService {
  private costContext: AIChatContextRepository;

  constructor(private pool: Pool) {
    this.costContext = new AIChatContextRepository(pool);
  }

  /** A question rejected before execution (unsupported kind or invalid intent). */
  notSupportedResult(message: string, _intent?: NLQueryIntent | null): NLQueryResult {
    const section = notSupported<never>({ source: 'Ask AI' }, message);
    return {
      intent: { target: 'none', filters: {}, explanation: 'Not something Ask AI can answer' },
      data: { type: 'none', outcome: 'not_supported', rows: [], summary: message, columns: [], evidence: evidenceOf(section) },
      executedAt: new Date(),
      rowCount: 0,
      executionMs: 0,
    };
  }

  /** Ask AI itself couldn't run (no model, or the model call failed): unavailable, nothing queried. */
  unavailableResult(): NLQueryResult {
    const message = 'Ask AI is temporarily unavailable.';
    return {
      intent: { target: 'none', filters: {}, explanation: 'Ask AI is temporarily unavailable' },
      data: {
        type: 'none',
        outcome: 'unavailable',
        rows: [],
        summary: message,
        columns: [],
        evidence: { state: 'unavailable', source: 'Ask AI', provenance: null, period: null, asOf: null, reason: message },
      },
      executedAt: new Date(),
      rowCount: 0,
      executionMs: 0,
    };
  }

  async execute(parsed: NLQueryIntent, organizationId: string): Promise<NLQueryResult> {
    const start = Date.now();
    const validation = validateIntent(parsed);
    if (!validation.ok) return this.notSupportedResult(validation.reason, parsed);

    const intent = validation.intent;
    const data = await this.run(intent, organizationId);
    return {
      intent: { target: intent.target, filters: { ...intent.filters }, explanation: describeIntent(intent) },
      data,
      executedAt: new Date(),
      rowCount: data.rows.length,
      executionMs: Date.now() - start,
    };
  }

  private async run(intent: ValidatedIntent, organizationId: string): Promise<NLQueryResultData> {
    switch (intent.target) {
      case 'infrastructure': return this.queryResources(intent, organizationId);
      case 'services':       return this.queryServices(intent, organizationId);
      case 'deployments':    return this.queryDeployments(intent, organizationId);
      case 'costs':          return this.queryCosts(organizationId);
    }
  }

  /** Map a row section to a result: evidence with rows -> answered, evidence without -> no_results. */
  private rowResult(
    type: NLQueryResultData['type'],
    section: ContextSection<Rows>,
    columns: string[],
    summarize: (rows: Rows) => string,
    empty: string
  ): NLQueryResultData {
    const evidence = evidenceOf(section);
    if (!hasEvidence(section)) {
      const outcome: NLQueryOutcome = section.state === 'error' ? 'error' : section.state === 'not_supported' ? 'not_supported' : 'unavailable';
      const summary = section.state === 'error'
        ? `${section.source} could not be retrieved. Please try again.`
        : `${section.source} is not available: ${section.reason ?? 'no data source'}.`;
      return { type, outcome, rows: [], summary, columns, evidence };
    }
    const rows = section.data;
    return rows.length === 0
      ? { type, outcome: 'no_results', rows: [], summary: empty, columns, evidence }
      : { type, outcome: 'answered', rows, summary: summarize(rows), columns, evidence };
  }

  // ── RESOURCES ──────────────────────────────────────────────────────────────

  private async queryResources(intent: ValidatedIntent, organizationId: string): Promise<NLQueryResultData> {
    const f = intent.filters;
    const p = new Params();
    const conditions: string[] = [`organization_id = ${p.add(organizationId)}`];

    if (f.resourceType !== undefined) conditions.push(`resource_type::text ILIKE ${p.add(`%${f.resourceType}%`)}`);
    if (f.status !== undefined) {
      conditions.push(`status::text ILIKE ${p.add(f.status)}`);
    } else {
      // "Show me my resources" means current infrastructure; terminated ones only when asked for.
      conditions.push(`status != 'terminated'`);
    }
    if (f.awsRegion !== undefined) conditions.push(`region::text ILIKE ${p.add(f.awsRegion)}`);
    if (f.encrypted !== undefined) conditions.push(`is_encrypted = ${p.add(f.encrypted)}`);
    if (f.hasBackup !== undefined) conditions.push(`has_backup = ${p.add(f.hasBackup)}`);
    if (f.publicAccess !== undefined) conditions.push(`is_public = ${p.add(f.publicAccess)}`);
    // Cost filters (placeholder-costs PR 2, D5) are applied to the shared pricing rule's figure,
    // never to the stored estimated_monthly_cost (mostly flat placeholders): only a priced
    // resource can match, and the summary says how many unpriced ones were left out.
    const costFiltered = f.costMin !== undefined || f.costMax !== undefined;

    let excludedByCostFilter = '';
    const section = await collectSection<Rows>(
      {
        source: INVENTORY_SOURCE,
        provenance: 'actual',
        period: { kind: 'point_in_time' },
        coverage: "resources found by DevControl's discovery of the connected AWS account; a monthly cost is shown only where DevControl can price the resource (us-east-1 list-price estimates, not AWS billing), otherwise it reads \"No price\"",
      },
      async () => {
        const result = await this.pool.query(
          `SELECT
             id,
             resource_name,
             resource_id,
             tags->>'environment' AS environment,
             ${inventoryCostColumns()}
           FROM aws_resources
           WHERE ${conditions.join(' AND ')}`,
          p.values
        );
        const now = new Date();
        const costed = result.rows.map((row) => ({ row, cost: inventoryCost(row, now) }));
        const inRange = (c: InventoryCost) =>
          c.kind === 'priced' &&
          (f.costMin === undefined || c.amount >= f.costMin) &&
          (f.costMax === undefined || c.amount <= f.costMax);
        const matching = costFiltered ? costed.filter(({ cost }) => inRange(cost)) : costed;
        excludedByCostFilter = costFiltered ? costFilterExcludedText(costed.map(({ cost }) => cost)) : '';
        // Priced figures first (largest first), then everything else by name: an unpriced
        // resource never sorts as $0.
        const amountOf = (c: InventoryCost) => (c.kind === 'priced' ? c.amount : null);
        matching.sort((a, b) => {
          const x = amountOf(a.cost);
          const y = amountOf(b.cost);
          if (x !== null && y !== null && x !== y) return y - x;
          if ((x === null) !== (y === null)) return x === null ? 1 : -1;
          return String(a.row.resource_name ?? '').localeCompare(String(b.row.resource_name ?? '')) || String(a.row.id).localeCompare(String(b.row.id));
        });
        if (matching.length === 0) {
          // No match only means "none" if there is an inventory to search.
          const inventory = await this.pool.query(
            'SELECT COUNT(*) AS count FROM aws_resources WHERE organization_id = $1',
            [organizationId]
          );
          if (parseInt(inventory.rows[0]?.count ?? '0', 10) === 0) {
            return {
              state: 'unavailable',
              reason: 'no resources have been discovered for this organization yet (connect an AWS account or run discovery)',
            };
          }
        }
        // Column order matches `columns` below (the UI renders row values in order). The row
        // carries the rule's words or labelled figure (cost) and its kind; never the stored figure.
        const rows = matching.slice(0, RESULT_LIMIT).map(({ row, cost }) => ({
          resource_name: row.resource_name,
          resource_type: row.resource_type,
          region: row.region,
          status: row.status,
          cost: inventoryCostShortText(cost),
          cost_kind: cost.kind,
          id: row.id,
          resource_id: row.resource_id,
          environment: row.environment,
          total_matching: matching.length,
          _cost: cost,
        }));
        return { state: 'available', data: rows, asOf: new Date().toISOString() };
      }
    );

    const filterNote = () => (costFiltered
      ? ` Cost filters match priced resources only${excludedByCostFilter}.`
      : '');
    const result = this.rowResult(
      'resources',
      section,
      ['Resource', 'Type', 'Region', 'Status', 'Est. Monthly Cost'],
      rows => {
        const total = parseInt(String(rows[0].total_matching ?? rows.length), 10);
        const shown = total > rows.length ? `Showing ${rows.length} of ${total} matching resources` : `Found ${rows.length} matching resource${rows.length !== 1 ? 's' : ''}`;
        const costs = rows.map(r => r._cost as InventoryCost);
        const sum = aggregateInventoryCosts(costs);
        const coverage = inventoryCoverageText(sum);
        if (sum.amount === null) {
          return `${shown}. None of these has a defensible price, so no cost estimate is given (${coverage}).${filterNote()}`;
        }
        return (
          `${shown}. Estimated monthly cost of the priced resources shown: ${formatInventoryUsd(sum.amount)}/mo ` +
          `(${inventoryTotalBasis(sum)}, not AWS billing; ${coverage}).${filterNote()}`
        );
      },
      `No resources in your current inventory matched this query.${costFiltered ? ' Cost filters match priced resources only.' : ''}`
    );
    // The rule's object stays server-side: only its words and kind are returned.
    return { ...result, rows: result.rows.map(({ _cost, ...row }) => row) };
  }

  // ── SERVICES ───────────────────────────────────────────────────────────────

  private async queryServices(intent: ValidatedIntent, organizationId: string): Promise<NLQueryResultData> {
    const f = intent.filters;
    const p = new Params();
    const conditions: string[] = [`organization_id = ${p.add(organizationId)}`];
    if (f.status !== undefined) conditions.push(`status = ${p.add(f.status)}`);
    if (f.template !== undefined) conditions.push(`template = ${p.add(f.template)}`);

    const section = await collectSection<Rows>(
      { source: 'DevControl service catalog', provenance: 'actual', period: { kind: 'point_in_time' } },
      async () => {
        const result = await this.pool.query(
          `SELECT name, template, status, owner, created_at, id
           FROM services
           WHERE ${conditions.join(' AND ')}
           ORDER BY name ASC
           LIMIT ${RESULT_LIMIT}`,
          p.values
        );
        return { state: 'available', data: result.rows, asOf: new Date().toISOString() };
      }
    );

    return this.rowResult(
      'services',
      section,
      ['Service', 'Template', 'Status', 'Owner', 'Created'],
      rows => `Found ${rows.length} service${rows.length !== 1 ? 's' : ''}${rows.length === RESULT_LIMIT ? ` (showing the first ${RESULT_LIMIT})` : ''}.`,
      'No services registered in DevControl matched this query.'
    );
  }

  // ── DEPLOYMENTS ────────────────────────────────────────────────────────────

  private async queryDeployments(intent: ValidatedIntent, organizationId: string): Promise<NLQueryResultData> {
    const f = intent.filters;
    const p = new Params();
    const conditions: string[] = [`d.organization_id = ${p.add(organizationId)}`];
    if (f.status !== undefined) conditions.push(`d.status = ${p.add(f.status)}`);
    if (f.environment !== undefined) conditions.push(`d.environment = ${p.add(f.environment)}`);
    if (f.dateRangeDays !== undefined) conditions.push(`d.deployed_at > NOW() - make_interval(days => ${p.add(f.dateRangeDays)})`);

    const section = await collectSection<Rows>(
      { source: 'DevControl deployment records', provenance: 'actual' },
      async () => {
        const result = await this.pool.query(
          `SELECT s.name AS service_name, d.environment, d.status, d.deployed_by, d.deployed_at, d.aws_region, d.id
           FROM deployments d
           JOIN services s ON s.id = d.service_id AND s.organization_id = d.organization_id
           WHERE ${conditions.join(' AND ')}
           ORDER BY d.deployed_at DESC
           LIMIT ${RESULT_LIMIT}`,
          p.values
        );
        return { state: 'available', data: result.rows, asOf: new Date().toISOString() };
      }
    );

    return this.rowResult(
      'deployments',
      section,
      ['Service', 'Environment', 'Status', 'Deployed By', 'Deployed At'],
      rows => `Found ${rows.length} deployment${rows.length !== 1 ? 's' : ''}${rows.length === RESULT_LIMIT ? ` (showing the most recent ${RESULT_LIMIT})` : ''}.`,
      'No deployments recorded in DevControl matched this query.'
    );
  }

  // ── COSTS ──────────────────────────────────────────────────────────────────

  private async queryCosts(organizationId: string): Promise<NLQueryResultData> {
    let section: ContextSection<SpendEvidence>;
    try {
      const { costs } = await this.costContext.gatherCostContext(organizationId);
      section = await spendSection(costs);
    } catch (error: unknown) {
      section = await collectSection<SpendEvidence>({ source: 'AWS Cost Explorer' }, async () => { throw error; });
    }

    const evidence = evidenceOf(section);
    const columns = ['AWS Service', 'Month-to-Date Spend', 'Share'];

    if (!hasEvidence(section)) {
      return section.state === 'error'
        ? { type: 'costs', outcome: 'error', rows: [], columns, evidence, summary: 'Cost data could not be retrieved. Please try again.' }
        : {
            type: 'costs',
            outcome: 'unavailable',
            rows: [],
            columns,
            evidence,
            summary: `Cost data is not available: ${section.reason ?? 'no AWS Cost Explorer result and no inventory estimate'}. This is missing data, not a $0 spend.`,
          };
    }

    const d = section.data;
    const month = d.monthState;
    if (d.basis === 'billed_month_to_date' && month?.state === 'no_billed_days_yet') {
      const last = lastIncludedDay(month.period.endExclusive);
      return {
        type: 'costs',
        outcome: 'unavailable',
        rows: [],
        columns,
        evidence,
        summary: `No billed days yet for the current UTC month (${month.period.start}${last !== month.period.start ? ` through ${last}` : ''}): AWS Cost Explorer has not reported any ${monthOnly(month.period.month)} charges. This is missing data, not a $0 spend.`,
      };
    }
    if (month?.reason?.code === CURRENCY_NOT_USD) {
      return { type: 'costs', outcome: 'unavailable', rows: [], columns, evidence, summary: COST_CURRENCY_NOT_SHOWN_TEXT };
    }
    if (d.amount === null) {
      return { type: 'costs', outcome: 'unavailable', rows: [], columns, evidence, summary: `Cost data is not available: ${month?.reason?.text ?? 'no usable amount'}. This is missing data, not a $0 spend.` };
    }
    if (d.basis === 'estimated_monthly_run_rate') {
      // PR 1 review RC-N2 (PR 2 item 7): the total's basis comes from the shared rule, so a total
      // that sums a Lambda figure says "Lambda before free tier"; coverage is K of N priced.
      const estimateCoverage = d.estimateCoverage ?? null;
      const basis = estimateCoverage ? inventoryTotalBasis(estimateCoverage) : 'us-east-1 list-price estimate';
      const coverage = estimateCoverage
        ? ` ${inventoryRunRateCoverageText(estimateCoverage)}${estimateCoverage.totalResources > estimateCoverage.pricedResources ? '; the others have no price and are not included' : ''}.`
        : section.state === 'partial' && section.completeness
          ? ` Estimated from ${section.completeness.received} of ${section.completeness.expected} priced; the others have no price and are not included.`
          : '';
      return {
        type: 'costs',
        outcome: 'answered',
        rows: [],
        columns: [],
        evidence,
        summary:
          'AWS Cost Explorer billing data is not available for this organization. ' +
          `Inventory-derived estimated monthly run-rate: approximately ${runRateFigureText(d.amount, estimateCoverage?.pricedResources ?? null)}/month -- DevControl ${basis} for the discovered resources it can price, not AWS billed spend.${coverage}`,
      };
    }

    const period = section.period?.kind === 'range'
      ? ` (${section.period.start} through ${lastIncludedDay(section.period.endExclusive)})`
      : '';
    const credit = d.amount < 0 ? ' (net negative: credits and refunds exceed charges)' : '';
    const inProgress = monthHasUnfinishedDays(month)
      ? ' The latest days are still updating in AWS Cost Explorer, so this figure is incomplete and may change.'
      : d.lastDayInProgress ? ' The current day is still being billed.' : '';
    const rows = (d.topServices ?? []).map(s => ({
      service: s.service,
      month_to_date_spend: money(s.amount),
      share: s.sharePercent === null ? '—' : `${s.sharePercent.toFixed(1)}%`,
    }));
    return {
      type: 'costs',
      outcome: 'answered',
      rows,
      columns,
      evidence,
      summary: `AWS Cost Explorer month-to-date spend${period}: ${money(d.amount)}${credit}.${inProgress}`,
    };
  }
}
