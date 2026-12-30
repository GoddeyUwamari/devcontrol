/**
 * Child process of aws-account-rollout.db.test.ts (M8 V1-A). Loads ONE source tree, today's
 * release or this branch, against the database as it stands, and reports what members and
 * viewers get:
 *
 *   1. writes, with that tree's own writers, what a scan writes (when asked to);
 *   2. serves that tree's real routes behind its real authentication, on loopback;
 *   3. calls every GET route, and the row-returning PATCH, PUT and POST routes, as each role.
 *
 * Prints one JSON line: which answers held the account ID or a stored reference (never the text).
 * Nothing but loopback can be reached, and no .env is read: the parent gives the environment.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const { src, cache, org, account, users, write } = JSON.parse(process.env.PROBE_SPEC);

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null ? (first.path ? 'localhost' : first.host || 'localhost') : typeof args[1] === 'string' ? args[1] : 'localhost';
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    process.nextTick(() => this.destroy(new Error('no network in this probe')));
    return this;
  }
  return connect.apply(this, args);
};

Module._extensions['.ts'] = (module, file) => {
  const source = fs.readFileSync(file, 'utf8');
  const cached = path.join(cache, crypto.createHash('sha256').update(source).digest('hex') + '.js');
  if (!fs.existsSync(cached)) {
    const { outputText } = ts.transpileModule(source, {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, experimentalDecorators: true, resolveJsonModule: true },
    });
    fs.writeFileSync(cached, outputText);
  }
  module._compile(fs.readFileSync(cached, 'utf8'), file);
};
// Its log lines are not the answer.
const print = process.stdout.write.bind(process.stdout);
for (const level of ['log', 'info', 'warn', 'error', 'debug']) console[level] = () => undefined;

const load = (name) => require(path.join(src, name));

async function writeAsScan() {
  const { pool } = load('config/database');
  const fence = load('services/aws-connection-fence');
  const leases = load('services/scan-lease');
  const { SCAN_KIND_DISCOVERY } = load('services/scan-session');
  const tagged = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('app.current_organization_id', $1, false)`, [org]);
      return await fn(client);
    } finally {
      client.release();
    }
  };
  const connection = await tagged((c) => fence.currentConnectionIdentity(c, org));
  const lease = await tagged((c) => leases.acquireScanLease(c, { organizationId: org, awsAccountId: account, scanKind: SCAN_KIND_DISCOVERY, connection }, 'probe'));
  if (!lease) throw new Error('another scan holds the lease');
  try {
    await writeUnder(lease, connection, pool, leases, tagged);
  } finally {
    await tagged((c) => leases.releaseLease(c, lease));
  }
}

async function writeUnder(lease, connection, pool, leases, tagged) {
  const discovery = new (load('services/awsResourceDiscovery').AWSResourceDiscoveryService)(pool);
  const rec = (id) => ({ resource_id: id, resource_name: id, resource_type: 'EC2', issue: 'EC2 instance idle v1a', description: 'd', potential_savings: 10, severity: 'LOW', aws_region: 'us-east-1' });
  const { ComplianceFrameworksRepository } = load('repositories/compliance-frameworks.repository');
  await tagged(async (client) => {
    const fenced = (fn) => leases.withFencedTransaction(client, lease, () => fn(client));
    const resource = {
      organization_id: org, resource_arn: 'arn:aws:s3:::rollout', resource_id: 'rollout', resource_name: 'rollout', resource_type: 's3', region: 'us-east-1',
      status: 'active', metadata: { object_count: 0 }, compliance_issues: [], estimated_monthly_cost: 1,
    };
    const totals = { created: 0, updated: 0 };
    // The branch claims before it upserts, so its batches also take the workspace and each item's ARN (7 parameters, not 5).
    if (discovery.upsertFenced.length > 5) await discovery.upsertFenced(fenced, org, [resource], (r) => r.resource_arn, (r, c, key) => discovery.upsertResource(c, r, key), totals);
    else await discovery.upsertFenced(fenced, [resource], (r, c) => discovery.upsertResource(c, r), totals);
    await fenced((c) => discovery.insertFailedJob(c, org, ['s3'], 'x'));
    const framework = await client.query(`SELECT id::text AS id FROM compliance_frameworks WHERE organization_id = $1 LIMIT 1`, [org]);
    await fenced((c) => new ComplianceFrameworksRepository(pool).createScan({ organization_id: org, framework_id: framework.rows[0].id, scan_type: 'manual' }, c));
  });
  await new (load('repositories/cost-recommendations.repository').CostRecommendationsRepository)().reconcileActiveRecommendations(
    org, [{ issue: 'EC2 instance idle v1a', success: true, recommendations: [rec('i-rollout')] }], undefined, lease);
  await new (load('repositories/account-security-findings.repository').AccountSecurityFindingsRepository)().reconcileScan(org, new Date(), [
    { findingKey: 'root-mfa', category: 'iam', severity: 'high', title: 't', recommendation: 'r', resourceIdentifier: 'root' },
  ], ['iam'], 'us-east-1', lease);
  await new (load('repositories/cost-analysis-runs.repository').CostAnalysisRunsRepository)().createFenced(org, { source: 'manual' }, { lease });
  await new (load('repositories/soc2-evidence.repository').Soc2EvidenceRepository)(pool).persistComputation(org, [{
    organization_id: org, criterion_id: 'CC6.1', resource_arn: null, resource_type: 's3', provenance: 'OBSERVED', result: 'SUPPORTS',
    observed_at: new Date(), collected_at: new Date(), source: { kind: 'x' }, explanation: 'e',
  }], [], [{
    organization_id: org, criterion_id: 'CC6.1', disposition_class: 'A_OBSERVABLE', evidence_summary: { supports: 1, contradicts: 0, unknown: 0 }, customer_evidence_ids: [], computed_at: new Date(),
  }], lease);
  await new (load('repositories/security-hub-findings.repository').SecurityHubFindingsRepository)().upsertFindings(org, [{
    findingId: 'hub-1', productArn: 'p', region: 'us-east-1', title: 't', severity: 'high', complianceStatus: 'FAILED', recordState: 'ACTIVE', workflowStatus: 'NEW',
    securityControlId: 'IAM.5', associatedStandardIds: [], relatedRequirements: [], resourceType: null, resourceId: null,
    securityHubCreatedAt: new Date().toISOString(), securityHubUpdatedAt: new Date().toISOString(),
  }], connection);
  await new (load('repositories/security-hub-state.repository').SecurityHubStateRepository)().markSyncStarted(org, connection);
  if (!(await new (load('services/risk-tracking.service').RiskTrackingService)(pool).storeDailySnapshot(org))) throw new Error('no risk snapshot written');
}

/** Every route of an Express 4 router: [method, path]. */
function routesOf(router, prefix = '') {
  return router.stack.flatMap((layer) => {
    if (layer.route) return Object.keys(layer.route.methods).flatMap((m) => [].concat(layer.route.path).map((p) => [m, prefix + p]));
    if (!layer.handle?.stack) return [];
    const mount = layer.regexp.fast_slash ? '' : layer.regexp.source.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/').replace(/\\/g, '');
    return routesOf(layer.handle, prefix + mount);
  });
}

async function main() {
  if (write) await writeAsScan();

  const express = require('express');
  const jwt = require('jsonwebtoken');
  const { pool } = load('config/database');
  const app = express();
  app.use(express.json());
  app.use('/api', load('routes/index').default);
  app.use('/api/cost-anomalies', load('routes/cost-anomalies.routes').createCostAnomaliesRoutes());
  app.use('/api/anomalies', load('routes/anomalies.routes').createAnomaliesRoutes(pool));
  app.use('/api/forecast', load('routes/forecast.routes').createForecastRoutes(pool));
  app.use('/api/remediation', load('routes/remediation.routes').createRemediationRoutes(pool));
  app.use('/api/compliance', load('routes/compliance.routes').createComplianceRoutes(pool));
  app.use('/api/slos', load('routes/slo.routes').createSloRoutes(pool));
  for (const name of ['observability', 'observability-alarms', 'observability-resources']) app.use('/api/observability', load(`routes/${name}.routes`).default);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ success: false }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const admin = await pool.connect();
  await admin.query('RESET ROLE');
  await admin.query('SET ROLE NONE');
  const ids = [org];
  const refs = new Set();
  for (const t of ['aws_resources', 'cost_recommendations', 'account_security_findings', 'compliance_scans', 'cost_analysis_runs', 'compliance_frameworks', 'resource_discovery_jobs']) {
    const { rows } = await admin.query(`SELECT to_jsonb(t) AS r FROM ${t} t WHERE organization_id = $1`, [org]);
    if (rows[0]) ids.push(rows[0].r.id);
    for (const { r } of rows) if (r.aws_account_ref) refs.add(r.aws_account_ref);
  }
  admin.release(true);

  const all = routesOf(app._router);
  // Streams never end; sign-in, public and payment routes are not about AWS rows.
  const skip = /\/(stream|events\/live)|^\/api\/(auth|stripe|payments|refunds|billing|newsletter)\b|\*/;
  const calls = [];
  for (const [method, route] of all) {
    if (skip.test(route)) continue;
    const reads = method === 'get';
    const changes = ['patch', 'put', 'post'].includes(method) && /^\/api\/(cost-recommendations|compliance-frameworks|security\/account-findings|aws-resources|services)\b/.test(route) && !/discover|analy[sz]e/.test(route);
    if (!reads && !changes) continue;
    for (const id of /:/.test(route) ? ids : ['']) calls.push([method, route, route.replace(/:\w+(\([^)]*\))?\??/g, id)]);
  }
  calls.sort((a, b) => (a[0] === 'get' ? 0 : 1) - (b[0] === 'get' ? 0 : 1));

  const seen = { answered: 0, accountId: [], reference: [], ok: {} };
  for (const [role, userId] of Object.entries(users)) {
    const token = jwt.sign({ userId, organizationId: org, email: `${role}@example.com`, role, type: 'access' }, process.env.JWT_SECRET, { expiresIn: '10m' });
    seen.ok[role] = [];
    const queue = [...calls];
    const worker = async () => {
      for (let call = queue.shift(); call; call = queue.shift()) {
        const [method, route, url] = call;
        const response = await fetch(base + url, {
          method: method.toUpperCase(), signal: AbortSignal.timeout(8000),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(method === 'get' ? {} : { body: JSON.stringify({ status: 'resolved', reason: 'accepted_risk', disposition: 'accepted_risk', note: 'n', name: 'n' }) }),
        }).catch(() => null);
        if (!response) continue;
        const text = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0))).toString('utf8') + JSON.stringify([...response.headers]);
        seen.answered += 1;
        const name = `${role} ${method.toUpperCase()} ${route}`;
        if (text.includes(account) && !seen.accountId.includes(name)) seen.accountId.push(name);
        if ((text.includes('aws_account_ref') || [...refs].some((r) => text.includes(r))) && !seen.reference.includes(name)) seen.reference.push(name);
        if (response.status < 300 && !seen.ok[role].includes(`${method.toUpperCase()} ${route}`)) seen.ok[role].push(`${method.toUpperCase()} ${route}`);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
  }
  print(`PROBE ${JSON.stringify(seen)}\n`);
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack}\n`);
  process.exit(1);
});
