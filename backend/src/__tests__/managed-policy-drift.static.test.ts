/**
 * Managed-policy drift guards (Compute Optimizer PR-1b; founder rulings on Q5, Dec 7, and
 * on the G1 refresh, Dec 19).
 *
 * The customer role carries the AWS managed policies SecurityAudit and ViewOnlyAccess.
 * AWS changes them without notice (v94 -> v95 and v47 -> v49 on 2026-11-13 added 399
 * actions; v95 -> v96 and v49 -> v50 on 2026-12-09 added 70 more. DevControlDenyExtras
 * denies ten of the first and four of the second). This suite runs offline in CI against
 * pinned, public data and blocks:
 *
 *   (1) managed-policy drift: a fixture action with no reviewed entry in
 *       managed-policy-classification.json, and a recorded SAR access level that no
 *       longer matches the pinned SAR (sar-snapshot.json);
 *   (2) wildcard expansion: a managed-policy wildcard that, against the pinned SAR,
 *       matches an action missing from managed-policy-wildcard-baseline.json.
 *
 * Action names are compared case-insensitively, as IAM does, through the one
 * normalization in helpers/iam-action-name.ts (founder ruling Q5, PR-1b part 1 fix
 * round): a case-only spelling change is not drift, and two spellings of one action
 * that carry different levels or classifications fail as a conflict, never merged.
 *
 * codestar, deepracer and iotevents are known absent from the current AWS
 * action-reference snapshot (the SAR has no page for them on 2026-12-19).
 *
 * Nothing here updates a baseline. scripts/refresh-iam-fixtures.py, run by a human,
 * fetches the public documentation and only proposes new fixtures outside the
 * repository; a reviewed change copies them in together with the classification.
 */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { actionMatcher, actionMatches, groupByActionName, normalizeActionName, type ActionGroup } from './helpers/iam-action-name';

const IAM = path.join(__dirname, 'fixtures', 'iam');
const REPO = path.join(__dirname, '..', '..', '..');
const SAR_BASE = 'https://docs.aws.amazon.com/service-authorization/latest/reference/';

type Level = string;
type Snapshot = { retrievedOn: string; services: Record<string, { pages: string[]; actions: Record<string, Level> } | null> };
type Entry = { sar: Level | null; decision: string; source: string; class?: string; ref?: string; note?: string };
type Classification = { sources: Record<string, string>; classes: Record<string, string>; decisions: Record<string, string>; actions: Record<string, Entry> };
type WildcardBaseline = { aboveReadList: Record<string, { sar: Level; via: string[]; status: string }>; wildcards: Record<string, string[]> };

const read = (file: string) => fs.readFileSync(path.join(IAM, file), 'utf-8');
const snapshotRaw = read('sar-snapshot.json');
const classificationRaw = read('managed-policy-classification.json');
const baselineRaw = read('managed-policy-wildcard-baseline.json');
const snapshot = JSON.parse(snapshotRaw) as Snapshot;
const classification = JSON.parse(classificationRaw) as Classification;
const baseline = JSON.parse(baselineRaw) as WildcardBaseline;

const MANAGED_FIXTURES = ['SecurityAudit-v96.json', 'ViewOnlyAccess-v50.json'];
const managedActions = (): string[] => {
  const all = new Set<string>();
  for (const file of MANAGED_FIXTURES) {
    const doc = JSON.parse(read(file)) as { Statement: Array<{ Action: string | string[] }> };
    for (const s of doc.Statement) for (const a of ([] as string[]).concat(s.Action)) all.add(a);
  }
  return [...all].sort();
};
const isWildcard = (a: string) => /[*?]/.test(a);

/**
 * The one normalization every comparison in this file goes through: IAM action names are
 * case-insensitive (founder ruling Q5, fix round 1). Comparison only; no file is rewritten.
 */
const key: (action: string) => string = normalizeActionName;
const prefixOf = (a: string) => key(a.slice(0, a.indexOf(':')));

type SarIndex = { byPrefix: Map<string, Array<ActionGroup<Level>>>; byName: Map<string, ActionGroup<Level>>; conflicts: string[] };
/** The pinned SAR by normalized `prefix:Action`: case-only spellings at one level merge; at different levels they conflict. */
function sarIndex(snap: Snapshot): SarIndex {
  const entries = Object.entries(snap.services).flatMap(([prefix, s]) => Object.entries(s?.actions ?? {}).map(([n, level]) => [`${prefix}:${n}`, level] as const));
  const { groups, conflicts } = groupByActionName(entries, 'SAR access levels', key);
  const byPrefix = new Map<string, Array<ActionGroup<Level>>>();
  for (const group of groups.values()) {
    const p = prefixOf(group.name);
    if (!byPrefix.has(p)) byPrefix.set(p, []);
    byPrefix.get(p)!.push(group);
  }
  return { byPrefix, byName: groups, conflicts };
}
/** The committed snapshot, indexed once (the tests below alter clones only). */
const pinned = sarIndex(snapshot);

/** The SAR level of `action`, by normalized name; null when the SAR lacks it. */
function sarLevel(index: SarIndex, action: string): Level | null {
  return index.byName.get(key(action))?.value ?? null;
}

/** Every SAR action the managed-policy wildcard matches (its first spelling in the snapshot). */
function expand(index: SarIndex, pattern: string): string[] {
  const matches = actionMatcher(pattern);
  return (index.byPrefix.get(prefixOf(pattern)) ?? []).map((g) => g.name).filter(matches).sort();
}

const aboveReadList = (level: Level | null) => level !== null && !/^(P:)?(Read|List)$/.test(level);

// The checks, as functions of the data, so the self-checks below can run them on altered copies.
// Each compares normalized names, and each returns every normalization conflict it meets.

/** (1a) Fixture actions with no reviewed entry, and entries for actions no fixture has. */
function unclassified(actions: string[], entries: Record<string, Entry>): string[] {
  const concrete = groupByActionName(actions.filter((a) => !isWildcard(a)).map((a) => [a, null] as const), 'values', key).groups;
  const { groups: classified, conflicts } = groupByActionName(Object.entries(entries), 'classifications', key);
  return [
    ...conflicts,
    ...[...concrete].filter(([k]) => !classified.has(k)).map(([, g]) => `${g.spellings.join(' / ')}: in a managed-policy fixture, no entry in managed-policy-classification.json; review it (class, decision) before it can pass`),
    ...[...classified].filter(([k]) => !concrete.has(k)).map(([, g]) => `${g.spellings.join(' / ')}: classified, but no managed-policy fixture has it`),
  ];
}

/** (1b) Recorded SAR levels that differ from the pinned SAR. */
function levelChanges(entries: Record<string, Entry>, snap: Snapshot): string[] {
  const index = sarIndex(snap);
  const { groups, conflicts } = groupByActionName(Object.entries(entries), 'classifications', key);
  return [
    ...index.conflicts,
    ...conflicts,
    ...[...groups.values()].filter((g) => g.value.sar !== sarLevel(index, g.name))
      .map((g) => `${g.name}: recorded SAR level ${String(g.value.sar)}, pinned SAR ${String(sarLevel(index, g.name))}; re-review it`),
  ];
}

/** (2) Wildcard matches not in the reviewed baseline (and baseline matches that are gone). */
function wildcardDrift(actions: string[], snap: Snapshot, reviewed: Record<string, string[]>): string[] {
  const patterns = groupByActionName(actions.filter(isWildcard).map((p) => [p, null] as const), 'values', key).groups;
  const baselineGroups = groupByActionName(Object.entries(reviewed).map(([p, m]) => [p, [...new Set(m.map(key))].sort()] as const), 'reviewed expansions', key);
  const index = sarIndex(snap);
  const out: string[] = [...index.conflicts, ...baselineGroups.conflicts];
  for (const [k, { name: pattern }] of patterns) {
    const before = baselineGroups.groups.get(k);
    if (!before) {
      out.push(`${pattern}: a managed-policy wildcard with no reviewed expansion`);
      continue;
    }
    const now = expand(index, pattern);
    const nowKeys = new Set(now.map(key));
    const beforeKeys = new Set(before.value);
    out.push(...now.filter((a) => !beforeKeys.has(key(a))).map((a) => `${pattern} newly matches ${a} (SAR ${String(sarLevel(index, a))}): not in the reviewed baseline`));
    out.push(...reviewed[before.name].filter((a) => !nowKeys.has(key(a))).map((a) => `${pattern} no longer matches ${a}`));
  }
  out.push(...[...baselineGroups.groups].filter(([k]) => !patterns.has(k)).map(([, g]) => `${g.name}: in the baseline, but no managed-policy fixture has it`));
  return out;
}

describe('managed-policy drift guards (offline, pinned public data)', () => {
  describe('the pinned SAR snapshot (fixtures/iam/sar-snapshot.json)', () => {
    it('is the dated public copy, from SAR pages on docs.aws.amazon.com only', () => {
      expect(snapshot.retrievedOn).toBe('2026-12-24');
      const pages = Object.values(snapshot.services).flatMap((s) => s?.pages ?? []);
      expect(pages.filter((u) => !u.startsWith(SAR_BASE) || !/\/list_[a-z0-9-]+\.html$/.test(u))).toEqual([]);
      expect(Object.values(snapshot.services).filter(Boolean).every((s) => Object.keys(s!.actions).length > 0)).toBe(true);
    });

    it('covers exactly the prefixes the managed policies name; only codestar, deepracer and iotevents are known absent from the current AWS action-reference snapshot', () => {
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

    it('decisions and classes are from the file\'s own lists; Q5 classified 399 and G1 70, the rest are the onboarding baseline', () => {
      const entries = Object.entries(classification.actions);
      expect(entries.filter(([, e]) => !classification.decisions[e.decision] || !classification.sources[e.source]).map(([a]) => a)).toEqual([]);
      expect(entries.filter(([, e]) => e.class !== undefined && !classification.classes[e.class]).map(([a]) => a)).toEqual([]);
      const q5 = entries.filter(([, e]) => e.source === 'q5-2026-12-07');
      expect(q5).toHaveLength(399);
      expect(q5.filter(([, e]) => !e.class || !['accept', 'deny:DevControlDenyExtras'].includes(e.decision)).map(([a]) => a)).toEqual([]);
      const g1 = entries.filter(([, e]) => e.source === 'g1-2026-12-19');
      expect(g1).toHaveLength(70);
      expect(g1.filter(([, e]) => !e.class || !['accept', 'deny:DevControlDenyExtras'].includes(e.decision)).map(([a]) => a)).toEqual([]);
      expect(g1.filter(([, e]) => e.decision !== 'accept').map(([a, e]) => [a, e.class])).toEqual([
        ['apex:GetStatistics', 'b'], ['apex:GetStatisticsTimeSeries', 'b'], ['apex:Search', 'b'], ['arc-region-switch:GetResourcePolicy', 'c'],
      ]);
      // Founder ruling Dec 19: accepted as metadata although AWS publishes no API page for it; the entry says so.
      expect(classification.actions['mgn:GetLaunchConfigurationDefaults']).toEqual({
        sar: 'Read', class: 'a', decision: 'accept', ref: 'stage 1b §1', note: 'no public API page (2026-12-19); SAR description only', source: 'g1-2026-12-19',
      });
      expect(entries.filter(([, e]) => e.source === 'onboarding-2026-10-26' && (e.decision !== 'baseline-accepted' || e.class)).map(([a]) => a)).toEqual([]);
    });

    it('the Deny decisions are exactly DevControlDenyExtras, and each is explicitly denied by it', () => {
      const policy = JSON.parse(fs.readFileSync(path.join(REPO, 'lib', 'aws', 'customer-role-deny-extras-policy.json'), 'utf-8')) as { Statement: Array<{ Effect: string; Action: string[]; Resource: string }> };
      const denied = policy.Statement.filter((s) => s.Effect === 'Deny' && s.Resource === '*').flatMap((s) => s.Action);
      const decided = Object.entries(classification.actions).filter(([, e]) => e.decision === 'deny:DevControlDenyExtras').map(([a]) => a);
      const deniedNames = groupByActionName(denied.map((a) => [a, null] as const), 'values', key);
      const decidedNames = groupByActionName(decided.map((a) => [a, null] as const), 'values', key);
      expect([deniedNames.conflicts, deniedNames.groups.size, decidedNames.groups.size]).toEqual([[], 14, 14]);
      expect([...decidedNames.groups.keys()].sort()).toEqual([...deniedNames.groups.keys()].sort());
      expect(decided.filter((a) => !denied.some((p) => actionMatches(p, a)))).toEqual([]);
    });

    it('no action above Read/List (Write, Permissions management, Tagging) is accepted: today only aidevops:DescribeSupportLevel and arc-region-switch:GetResourcePolicy, both denied', () => {
      const above = Object.entries(classification.actions).filter(([, e]) => aboveReadList(e.sar));
      expect(above.map(([a, e]) => [a, e.sar, e.decision])).toEqual([
        ['aidevops:DescribeSupportLevel', 'Write', 'deny:DevControlDenyExtras'],
        ['arc-region-switch:GetResourcePolicy', 'P:Permissions management, Write', 'deny:DevControlDenyExtras'],
      ]);
    });
  });

  describe('(2) every managed-policy wildcard expands, against the pinned SAR, to its reviewed baseline', () => {
    it('no wildcard matches an action outside its reviewed baseline, and none lost a match', () => {
      expect(wildcardDrift(managedActions(), snapshot, baseline.wildcards)).toEqual([]);
    });

    it('the wildcard matches above Read/List are exactly the four flagged in the baseline', () => {
      const above: Record<string, string[]> = {};
      for (const [pattern, matches] of Object.entries(baseline.wildcards)) {
        for (const a of matches) if (aboveReadList(sarLevel(pinned, a))) (above[a] ??= []).push(pattern);
      }
      expect(above).toEqual(Object.fromEntries(Object.entries(baseline.aboveReadList).map(([a, f]) => [a, f.via])));
      expect(Object.keys(above).sort()).toEqual([
        'iot:ListSubscriptions',
        'quicksight:DescribeKnowledgeBasePermissions',
        'quicksight:DescribeSpacePermissions',
        'quicksight:DescribeTopicPermissions',
      ]);
      expect(Object.entries(baseline.aboveReadList).filter(([a, f]) => f.sar !== sarLevel(pinned, a)).map(([a]) => a)).toEqual([]);
    });

    it('147 wildcards, 2626 matches; codestar\'s two match nothing (codestar is known absent from the current AWS action-reference snapshot)', () => {
      expect(Object.keys(baseline.wildcards)).toHaveLength(147);
      expect(Object.values(baseline.wildcards).reduce((n, m) => n + m.length, 0)).toBe(2626);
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

  describe('IAM action names are case-insensitive: one normalization, and it never hides a conflict (Q5 ruling, fix round 1)', () => {
    const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const managedIn = (file: string) => (JSON.parse(read(file)) as { Statement: Array<{ Action: string | string[] }> }).Statement.flatMap((s) => ([] as string[]).concat(s.Action));
    /** The real case-only pairs: SecurityAudit v96 and ViewOnlyAccess v50 spell two EKS actions differently. */
    const EKS_PAIRS = [
      { securityAudit: 'eks:DescribeNodeGroup', viewOnly: 'eks:DescribeNodegroup', sar: 'Read' },
      { securityAudit: 'eks:ListNodeGroups', viewOnly: 'eks:ListNodegroups', sar: 'List' },
    ];
    /** `object` with `from` renamed to `to`, its other keys and their order kept. */
    const renameKey = <V>(object: Record<string, V>, from: string, to: string): Record<string, V> => {
      expect(Object.keys(object)).toContain(from);
      return Object.fromEntries(Object.entries(object).map(([k, v]) => [k === from ? to : k, v]));
    };

    it('the real EKS case-only pairs (SecurityAudit v96 vs ViewOnlyAccess v50) merge: same action, same entry, same SAR level', () => {
      for (const pair of EKS_PAIRS) {
        expect({ pair, inSecurityAudit: managedIn('SecurityAudit-v96.json').includes(pair.securityAudit), inViewOnly: managedIn('ViewOnlyAccess-v50.json').includes(pair.viewOnly) })
          .toEqual({ pair, inSecurityAudit: true, inViewOnly: true });
        expect(key(pair.securityAudit)).toBe(key(pair.viewOnly));
        expect(pair.securityAudit).not.toBe(pair.viewOnly);
        // The classification keeps both spellings, as committed; the guard reads them as one action.
        expect([classification.actions[pair.securityAudit], classification.actions[pair.viewOnly]])
          .toEqual([{ sar: pair.sar, decision: 'baseline-accepted', source: 'onboarding-2026-10-26' }, { sar: pair.sar, decision: 'baseline-accepted', source: 'onboarding-2026-10-26' }]);
        expect([sarLevel(pinned, pair.securityAudit), sarLevel(pinned, pair.viewOnly)]).toEqual([pair.sar, pair.sar]);
      }
      const { groups, conflicts } = groupByActionName(Object.entries(classification.actions), 'classifications', key);
      expect(conflicts).toEqual([]);
      expect(EKS_PAIRS.map((p) => groups.get(key(p.viewOnly))?.spellings)).toEqual([
        ['eks:DescribeNodeGroup', 'eks:DescribeNodegroup'],
        ['eks:ListNodeGroups', 'eks:ListNodegroups'],
      ]);
      // 1,709 committed entries are 1,707 actions; the two pairs are the only case-only duplicates.
      expect([Object.keys(classification.actions).length, groups.size]).toEqual([1709, 1707]);
      expect([...groups.values()].filter((g) => g.spellings.length > 1).map((g) => g.spellings)).toEqual([
        ['eks:DescribeNodeGroup', 'eks:DescribeNodegroup'],
        ['eks:ListNodeGroups', 'eks:ListNodegroups'],
      ]);
    });

    it('no two spellings of one action conflict anywhere: SAR snapshot, classification, wildcard baseline', () => {
      expect(pinned.conflicts).toEqual([]);
      expect(groupByActionName(Object.entries(classification.actions), 'classifications', key).conflicts).toEqual([]);
      expect(groupByActionName(Object.entries(baseline.wildcards).map(([p, m]) => [p, [...new Set(m.map(key))].sort()] as const), 'reviewed expansions', key).conflicts).toEqual([]);
      // No case-only duplicates inside the SAR snapshot, the baseline or a wildcard's matches either.
      expect([...pinned.byName.values()].filter((g) => g.spellings.length > 1).map((g) => g.spellings)).toEqual([]);
      expect(Object.entries(baseline.wildcards).filter(([, m]) => new Set(m.map(key)).size !== m.length).map(([p]) => p)).toEqual([]);
    });

    it('a case-only spelling change in the SAR snapshot is not drift (action names and a service prefix)', () => {
      const snap = clone(snapshot);
      snap.services['ec2']!.actions = renameKey(snap.services['ec2']!.actions, 'DescribeRegions', 'describeREGIONS');
      snap.services['bedrock']!.actions = renameKey(snap.services['bedrock']!.actions, 'ListAgents', 'LISTAGENTS');
      snap.services['eks']!.actions = renameKey(snap.services['eks']!.actions, 'DescribeNodegroup', 'DescribeNodeGroup');
      snap.services = renameKey(snap.services, 'iot', 'IoT');
      expect([levelChanges(classification.actions, snap), wildcardDrift(managedActions(), snap, baseline.wildcards)]).toEqual([[], []]);
      // The same renames, at a different level, are drift.
      snap.services['ec2']!.actions['describeREGIONS'] = 'Write';
      expect(levelChanges(classification.actions, snap)).toEqual(['ec2:DescribeRegions: recorded SAR level List, pinned SAR Write; re-review it']);
    });

    it('a case-only spelling change in a managed policy, the classification or the wildcard baseline is not drift', () => {
      const respell = (a: string) => (a === 'ec2:DescribeRegions' ? 'EC2:describeRegions' : a === 'ec2:Describe*' ? 'Ec2:DESCRIBE*' : a === 'eks:ListClusters' ? 'eks:LISTCLUSTERS' : a);
      const actions = managedActions().map(respell);
      expect(actions).toEqual(expect.arrayContaining(['EC2:describeRegions', 'Ec2:DESCRIBE*', 'eks:LISTCLUSTERS']));
      expect([unclassified(actions, classification.actions), wildcardDrift(actions, snapshot, baseline.wildcards)]).toEqual([[], []]);
      const entries = renameKey(classification.actions, 'bedrock:ListAgents', 'Bedrock:listagents');
      expect([unclassified(managedActions(), entries), levelChanges(entries, snapshot)]).toEqual([[], []]);
      const reviewed = renameKey(baseline.wildcards, 'ec2:Describe*', 'EC2:Describe*');
      reviewed['EC2:Describe*'] = reviewed['EC2:Describe*'].map((a) => (a === 'ec2:DescribeRegions' ? 'ec2:DESCRIBEregions' : a));
      expect(wildcardDrift(managedActions(), snapshot, reviewed)).toEqual([]);
      // Normalization is for comparison only: the inputs are not rewritten.
      expect(classification.actions['bedrock:ListAgents']).toBeDefined();
      expect(baseline.wildcards['ec2:Describe*']).toContain('ec2:DescribeRegions');
      expect(read('managed-policy-classification.json')).toBe(classificationRaw);
    });

    it('a conflicting pair fails with an explicit conflict: the EKS pair given different access levels, or different classifications', () => {
      const levels = clone(classification.actions);
      levels['eks:DescribeNodegroup'] = { ...levels['eks:DescribeNodegroup'], sar: 'Write' };
      const conflict = 'conflict: eks:DescribeNodeGroup and eks:DescribeNodegroup are one IAM action (action names are case-insensitive) but carry different classifications: '
        + 'eks:DescribeNodeGroup = {"decision":"baseline-accepted","sar":"Read","source":"onboarding-2026-10-26"}; '
        + 'eks:DescribeNodegroup = {"decision":"baseline-accepted","sar":"Write","source":"onboarding-2026-10-26"}';
      expect(unclassified(managedActions(), levels)).toEqual([conflict]);
      expect(levelChanges(levels, snapshot)[0]).toBe(conflict);
      const classes = clone(classification.actions);
      classes['eks:ListNodegroups'] = { ...classes['eks:ListNodegroups'], class: 'b' };
      expect(unclassified(managedActions(), classes)).toEqual([expect.stringMatching(/^conflict: eks:ListNodeGroups and eks:ListNodegroups are one IAM action .*"class":"b"/)]);
    });

    it('a synthetic conflicting pair in the SAR snapshot fails both guards, explicitly; so does one in the wildcard baseline', () => {
      const snap = clone(snapshot);
      snap.services['ec2']!.actions['describeregions'] = 'Write';
      const conflict = 'conflict: ec2:DescribeRegions and ec2:describeregions are one IAM action (action names are case-insensitive) but carry different SAR access levels: '
        + 'ec2:DescribeRegions = "List"; ec2:describeregions = "Write"';
      expect(levelChanges(classification.actions, snap)).toEqual([conflict]);
      expect(wildcardDrift(managedActions(), snap, baseline.wildcards)).toEqual([conflict]);
      const reviewed = { ...baseline.wildcards, 'EC2:Describe*': ['ec2:DescribeRegions'] };
      expect(wildcardDrift(managedActions(), snapshot, reviewed)).toEqual([expect.stringMatching(/^conflict: ec2:Describe\* and EC2:Describe\* are one IAM action .* different reviewed expansions/)]);
    });

    it('the refresh script compares through the same normalization: one normalize_action, conflicts reported, no re.I', () => {
      const refresh = fs.readFileSync(path.join(REPO, 'scripts', 'refresh-iam-fixtures.py'), 'utf-8');
      expect(/def normalize_action\(name: str\) -> str:[\s\S]*?\n    return name\.lower\(\)\n/.test(refresh)).toBe(true);
      expect(refresh.match(/\.lower\(\)/g)).toHaveLength(1);
      expect(refresh).not.toMatch(/re\.I\b/);
      expect(refresh).toContain("but carry different {what}: ");
      expect(refresh).toContain("drift += [f'SAR live: {c}' for c in live_conflicts] + [f'SAR pinned: {c}' for c in pinned_conflicts]");
      expect(refresh.match(/^    drift \+= conflicts$/gm)).toHaveLength(2);
    });

    it('the helper: one normalization, case-insensitive wildcards, conflicts reported and never merged away', () => {
      expect(normalizeActionName('EKS:ListNodeGroups')).toBe(normalizeActionName('eks:listnodegroups'));
      expect([actionMatches('ec2:Describe*', 'EC2:describeregions'), actionMatches('EC2:DESCRIBE*', 'ec2:DescribeRegions'), actionMatches('ec2:Describe?', 'ec2:DescribeRegions')]).toEqual([true, true, false]);
      const merged = groupByActionName([['eks:ListNodeGroups', 'List'], ['eks:ListNodegroups', 'List']], 'SAR access levels');
      expect([merged.conflicts, merged.groups.size]).toEqual([[], 1]);
      const conflicting = groupByActionName([['eks:ListNodeGroups', 'List'], ['eks:ListNodegroups', 'Write']], 'SAR access levels');
      expect(conflicting.conflicts).toEqual(['conflict: eks:ListNodeGroups and eks:ListNodegroups are one IAM action (action names are case-insensitive) but carry different SAR access levels: eks:ListNodeGroups = "List"; eks:ListNodegroups = "Write"']);
    });
  });

  describe('no baseline updates itself', () => {
    const refresh = fs.readFileSync(path.join(REPO, 'scripts', 'refresh-iam-fixtures.py'), 'utf-8');

    it('the refresh script reads docs.aws.amazon.com only', () => {
      expect(refresh).toContain("DOCS = 'https://docs.aws.amazon.com/'");
      expect(refresh).toContain("if not url.startswith(DOCS):");
    });

    // Founder ruling F1 (Dec 8): the script never writes inside the repository, checked by physical folder
    // (realpath + samefile), and every write goes through one helper, write_outside_repository.
    // helpers/refresh-script-write-guard.py does the AST scan and runs the helper against a real temporary
    // layout; python3 -I -B, so it loads the script without writing a .pyc into scripts/.
    describe('the refresh script writes only through write_outside_repository, which refuses the repository', () => {
      const script = path.join(REPO, 'scripts', 'refresh-iam-fixtures.py');
      const guard = path.join(__dirname, 'helpers', 'refresh-script-write-guard.py');
      const pycache = path.join(REPO, 'scripts', '__pycache__');
      const listing = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
      const runGuard = (mode: 'scan' | 'probe') => {
        const run = spawnSync('python3', ['-I', '-B', guard, mode, script], { encoding: 'utf8', cwd: REPO, timeout: 60_000 });
        expect({ mode, status: run.status, error: run.error?.message, stderr: run.stderr }).toEqual({ mode, status: 0, error: undefined, stderr: '' });
        return JSON.parse(run.stdout.trim().split('\n').pop()!) as Record<string, any>;
      };
      // Case-insensitive volume (macOS default): the differently cased fixtures path names the same folder.
      const swapped = IAM.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
      const caseInsensitive = fs.existsSync(swapped) && fs.statSync(swapped).ino === fs.statSync(IAM).ino;
      let scan: Record<string, any>;
      let probe: Record<string, any>;
      let pycacheBefore: string[] | null;
      let pycacheAfter: string[] | null;
      beforeAll(() => {
        pycacheBefore = listing(pycache);
        scan = runGuard('scan');
        probe = runGuard('probe');
        pycacheAfter = listing(pycache);
      });

      it('(a) AST scan: no write-capable call outside the helper; the helper checks first; the check is realpath + samefile', () => {
        expect(scan.violations).toEqual([]);
        // --cache pages, the --out/--cache folders and the five --out proposals: six call sites, all through the helper.
        expect(scan.helperCalls).toBe(6);
        expect(refresh).not.toMatch(/^(?:import|from) (?:shutil|tempfile|io|codecs)\b/m);
      });

      const refusals = [
        'symlink into the fixtures folder',
        'symlink to the repository, as a directory',
        'relative ../ path into the fixtures folder',
        'REPO_ROOT itself, as a directory',
        'a file directly in REPO_ROOT',
      ];
      it.each(refusals)('(b) refuses, writing nothing: %s', (label) => {
        expect({ label, outcome: probe[label]?.outcome, leaked: probe[label]?.leaked }).toEqual({ label, outcome: 'refused', leaked: [] });
        if (label.startsWith('relative')) expect(probe[label]['path starts with ../']).toBe(true);
      });

      it('(b) main() refuses --out through a symlink into the fixtures folder, before fetching anything', () => {
        expect(probe['main --out, symlink into the fixtures folder']).toEqual({ exit: 2, refused: true });
      });

      (caseInsensitive ? it : it.skip)(
        caseInsensitive
          ? '(b) refuses a differently cased path to the fixtures folder (helper and main --out/--cache), writing nothing'
          : '(b) differently cased path: SKIPPED, this filesystem is case-sensitive (the differently cased path names no folder)',
        () => {
          expect(probe.caseInsensitive).toBe(true);
          expect(probe['case-different path to the fixtures folder']).toEqual({ outcome: 'refused', leaked: [] });
          expect(probe['main --out, case-different fixtures folder']).toEqual({ exit: 2, refused: true });
          expect(probe['main --cache, case-different repository']).toEqual({ exit: 2, refused: true });
        },
      );

      it('(b) the probe and this suite agree on the filesystem\'s case behaviour', () => {
        expect(probe.caseInsensitive).toBe(caseInsensitive);
        if (!caseInsensitive) expect(probe['case-different path to the fixtures folder'].skipped).toMatch(/case-sensitive/);
      });

      it('(c) allows a temporary folder outside the repository (directly and through a symlink); refuses a hard-linked file', () => {
        expect(probe['allowed: a temporary folder outside the repository']).toEqual({ dir: true, content: '{"ok": 2}\n', insideWork: true, viaLink: true });
        expect(probe['hard-linked file']).toEqual({ outcome: 'refused' });
      });

      it('loading the script for the probe wrote no bytecode into scripts/', () => {
        expect(pycacheAfter).toEqual(pycacheBefore);
      });
    });

    it('no workflow runs the refresh script, and this guard writes nothing', () => {
      const workflows = path.join(REPO, '.github', 'workflows');
      const runs = fs.readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f) && fs.readFileSync(path.join(workflows, f), 'utf-8').includes('refresh-iam-fixtures'));
      expect(runs).toEqual([]);
      // Built from parts so this line does not match itself.
      const writers = ['write' + 'FileSync', 'append' + 'FileSync', 'create' + 'WriteStream', 'write' + 'File('];
      for (const file of [__filename, path.join(__dirname, 'helpers', 'iam-action-name.ts')]) {
        const source = fs.readFileSync(file, 'utf-8');
        expect({ file: path.basename(file), writers: writers.filter((w) => source.includes(w)) }).toEqual({ file: path.basename(file), writers: [] });
      }
    });
  });

  it('the seven Deny services\' pinned SAR (sar-deny-extras-2026-12-19.json) agrees with the snapshot', () => {
    const deny = JSON.parse(read('sar-deny-extras-2026-12-19.json')) as { services: Record<string, { page: string; actions: Record<string, Level> }> };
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
