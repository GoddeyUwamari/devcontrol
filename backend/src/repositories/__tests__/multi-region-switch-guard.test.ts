/**
 * Multi-region default-on PR-1 (rulings D1, OD-10): a static guard over the committed
 * backend source (git ls-files, so an untracked file is not missed silently: it is listed
 * by the "every reader" check below only once committed).
 *
 *   - whether multi-region discovery is on is read ONLY by the one resolver
 *     (multi-region-switch.repository.ts): no other source file names
 *     organization_feature_flags or platform_feature_switches in a statement;
 *   - the generic isOrganizationFeatureEnabled is kept (OD-10) and is called only for the
 *     remediation allowlist (Auto-Remediation PR-2, D-6), never for multi-region discovery, and the retired isMultiRegionDiscoveryOn exists nowhere;
 *   - the application never writes either table in a statement of its own (the switch is
 *     staff SQL; workspace rows are written by the staff script, and, for a newly created
 *     workspace, by the database function seed_new_org_feature_flags, which the PR-2 seed
 *     helper new-workspace-defaults.repository.ts calls; the helper names no flag table);
 *   - each of the five former readers goes through the resolver.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const BACKEND = path.join(__dirname, '..', '..', '..');
const RESOLVER = 'src/repositories/multi-region-switch.repository.ts';

function sourceFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '--', 'src'], { cwd: BACKEND, encoding: 'utf8' });
  return out.split('\n').filter((f) => /\.ts$/.test(f) && !/__tests__\//.test(f) && !/\.test\.ts$/.test(f));
}

const read = (file: string) => fs.readFileSync(path.join(BACKEND, file), 'utf8');
/** Code with line and block comments removed: a comment may name a table, a statement may not. */
const codeOf = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const READERS: Array<[string, string]> = [
  ['R1 scanner', 'src/services/awsResourceDiscovery.ts'],
  ['R2 coverage', 'src/routes/services-coverage.routes.ts'],
  ['R3 discover answer', 'src/routes/services.routes.ts'],
  ['R4 AI context', 'src/repositories/ai-chat-context.repository.ts'],
  ['R5 home region', 'src/services/home-region.service.ts'],
];

describe('multi-region switch guard (committed source)', () => {
  const files = sourceFiles();

  it('sees the source tree', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(RESOLVER);
  });

  it('only the resolver names the flag tables in code', () => {
    const offenders = files.filter((f) => f !== RESOLVER && /\b(organization_feature_flags|platform_feature_switches)\b/.test(codeOf(read(f))));
    // Allowed: the AI evidence data-source label (a map key, not a statement), and the
    // generic reader kept by OD-10, whose statement takes the flag as a parameter and which
    // only the remediation allowlist calls (next test).
    expect(offenders.filter((f) => f !== 'src/services/ai/evidence/data-sources.ts' && f !== 'src/repositories/multi-region-foundation.repository.ts')).toEqual([]);
    expect(codeOf(read('src/repositories/multi-region-foundation.repository.ts'))).not.toMatch(/flag\s*=\s*'multi_region_discovery'/);
    expect(codeOf(read('src/services/ai/evidence/data-sources.ts'))).not.toMatch(/(SELECT|FROM|INTO|UPDATE)\s+[\s\S]{0,40}organization_feature_flags/i);
  });

  it('only the remediation allowlist uses the generic reader, for its own flag, and the retired one is gone', () => {
    const callers = files.filter((f) => f !== 'src/repositories/multi-region-foundation.repository.ts' && /\bisOrganizationFeatureEnabled\b/.test(codeOf(read(f))));
    expect(callers).toEqual(['src/services/remediation-approvals/service.ts']);
    expect(codeOf(read(callers[0])).match(/\bisOrganizationFeatureEnabled\([^)]*\)/g)).toEqual(['isOrganizationFeatureEnabled(db, organizationId, REMEDIATION_EXECUTION_FLAG)']);
    expect(read('src/config/remediation-execution.ts')).toContain("REMEDIATION_EXECUTION_FLAG = 'remediation_execution'");
    expect(files.filter((f) => /\bisMultiRegionDiscoveryOn\b/.test(read(f)))).toEqual([]);
  });

  it('nothing in the application writes either table', () => {
    const writes = files.filter((f) => /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.)?(organization_feature_flags|platform_feature_switches)\b/i.test(read(f)));
    expect(writes).toEqual([]);
    expect(codeOf(read(RESOLVER))).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
  });

  it.each(READERS)('%s reads the setting through the resolver', (_label, file) => {
    expect(read(file)).toMatch(/\bresolveMultiRegionDiscovery\(/);
    expect(read(file)).toMatch(/from '\.{1,2}\/(repositories\/)?multi-region-switch\.repository'/);
  });

  it('the home-region change reads no setting inside its transaction', () => {
    const text = read('src/services/home-region.service.ts');
    const tx = text.slice(text.indexOf('withConnectionChange(source, organizationId'), text.indexOf('insertAuditEventInTransaction(client'));
    expect(tx).toMatch(/readRefusalState\(client/);
    expect(tx).not.toMatch(/readState\(|resolveMultiRegionDiscovery\(/);
  });
});
