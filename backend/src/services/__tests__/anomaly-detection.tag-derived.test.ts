/**
 * aws_resources.tags holds a resource's own AWS tags -- customer-set text
 * that no DevControl process writes a measurement into. No anomaly path may
 * treat a tag value as a measured metric: not the former CPU (cpu_avg), cost
 * (estimated_monthly_cost), Lambda invocation (invocations/invocations_avg)
 * or error-rate (error_rate) detectors, and not custom rules (which read
 * tags->'<metric>' for labels like "EC2 CPU Usage"). Nothing tag-derived is
 * persisted, displayed, counted as critical, scored, or sent for AI
 * explanation -- and nothing substitutes another value in its place.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { AnomalyDetectionService } from '../anomaly-detection.service';
import { CustomAnomalyRulesService } from '../custom-anomaly-rules.service';

// Every tag a former detector read, set to values that used to trigger it.
const TAGGED_RESOURCE = {
  resource_id: 'i-tagged',
  resource_name: 'tagged',
  resource_type: 'ec2',
  region: 'us-east-1',
  tags: { cpu_avg: '95', estimated_monthly_cost: '9999', invocations: '100000', invocations_avg: '10', error_rate: '50', ec2_cpu: '99' },
};

function poolReturningTags() {
  const query = jest.fn(async (sql: string) => (/FROM aws_resources/i.test(sql) ? { rows: [TAGGED_RESOURCE] } : { rows: [] }));
  return { pool: { query } as any, query };
}

describe('built-in anomaly detectors read no tag-derived measurements', () => {
  it('a resource tagged with every former detector key produces no anomaly', async () => {
    const { pool } = poolReturningTags();

    const anomalies = await new AnomalyDetectionService(pool).scanForAnomalies('org-1', pool);

    expect(anomalies).toEqual([]);
  });

  it('no query is issued at all -- no tag, and no substitute source, is read', async () => {
    const { pool, query } = poolReturningTags();

    await new AnomalyDetectionService(pool).scanForAnomalies('org-1', pool);

    expect(query).not.toHaveBeenCalled();
  });
});

describe('custom rules are kept but not evaluated against tags', () => {
  it('enabled rules on tag-bearing resources produce no anomaly and never read aws_resources', async () => {
    const service = new CustomAnomalyRulesService({ query: jest.fn() } as any);
    const client = { query: jest.fn(async () => ({ rows: [TAGGED_RESOURCE] })) } as any;
    jest.spyOn(service, 'getRules').mockResolvedValue([
      { id: 'r1', organizationId: 'org-1', name: 'EC2 CPU', metric: 'ec2_cpu', condition: 'greater_than', threshold: 80, timeWindow: '1h', severity: 'critical', enabled: true, createdAt: new Date(), updatedAt: new Date() },
      { id: 'r2', organizationId: 'org-1', name: 'Cost', metric: 'total_cost', condition: 'greater_than', threshold: 1, timeWindow: '1h', severity: 'warning', enabled: true, createdAt: new Date(), updatedAt: new Date() },
    ]);

    const anomalies = await service.evaluateRules('org-1', client);

    expect(anomalies).toEqual([]);
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe('no scheduled job writes or explains legacy anomalies', () => {
  // The 15-minute AnomalyDetectionJob (scan, AI explanation, 24-hour auto-resolve)
  // was retired in Anomalies PR-1: its detectors returned nothing, so all it did
  // was auto-resolve legacy anomaly_detections rows. Nothing schedules a scan now.
  it('the old job file is gone and server.ts starts no AnomalyDetectionJob', () => {
    expect(existsSync(join(__dirname, '../../jobs/anomaly-detection.job.ts'))).toBe(false);
    const serverSource = readFileSync(join(__dirname, '../../server.ts'), 'utf8');
    expect(serverSource).not.toMatch(/new AnomalyDetectionJob\(/);
    expect(serverSource).not.toMatch(/from '\.\/jobs\/anomaly-detection\.job'/);
  });
});

describe('an empty scan is not reported as healthy infrastructure', () => {
  it('the mounted POST /api/anomalies/scan handler makes no health claim', () => {
    // The mounted handler lives in routes/anomalies.routes.ts; server.ts only mounts it.
    const serverSource = readFileSync(join(__dirname, '../../server.ts'), 'utf8');
    const routeSource = readFileSync(join(__dirname, '../../routes/anomalies.routes.ts'), 'utf8');

    expect(serverSource).toMatch(/app\.use\('\/api\/anomalies', createAnomaliesRoutes\(pool\)\);/);
    expect(serverSource).not.toMatch(/infrastructure is healthy/);
    expect(routeSource).not.toMatch(/infrastructure is healthy/);
    expect(routeSource).toMatch(/Anomaly detection on measured data is not currently active/);
  });
});
