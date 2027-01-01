// Must stay first: local-stack mode loads and checks its environment before
// any other module reads it (a no-op unless DEVCONTROL_LOCAL_STACK is set).
import './config/local-stack-preload';
import express from 'express';
import { createServer } from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import helmet from 'helmet';
import routes from './routes';
import apiKeysRouter from './routes/api-keys.routes'
import webhooksRouter from './routes/webhooks.routes'
import githubWebhookRouter from './routes/github-webhook.routes'
import githubAppWebhookRouter from './routes/github-app-webhook.routes'
import githubAppConnectionRouter from './routes/github-app-connection.routes'
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { requestLogger } from './middleware/request-logger';
import { developmentRequestLogger } from './middleware/development-request-logger';
import { healthHandler } from './routes/health';
import { requestLogContext } from './utils/request-log-context';
import { corsMiddleware } from './middleware/cors';
import { pool, testConnection } from './config/database';
import { metricsMiddleware } from './middleware/metrics';
import { standardRateLimiter } from './middleware/rateLimiter';
import { applyBodyParsing, applyInputSanitizer } from './middleware/body-parsing';
import metricsRoutes from './routes/metrics.routes';
import { updateBusinessMetrics } from './metrics';
import { AlertSyncJob } from './jobs/alert-sync.job';
import { ResourceDiscoveryJob } from './jobs/resourceDiscovery.job';
import { RiskScoreSnapshotJob } from './jobs/risk-score-snapshot.job';
import { ScheduledReportsJob } from './jobs/scheduled-reports.job';
import { WeeklyAISummaryJob } from './jobs/weekly-ai-summary.job';
import { CostAnomalyDailyJob } from './jobs/cost-anomaly-daily.job';
import { GracePeriodEnforcementJob } from './jobs/grace-period-enforcement.job';
import { GitHubAppEventsJob } from './jobs/github-app-events.job';
import { RemediationExecutionJob } from './jobs/remediation-execution.job';
import { CustomComplianceService } from './services/custom-compliance.service';
import { WebSocketServer } from './websocket/server';
import { validateEnv } from './config/validateEnv';
import { launchStackStateLine } from './services/launch-stack';
import { keepRunningAfterLateQueries } from './services/late-query-guard';
import { loadEnv } from './config/load-env';
import { runtimeState, writeRuntimeState } from './config/runtime-state';
import {
  isLocalStack,
  localDatabaseRoleRefusal,
  localListenHost,
  refuseToStart,
  startsBackgroundJobs,
} from './config/local-stack-guard';
import {
  RELEASE_SHA,
  BUILT_AT,
  MINIMUM_REQUIRED_MIGRATION,
  BASELINE_REPOSITORY_REF,
  POST_BASELINE_VERIFIED,
} from './version';
import { createForecastRoutes } from './routes/forecast.routes';
import { createCustomRulesRoutes } from './routes/custom-anomaly-rules.routes';
import { createAnomaliesRoutes } from './routes/anomalies.routes';
import { createCostAnomaliesRoutes } from './routes/cost-anomalies.routes';
import { setCostReadSucceededListener, setNinetyDayTrendListener } from './services/aws-cost.service';
import { afterCostExplorerReadSucceeded } from './services/cost-explorer-ready';
import { createCostAnomalyPiggyback } from './services/cost-anomalies/piggyback';
import { createSloRoutes } from './routes/slo.routes';
import { createDoraBenchmarksRoutes } from './routes/dora-benchmarks.routes';
import { createSAMLRoutes } from './routes/saml.routes';
import { createRemediationRoutes } from './routes/remediation.routes';
import { createRemediationApprovalsRoutes } from './routes/remediation-approvals.routes';
import { createComplianceRoutes } from './routes/compliance.routes'
import observabilityRoutes from './routes/observability.routes';
import observabilityAlarmsRoutes from './routes/observability-alarms.routes';
import observabilityResourcesRoutes from './routes/observability-resources.routes';

loadEnv();

// A query on a released connection, refused and logged, does not stop the server. Every other unhandled error still does.
keepRunningAfterLateQueries();

// Validate environment variables before starting
validateEnv();
// One line saying whether the Connect page's Launch stack link is on (variable names only).
console.log(launchStackStateLine());

const app = express();
app.set('trust proxy', 1); // Trust Nginx reverse proxy for correct client IP in rate limiting
const PORT = process.env.PORT || 8080;
// Unset counts as production: only an explicit value turns a development behaviour on.
const NODE_ENV = process.env.NODE_ENV || 'production';

// Security middleware - Helmet with comprehensive configuration
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https:"],
      scriptSrc: ["'self'"],
      connectSrc: [
        "'self'",
        "https://api.stripe.com",
        "ws://localhost:*",
        "wss://localhost:*",
        process.env.FRONTEND_URL || "http://localhost:3010"
      ],
      frameSrc: ["'self'", "https://js.stripe.com"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: NODE_ENV === 'production' ? [] : null,
    },
  },
  hsts: {
    maxAge: 31536000, // 1 year in seconds
    includeSubDomains: true,
    preload: true,
  },
  frameguard: {
    action: 'deny', // Prevent clickjacking
  },
  noSniff: true, // Prevent MIME type sniffing
  xssFilter: true, // Enable XSS filter
  referrerPolicy: {
    policy: 'strict-origin-when-cross-origin',
  },
}));

// CORS middleware
app.use(corsMiddleware);

// Body parsing (raw body on webhook routes, JSON/urlencoded elsewhere)
applyBodyParsing(app);

// Input sanitization (after body parser, prevents XSS); raw webhook bodies untouched
applyInputSanitizer(app);

// Logging middleware
const developmentLogger = developmentRequestLogger(process.env.NODE_ENV);
if (developmentLogger) app.use(developmentLogger);
app.use(requestLogger);
app.use(requestLogContext);

// Metrics middleware
app.use(metricsMiddleware);

// Rate limiting middleware (protects all API routes)
app.use('/api', standardRateLimiter);

// Metrics endpoint
app.use(metricsRoutes);

// Health check endpoint
app.get('/health', healthHandler(pool));

// Runtime release-identity endpoint (release-lifecycle contract, Phase 3A).
// Deliberately separate from /health: this reports which build is actually
// executing in this process, not process/DB health -- the two questions
// this project's own release-lifecycle audit found were being silently
// conflated. RELEASE_SHA/BUILT_AT come from ./version, generated once at
// build time (see scripts/generate-version.js) and compiled into this same
// artifact -- there is no separate marker file read here, so this can never
// disagree with what was actually baked into the running code.
app.get('/version', (req, res) => {
  res.json({
    release_sha: RELEASE_SHA,
    built_at: BUILT_AT,
    minimum_required_migration: MINIMUM_REQUIRED_MIGRATION,
    baseline_repository_ref: BASELINE_REPOSITORY_REF,
    post_baseline_verified: POST_BASELINE_VERIFIED,
  });
});

// API routes
app.use('/api', routes);
app.use('/api/keys', apiKeysRouter)
app.use('/api/anomaly-rules', createCustomRulesRoutes(pool))
app.use('/api/slos', createSloRoutes(pool))
// Mounted before the generic /api/webhooks router since Express matches in
// registration order and /api/webhooks/github is the more specific path.
app.use('/api/webhooks/github', githubWebhookRouter)
// GitHub App (D8a): its own path, signature-verified, before the generic router.
app.use('/api/webhooks/github-app', githubAppWebhookRouter)
app.use('/api/integrations/github', githubAppConnectionRouter)
app.use('/api/webhooks', webhooksRouter)

// Legacy anomaly routes (needs to be registered before 404 handler). No job
// writes anomaly_detections any more: the 15-minute AnomalyDetectionJob was
// retired in Anomalies PR-1 (its detectors returned nothing; it only
// auto-resolved legacy rows after 24 hours).
app.use('/api/anomalies', createAnomaliesRoutes(pool));
console.log('[Anomaly Detection] Routes registered');

// Spend anomalies per AWS service (Anomalies PR-1): Pro-gated server-side,
// and 503 until COST_ANOMALY_DETECTION_ENABLED is "true" (config/cost-anomalies.ts).
app.use('/api/cost-anomalies', createCostAnomaliesRoutes());
// Detection after each real 90-day Cost Explorer trend fetch; does nothing
// (touches no table) while the flag is off.
setNinetyDayTrendListener(createCostAnomalyPiggyback());
// Cost Explorer not-ready fix (F4/F7): after each successful Cost Explorer read, a saved
// not_ready Cost Explorer check for that connection becomes verified (no AWS request), and
// a home-region proposal never made is retried once. Never delays or fails the read.
setCostReadSucceededListener((read) => afterCostExplorerReadSucceeded(read));

// Forecast routes
app.use('/api/forecast', createForecastRoutes(pool));
console.log('[Forecast] Routes registered');

// DORA custom benchmark routes (Enterprise)
app.use('/api/dora', createDoraBenchmarksRoutes(pool));
console.log('[DORA Benchmarks] Routes registered');

// SAML / SSO routes
app.use('/api/auth/saml', createSAMLRoutes());
console.log('[SAML SSO] Routes registered');

// Auto-Remediation Workflows (Enterprise)
app.use('/api/remediation', createRemediationRoutes(pool));
console.log('[Remediation] Routes registered');

// Remediation approvals (Auto-Remediation PR-1): separate from the legacy workflows above.
// Pausing always works; the rest is Enterprise and 503 until REMEDIATION_APPROVALS_ENABLED
// is "true" (config/remediation-approvals.ts). Applying also needs
// ENABLE_AUTOMATED_REMEDIATION and the workspace on the allowlist.
app.use('/api/remediation-approvals', createRemediationApprovalsRoutes());
console.log('[Remediation approvals] Routes registered');

// Legacy compliance report retirement stub only (HTTP 410) — the legacy
// ComplianceEngineService scan/results API was retired in PR #94; see
// compliance.routes.ts's own docblock for the dependency audit.
app.use('/api/compliance', createComplianceRoutes(pool));
console.log('[Compliance] Routes registered');

// Observability Readiness
app.use('/api/observability', observabilityRoutes);
app.use('/api/observability', observabilityAlarmsRoutes);
app.use('/api/observability', observabilityResourcesRoutes);
app.use('/api/system', observabilityRoutes);
console.log('[Observability] Routes registered');

// 404 handler
app.use(notFoundHandler);

// Error handling middleware (must be last)
app.use(errorHandler);

// Start server
const REMEDIATION_SHUTDOWN_WAIT_MS = 10_000;
let stopRemediationWorker: () => Promise<void> = async () => undefined;

const startServer = async () => {
  try {
    // Test database connection
    await testConnection();

    if (isLocalStack()) {
      const roleRefusal = await localDatabaseRoleRefusal((sql) => pool.query(sql));
      if (roleRefusal) refuseToStart(roleRefusal);
    }

    // Check for SSL certificates
    const certPath = path.join(__dirname, '../certs/cert.pem');
    const keyPath = path.join(__dirname, '../certs/key.pem');
    const hasCerts = fs.existsSync(certPath) && fs.existsSync(keyPath);
    const useHTTPS = hasCerts || NODE_ENV === 'production';

    let httpServer;
    let protocol = 'http';
    let wsProtocol = 'ws';

    if (useHTTPS && hasCerts) {
      // Create HTTPS server
      const options = {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      };
      httpServer = https.createServer(options, app);
      protocol = 'https';
      wsProtocol = 'wss';
      console.log('🔒 HTTPS enabled with SSL certificates');
    } else {
      // Create HTTP server
      httpServer = createServer(app);
      if (NODE_ENV === 'production') {
        console.warn('⚠️  WARNING: Running HTTP in production! SSL certificates not found.');
        console.warn('   Expected certificates at:');
        console.warn(`   - ${certPath}`);
        console.warn(`   - ${keyPath}`);
      } else {
        console.log('⚠️  Running HTTP (development mode)');
        console.log('   Run ./scripts/generate-ssl-cert.sh to enable HTTPS');
      }
    }

    // Initialize WebSocket server
    const wsServer = new WebSocketServer(httpServer);

    // Make wsServer available to all routes
    app.set('wsServer', wsServer);

    const onListening = () => {
      // For the deploy check (deploy/verify-production-mode.ts); compiled builds only,
      // whatever their mode, so a wrong one is reported and not just missing.
      if (__filename.endsWith('.js')) writeRuntimeState(__dirname, runtimeState(RELEASE_SHA));
      console.log('='.repeat(50));
      console.log(`🚀 Platform Portal API Server`);
      console.log('='.repeat(50));
      console.log(`Environment: ${process.env.NODE_ENV || 'not set'}`);
      console.log(`Protocol: ${protocol.toUpperCase()}`);
      console.log(`Port: ${PORT}`);
      console.log(`Health check: ${protocol}://localhost:${PORT}/health`);
      console.log(`API root: ${protocol}://localhost:${PORT}/api`);
      console.log(`Metrics: ${protocol}://localhost:${PORT}/metrics`);
      console.log(`🔌 WebSocket server ready at ${wsProtocol}://localhost:${PORT}`);
      console.log('='.repeat(50));
      console.log('Available endpoints:');
      console.log(`  - GET    /api/services`);
      console.log(`  - POST   /api/services`);
      console.log(`  - GET    /api/deployments`);
      console.log(`  - POST   /api/deployments`);
      console.log(`  - GET    /api/infrastructure`);
      console.log(`  - GET    /api/infrastructure/costs`);
      console.log(`  - GET    /api/teams`);
      console.log(`  - GET    /api/platform/stats/dashboard`);
      console.log('='.repeat(50));
    };
    // The local stack listens on loopback only; elsewhere, all interfaces as before.
    const listenHost = localListenHost();
    if (listenHost) {
      httpServer.listen(Number(PORT), listenHost, onListening);
    } else {
      httpServer.listen(PORT, onListening);
    }

    // Marks failed the compliance scans a restart or crash left running. It
    // only touches scans no live session holds, so it is safe while this or
    // another process scans, and it runs on the local stack too (database only).
    new CustomComplianceService(pool).recoverInterruptedScans().catch((error) => {
      console.error('[CustomCompliance] Startup recovery failed:', error);
    });

    // Update business metrics every 30s
    setInterval(async () => {
      await updateBusinessMetrics(pool);
    }, 30000);

    // Initial metrics update
    await updateBusinessMetrics(pool);

    // The local stack runs no background jobs: they reach AWS, Prometheus,
    // email or Anthropic, and an empty local organization has nothing to sync.
    if (!startsBackgroundJobs()) {
      console.log('[local-stack] background jobs disabled');
    } else {
      // Start alert sync job (syncs alerts from Prometheus every minute)
      const alertSyncJob = new AlertSyncJob(pool);
      alertSyncJob.start();

      // Start resource discovery job (discovers AWS resources every 6 hours)
      const resourceDiscoveryJob = new ResourceDiscoveryJob(pool);
      resourceDiscoveryJob.start();

      // Start risk score snapshot job (captures daily risk snapshots at 2 AM UTC)
      const riskSnapshotJob = new RiskScoreSnapshotJob(pool);
      riskSnapshotJob.start();

      // Start scheduled reports job (checks for due reports every 15 minutes)
      const scheduledReportsJob = new ScheduledReportsJob(pool);
      scheduledReportsJob.start();

      // Start weekly AI summary job (runs every Monday at 9 AM)
      const weeklyAISummaryJob = new WeeklyAISummaryJob(pool);
      weeklyAISummaryJob.start();

      // Spend anomalies daily fallback (Anomalies PR-1), 20:00 UTC: does
      // nothing while COST_ANOMALY_DETECTION_ENABLED is not "true". See
      // jobs/cost-anomaly-daily.job.ts.
      const costAnomalyDailyJob = new CostAnomalyDailyJob();
      costAnomalyDailyJob.start();

      // Start grace period enforcement job (reconciles expired payment-failure
      // grace periods every hour -- see subscription.middleware.ts's
      // isOrgRestricted for the lazy, primary enforcement path this backs up)
      const gracePeriodEnforcementJob = new GracePeriodEnforcementJob(pool);
      gracePeriodEnforcementJob.start();

      // GitHub App events (D8a-3): hourly retry (does nothing while the GitHub
      // App is not configured) and daily 03:30 UTC expiry marking plus R1
      // event retention (runs either way; retention is a dry run unless
      // GITHUB_APP_RETENTION_MODE=delete). See jobs/github-app-events.job.ts.
      const gitHubAppEventsJob = new GitHubAppEventsJob();
      gitHubAppEventsJob.start();

      // Remediation worker: carries applied approvals. Does nothing until one is applied.
      const remediationExecutionJob = new RemediationExecutionJob();
      remediationExecutionJob.start();
      stopRemediationWorker = () => remediationExecutionJob.stop(REMEDIATION_SHUTDOWN_WAIT_MS);
    }
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
};

// Graceful shutdown. The remediation worker finishes the AWS call it is in first, so its answer is saved.
const shutdown = async () => {
  console.log('\n📛 Shutting down gracefully...');
  try {
    await stopRemediationWorker();
    await pool.end();
    console.log('✅ Database connection closed');
    process.exit(0);
  } catch (error) {
    console.error('❌ Error during shutdown:', error);
    process.exit(1);
  }
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start the server. Jest imports this module to check every route's auth
// (__tests__/route-auth-inventory.test.ts) and must not start it.
if (!process.env.JEST_WORKER_ID) {
  startServer();
}

export default app;
