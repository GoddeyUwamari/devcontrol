/**
 * Every PDF the backend exports, generated end to end with the real jsPDF and
 * jspdf-autotable (nothing mocked but the database), from fictional fixture
 * rows: the inventory export (AWSResourcesExportService.generatePDF) and the
 * three scheduled reports (Cost Summary, Security Audit, Compliance Status).
 *
 * Each document must be a complete PDF (header, page tree, trailer), have the
 * pages its content needs -- the tables are long enough to make autotable
 * paginate -- and carry the text drawn on every page, the last table row
 * included. Added with dependency batch A1 (jspdf 4.0.0 -> 4.2.1); the page
 * counts were the same on 4.0.0.
 *
 * Set PDF_SAMPLE_DIR to also write each document there for inspection.
 */
import fs from 'fs';
import path from 'path';
import type { Pool, PoolClient } from 'pg';
import { AWSResourcesExportService } from '../awsResourcesExport.service';
import { ReportGeneratorService } from '../report-generator.service';
import type { MonthlyCost } from '../aws-cost.service';
import { legacyRow } from './inventory-cost-fixtures';

/** jsPDF text (uncompressed): every string drawn with Tj, unescaped and joined. */
function pdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  const parts: string[] = [];
  const re = /\(((?:\\.|[^\\)])*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) parts.push(m[1].replace(/\\([()\\])/g, '$1'));
  return parts.join(' ');
}

/** Structural checks every exported PDF must pass; returns its page count. */
function expectCompletePdf(buffer: Buffer): number {
  const raw = buffer.toString('latin1');
  expect(raw.startsWith('%PDF-1.')).toBe(true);
  expect(raw.trimEnd().endsWith('%%EOF')).toBe(true);
  expect(raw).toMatch(/\/Type \/Catalog/);
  expect(raw).toMatch(/\bstartxref\s+\d+\s+%%EOF/);
  // One /Type /Page object per page, and the page tree agrees.
  const pageObjects = (raw.match(/\/Type \/Page\b(?!s)/g) ?? []).length;
  const treeCount = Number(/\/Type \/Pages[\s\S]*?\/Count (\d+)/.exec(raw)?.[1]);
  expect(treeCount).toBe(pageObjects);
  return pageObjects;
}

function saveSample(name: string, buffer: Buffer): void {
  const dir = process.env.PDF_SAMPLE_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buffer);
}

/** A client that answers the COUNT query with `count` and every other query with `rows`. */
function client(rows: unknown[], countColumn: 'total' | 'total_resources', count = rows.length) {
  return {
    query: jest.fn(async (sql: string) =>
      new RegExp(`COUNT\\(\\*\\) as ${countColumn}\\b`, 'i').test(sql) ? { rows: [{ [countColumn]: String(count) }] } : { rows }
    ),
  } as unknown as Pool & PoolClient;
}

// 60 fictional resources: enough rows that each table runs onto further pages.
const RESOURCES = Array.from({ length: 60 }, (_, i) =>
  legacyRow(`fixture-db-${String(i + 1).padStart(2, '0')}`, 'rds', '124.83', {
    status: 'available',
    metadata: { engine: 'mysql', multi_az: false, db_instance_class: 'db.m5.large' },
  })
);
const LAST = 'fixture-db-60';

const billed: (org: string) => Promise<MonthlyCost> = async () => ({
  total: 1234.5,
  byService: Array.from({ length: 12 }, (_, i) => ({ service: `Fixture Service ${i + 1}`, amount: 100 - i })),
  period: { start: '2026-11-01', end: '2026-11-28' },
  previousMonth: null,
  monthState: { state: 'month_to_date', amountUsable: true } as unknown as MonthlyCost['monthState'],
});

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('backend PDF exports (real jsPDF)', () => {
  it('inventory export: cover page, a paginated resource table, page numbers', async () => {
    const pdf = await new AWSResourcesExportService(client(RESOURCES, 'total')).generatePDF(
      'org',
      {},
      ['resource_name', 'resource_type', 'region', 'cost']
    );
    saveSample('inventory-export.pdf', pdf);

    expect(expectCompletePdf(pdf)).toBe(4);
    const text = pdfText(pdf);
    expect(text).toContain('AWS Resources Export');
    expect(text).toContain('Total Resources: 60');
    expect(text).toContain('Resource Inventory');
    expect(text).toContain('fixture-db-01');
    expect(text).toContain(LAST);
    expect(text).toContain('Page 4 of 4');
  });

  it('inventory export with no resources: cover page and the empty-state page', async () => {
    const pdf = await new AWSResourcesExportService(client([], 'total')).generatePDF('org', {}, ['resource_name']);
    saveSample('inventory-export-empty.pdf', pdf);

    expect(expectCompletePdf(pdf)).toBe(2);
    expect(pdfText(pdf)).toContain('No resources found matching the filters.');
  });

  it('Cost Summary report: billed headline, service table, inventory appendix', async () => {
    const { pdf, csv } = await new ReportGeneratorService(client(RESOURCES, 'total'), billed).generateCostSummaryReport({
      organizationId: 'org',
      format: 'pdf',
    });
    expect(csv).toBeUndefined();
    saveSample('cost-summary.pdf', pdf!);

    expect(expectCompletePdf(pdf!)).toBe(4);
    const text = pdfText(pdf!);
    expect(text).toContain('Cost Summary Report');
    expect(text).toContain('$1,234.50');
    expect(text).toContain('Billed spend by AWS service (month to date)');
    expect(text).toContain('Fixture Service 10');
    expect(text).toContain('Appendix: inventory price estimates');
    expect(text).toContain('Highest priced resources');
    expect(text).toContain('Page 4 of 4');
  });

  it('Security Audit report: posture figures and a public-resources table', async () => {
    const publicRows = Array.from({ length: 20 }, (_, i) => ({
      name: `fixture-public-${String(i + 1).padStart(2, '0')}`,
      type: 's3',
      region: 'us-east-1',
    }));
    const stats = {
      total_resources: '40', encrypted_count: '30', unencrypted_count: '10',
      public_count: '20', backup_count: '25', no_backup_count: '15',
    };
    const executor = {
      query: jest.fn(async (sql: string) => (/COUNT\(\*\) as total_resources/.test(sql) ? { rows: [stats] } : { rows: publicRows })),
    } as unknown as PoolClient;
    const { pdf } = await new ReportGeneratorService({} as Pool).generateSecurityAuditReport(
      { organizationId: 'org', format: 'pdf' },
      executor
    );
    saveSample('security-audit.pdf', pdf!);

    expect(expectCompletePdf(pdf!)).toBe(2);
    const text = pdfText(pdf!);
    expect(text).toContain('Security Audit Report');
    expect(text).toContain('Encryption Rate: 75.0%');
    expect(text).toContain('Backup Compliance: 62.5%');
    expect(text).toContain('Public Resources (Critical)');
    expect(text).toContain('fixture-public-20');
    expect(text).toContain('Page 2 of 2');
  });

  it('Compliance Status report: score, ten top resources, issues by category', async () => {
    const finding = (category: string) => ({
      severity: 'high', category, issue: `Fixture ${category} finding`, recommendation: 'r',
      framework: 'HIPAA', findingKey: `hipaa.${category}`, applicability: 'enabled', evaluation_state: 'failed',
    });
    const rows = Array.from({ length: 12 }, (_, i) => ({
      name: `fixture-noncompliant-${String(i + 1).padStart(2, '0')}`,
      type: 'ebs',
      compliance_issues: Array.from({ length: (i % 3) + 1 }, (_, j) => finding(['backups', 'encryption', 'tagging'][j])),
    }));
    const { pdf } = await new ReportGeneratorService({} as Pool).generateComplianceStatusReport(
      { organizationId: 'org', format: 'pdf' },
      client(rows, 'total_resources', 20)
    );
    saveSample('compliance-status.pdf', pdf!);

    expect(expectCompletePdf(pdf!)).toBe(2);
    const text = pdfText(pdf!);
    expect(text).toContain('Compliance Status Report');
    expect(text).toContain('Compliance Score:');
    expect(text).toContain('Top Non-Compliant Resources');
    expect(text).toContain('Issues by Category');
    expect(text).toContain('encryption');
    expect(text).toContain('Page 2 of 2');
  });
});
