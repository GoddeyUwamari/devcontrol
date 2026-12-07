/**
 * Managed-policy drift guards (Compute Optimizer PR-1b; founder rulings on Q5, Dec 7).
 *
 * The customer role carries the AWS managed policies SecurityAudit and ViewOnlyAccess.
 * AWS changes them without notice (v94 -> v95 and v47 -> v49 on 2026-11-13 added 399
 * actions, ten of which DevControlDenyExtras now denies). This suite runs offline in
 * CI against pinned, public data and blocks:
 *
 *   (1) managed-policy drift: a fixture action with no reviewed entry in
 *       managed-policy-classification.json, and a recorded SAR access level that no
 *       longer matches the pinned SAR (sar-snapshot.json);
 *   (2) wildcard expansion: a managed-policy wildcard that, against the pinned SAR,
 *       matches an action missing from managed-policy-wildcard-baseline.json.
 *
 * Nothing here updates a baseline. scripts/refresh-iam-fixtures.py, run by a human,
 * fetches the public documentation and only proposes new fixtures outside the
 * repository; a reviewed change copies them in together with the classification.
 */
import fs from 'fs';
import path from 'path';

const IAM = path.join(__dirname, 'fixtures', 'iam');
const REPO = path.join(__dirname, '..', '..', '..');
const SAR_BASE = 'https://docs.aws.amazon.com/service-authorization/latest/reference/';

type Level = string;
type Snapshot = { retrievedOn: string; services: Record<string, { pages: string[]; actions: Record<string, Level> } | null> };
type Entry = { sar: Level | null; decision: string; source: string; class?: string; ref?: string };
type Classification = { sources: Record<string, string>; classes: Record<string, string>; decisions: Record<string, string>; actions: Record<string, Entry> };
type WildcardBaseline = { aboveReadList: Record<string, { sar: Level; via: string[]; status: string }>; wildcards: Record<string, string[]> };

const read = (file: string) => fs.readFileSync(path.join(IAM, file), 'utf-8');
const snapshotRaw = read('sar-snapshot.json');
const classificationRaw = read('managed-policy-classification.json');
const baselineRaw = read('managed-policy-wildcard-baseline.json');
const snapshot = JSON.parse(snapshotRaw) as Snapshot;
const classification = JSON.parse(classificationRaw) as Classification;
const baseline = JSON.parse(baselineRaw) as WildcardBaseline;

const MANAGED_FIXTURES = ['SecurityAudit-v95.json', 'ViewOnlyAccess-v49.json'];
const managedActions = (): string[] => {
  const all = new Set<string>();
  for (const file of MANAGED_FIXTURES) {
    const doc = JSON.parse(read(file)) as { Statement: Array<{ Action: string | string[] }> };
    for (const s of doc.Statement) for (const a of ([] as string[]).concat(s.Action)) all.add(a);
  }
  return [...all].sort();
};
const isWildcard = (a: string) => /[*?]/.test(a);
const prefixOf = (a: string) => a.slice(0, a.indexOf(':')).toLowerCase();

/** IAM action matching: case-insensitive, `*` any run, `?` one character. */
function wildcardMatch(pattern: string, value: string): boolean {
  const body = pattern.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${body}$`, 'is').test(value);
}

/** The pinned SAR level of `action`, its name matched case-insensitively as IAM does; null when the SAR lacks it. */
function sarLevel(snap: Snapshot, action: string): Level | null {
  const entry = snap.services[prefixOf(action)];
  if (!entry) return null;
  const name = action.slice(action.indexOf(':') + 1).toLowerCase();
  const found = Object.entries(entry.actions).filter(([n]) => n.toLowerCase() === name);
  if (found.length > 1) throw new Error(`${action}: the SAR has ${found.length} case variants`);
  return found.length ? found[0][1] : null;
}

/** Every pinned SAR action the managed-policy wildcard matches. */
function expand(snap: Snapshot, pattern: string): string[] {
  const entry = snap.services[prefixOf(pattern)];
  if (!entry) return [];
  return Object.keys(entry.actions).map((n) => `${prefixOf(pattern)}:${n}`).filter((a) => wildcardMatch(pattern, a)).sort();
}

const aboveReadList = (level: Level | null) => level !== null && !/^(P:)?(Read|List)$/.test(level);

// The checks, as functions of the data, so the self-checks below can run them on altered copies.

/** (1a) Fixture actions with no reviewed entry, and entries for actions no fixture has. */
function unclassified(actions: string[], entries: Record<string, Entry>): string[] {
  const concrete = actions.filter((a) => !isWildcard(a));
  return [
    ...concrete.filter((a) => !entries[a]).map((a) => `${a}: in a managed-policy fixture, no entry in managed-policy-classification.json; review it (class, decision) before it can pass`),
    ...Object.keys(entries).filter((a) => !concrete.includes(a)).map((a) => `${a}: classified, but no managed-policy fixture has it`),
  ];
}

/** (1b) Recorded SAR levels that differ from the pinned SAR. */
function levelChanges(entries: Record<string, Entry>, snap: Snapshot): string[] {
  return Object.entries(entries)
    .filter(([action, e]) => e.sar !== sarLevel(snap, action))
    .map(([action, e]) => `${action}: recorded SAR level ${String(e.sar)}, pinned SAR ${String(sarLevel(snap, action))}; re-review it`);
}

/** (2) Wildcard matches not in the reviewed baseline (and baseline matches that are gone). */
function wildcardDrift(actions: string[], snap: Snapshot, reviewed: Record<string, string[]>): string[] {
  const patterns = actions.filter(isWildcard);
  const out: string[] = [];
  for (const pattern of patterns) {
    if (!reviewed[pattern]) {
      out.push(`${pattern}: a managed-policy wildcard with no reviewed expansion`);
      continue;
    }
    const now = expand(snap, pattern);
    out.push(...now.filter((a) => !reviewed[pattern].includes(a)).map((a) => `${pattern} newly matches ${a} (SAR ${String(sarLevel(snap, a))}): not in the reviewed baseline`));
    out.push(...reviewed[pattern].filter((a) => !now.includes(a)).map((a) => `${pattern} no longer matches ${a}`));
  }
  out.push(...Object.keys(reviewed).filter((p) => !patterns.includes(p)).map((p) => `${p}: in the baseline, but no managed-policy fixture has it`));
  return out;
}

describe('managed-policy drift guards (offline, pinned public data)', () => {
  describe('the pinned SAR snapshot (fixtures/iam/sar-snapshot.json)', () => {
    it('is the dated public copy, from SAR pages on docs.aws.amazon.com only', () => {
      expect(snapshot.retrievedOn).toBe('2026-12-07');
      const pages = Object.values(snapshot.services).flatMap((s) => s?.pages ?? []);
      expect(pages.filter((u) => !u.startsWith(SAR_BASE) || !/\/list_[a-z0-9-]+\.html$/.test(u))).toEqual([]);
      expect(Object.values(snapshot.services).filter(Boolean).every((s) => Object.keys(s!.actions).length > 0)).toBe(true);
    });

    it('covers exactly the prefixes the managed policies name; only codestar, deepracer and iotevents have no SAR page', () => {
      const prefixes = [...new Set(managedActions().map(prefixOf))].sort();
      expect(Object.keys(snapshot.services).sort()).toEqual(prefixes);
      expect(Object.entries(snapshot.services).filter(([, s]) => s === null).map(([p]) => p)).toEqual(['codestar', 'deepracer', 'iotevents']);
    });

    it('records every level in the SAR\'s own vocabulary', () => {
      const levels = new Set(Object.values(snapshot.services).flatMap((s) => Object.values(s?.actions ?? {})));
      const allowed = /^(P:)?(List|Read|Write|Permissions management|Tagging)(, (List|Read|Write|Permissions management|Tagging))*$/;
      expect([...levels].filter((l) => !allowed.test(l))).toEqual([]);
    });
  });

  describe('(1) every managed-policy action is classified, at its pinned SAR level', () => {
    it('every concrete fixture action has a reviewed entry, and every entry has a fixture action', () => {
      expect(unclassified(managedActions(), classification.actions)).toEqual([]);
    });

    it('every recorded SAR level equals the pinned SAR (null only where the SAR lacks the service)', () => {
      expect(levelChanges(classification.actions, snapshot)).toEqual([]);
      const missing = Object.entries(classification.actions).filter(([, e]) => e.sar === null).map(([a]) => a);
      expect(missing).toEqual(['deepracer:ListModels', 'iotevents:ListInputs']);
    });

    it('decisions and classes are from the file\'s own lists; Q5 classified 399, the rest are the onboarding baseline', () => {
      const entries = Object.entries(classification.actions);
      expect(entries.filter(([, e]) => !classification.decisions[e.decision] || !classification.sources[e.source]).map(([a]) => a)).toEqual([]);
      expect(entries.filter(([, e]) => e.class !== undefined && !classification.classes[e.class]).map(([a]) => a)).toEqual([]);
      const q5 = entries.filter(([, e]) => e.source === 'q5-2026-12-07');
      expect(q5).toHaveLength(399);
      expect(q5.filter(([, e]) => !e.class || !['accept', 'deny:DevControlDenyExtras'].includes(e.decision)).map(([a]) => a)).toEqual([]);
      expect(entries.filter(([, e]) => e.source === 'onboarding-2026-10-26' && (e.decision !== 'baseline-accepted' || e.class)).map(([a]) => a)).toEqual([]);
    });

    it('the Deny decisions are exactly DevControlDenyExtras, and each is explicitly denied by it', () => {
      const policy = JSON.parse(fs.readFileSync(path.join(REPO, 'lib', 'aws', 'customer-role-deny-extras-policy.json'), 'utf-8')) as { Statement: Array<{ Effect: string; Action: string[]; Resource: string }> };
      const denied = policy.Statement.filter((s) => s.Effect === 'Deny' && s.Resource === '*').flatMap((s) => s.Action);
      const decided = Object.entries(classification.actions).filter(([, e]) => e.decision === 'deny:DevControlDenyExtras').map(([a]) => a);
      expect(decided.sort()).toEqual([...denied].sort());
      expect(decided.filter((a) => !denied.some((p) => wildcardMatch(p, a)))).toEqual([]);
    });

    it('no action above Read/List (Write, Permissions management, Tagging) is accepted: today only aidevops:DescribeSupportLevel, denied', () => {
      const above = Object.entries(classification.actions).filter(([, e]) => aboveReadList(e.sar));
      expect(above.map(([a, e]) => [a, e.sar, e.decision])).toEqual([['aidevops:DescribeSupportLevel', 'Write', 'deny:DevControlDenyExtras']]);
    });
  });

  describe('(2) every managed-policy wildcard expands, against the pinned SAR, to its reviewed baseline', () => {
    it('no wildcard matches an action outside its reviewed baseline, and none lost a match', () => {
      expect(wildcardDrift(managedActions(), snapshot, baseline.wildcards)).toEqual([]);
    });

    it('the wildcard matches above Read/List are exactly the four flagged in the baseline', () => {
      const above: Record<string, string[]> = {};
      for (const [pattern, matches] of Object.entries(baseline.wildcards)) {
        for (const a of matches) if (aboveReadList(sarLevel(snapshot, a))) (above[a] ??= []).push(pattern);
      }
      expect(above).toEqual(Object.fromEntries(Object.entries(baseline.aboveReadList).map(([a, f]) => [a, f.via])));
      expect(Object.keys(above).sort()).toEqual([
        'iot:ListSubscriptions',
        'quicksight:DescribeKnowledgeBasePermissions',
        'quicksight:DescribeSpacePermissions',
        'quicksight:DescribeTopicPermissions',
      ]);
      expect(Object.entries(baseline.aboveReadList).filter(([a, f]) => f.sar !== sarLevel(snapshot, a)).map(([a]) => a)).toEqual([]);
    });

    it('147 wildcards, 2618 matches; codestar\'s two match nothing (the service left the SAR)', () => {
      expect(Object.keys(baseline.wildcards)).toHaveLength(147);
      expect(Object.values(baseline.wildcards).reduce((n, m) => n + m.length, 0)).toBe(2618);
      expect(Object.entries(baseline.wildcards).filter(([, m]) => m.length === 0).map(([p]) => p)).toEqual(['codestar:Describe*', 'codestar:List*']);
    });
  });

  describe('self-checks: each guard fails on the drift it exists for', () => {
    const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

    it('an action AWS adds to a managed policy, unclassified, fails (1)', () => {
      expect(unclassified([...managedActions(), 'ec2:GetMadeUpSecretValue'], classification.actions))
        .toEqual([expect.stringContaining('ec2:GetMadeUpSecretValue: in a managed-policy fixture, no entry')]);
    });

    it('a classified action whose SAR level changes fails (1), for a Q5 and for a baseline entry', () => {
      const snap = clone(snapshot);
      snap.services['bedrock']!.actions['ListAgents'] = 'Write';
      snap.services['ec2']!.actions['DescribeRegions'] = 'Write';
      expect([classification.actions['bedrock:ListAgents']?.source, classification.actions['ec2:DescribeRegions']?.source]).toEqual(['q5-2026-12-07', 'onboarding-2026-10-26']);
      expect(levelChanges(classification.actions, snap)).toEqual([
        'bedrock:ListAgents: recorded SAR level List, pinned SAR Write; re-review it',
        'ec2:DescribeRegions: recorded SAR level List, pinned SAR Write; re-review it',
      ]);
    });

    it('a new SAR action under a granted wildcard fails (2)', () => {
      const snap = clone(snapshot);
      snap.services['ec2']!.actions['DescribeMadeUpSecrets'] = 'Read';
      expect(wildcardDrift(managedActions(), snap, baseline.wildcards))
        .toEqual([expect.stringContaining('newly matches ec2:DescribeMadeUpSecrets')]);
    });

    it('a new managed-policy wildcard with no reviewed expansion fails (2)', () => {
      expect(wildcardDrift([...managedActions(), 'bedrock:Get*'], snapshot, baseline.wildcards))
        .toEqual(['bedrock:Get*: a managed-policy wildcard with no reviewed expansion']);
    });
  });

  describe('no baseline updates itself', () => {
    const refresh = fs.readFileSync(path.join(REPO, 'scripts', 'refresh-iam-fixtures.py'), 'utf-8');

    it('the refresh script reads docs.aws.amazon.com only and writes only outside the repository', () => {
      expect(refresh).toContain("DOCS = 'https://docs.aws.amazon.com/'");
      expect(refresh).toContain("if not url.startswith(DOCS):");
      expect(refresh).toContain("if d == REPO or REPO in d.parents:");
      expect(refresh).not.toMatch(/FIXTURES \/ [^\n]*\.write_text|open\([^)]*FIXTURES[^)]*['"]w/);
    });

    it('no workflow runs the refresh script, and this guard writes nothing', () => {
      const workflows = path.join(REPO, '.github', 'workflows');
      const runs = fs.readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f) && fs.readFileSync(path.join(workflows, f), 'utf-8').includes('refresh-iam-fixtures'));
      expect(runs).toEqual([]);
      // Built from parts so this line does not match itself.
      const writers = ['write' + 'FileSync', 'append' + 'FileSync', 'create' + 'WriteStream', 'write' + 'File('];
      const source = fs.readFileSync(__filename, 'utf-8');
      expect(writers.filter((w) => source.includes(w))).toEqual([]);
    });
  });

  it('the five Deny services\' pinned SAR (sar-deny-extras-2026-12-07.json) agrees with the snapshot', () => {
    const deny = JSON.parse(read('sar-deny-extras-2026-12-07.json')) as { services: Record<string, { page: string; actions: Record<string, Level> }> };
    for (const [prefix, entry] of Object.entries(deny.services)) {
      expect({ prefix, pages: snapshot.services[prefix]?.pages, actions: snapshot.services[prefix]?.actions }).toEqual({ prefix, pages: [entry.page], actions: entry.actions });
    }
  });

  it('the fixtures hold no account IDs, keys or ARNs', () => {
    for (const [label, raw] of [['sar-snapshot', snapshotRaw], ['classification', classificationRaw], ['wildcard baseline', baselineRaw]]) {
      expect({ label, ids: raw.match(/(?<!\d)\d{12}(?!\d)/g) ?? [], keys: raw.match(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g) ?? [], arns: raw.match(/arn:aws:/g) ?? [] })
        .toEqual({ label, ids: [], keys: [], arns: [] });
    }
  });
});
