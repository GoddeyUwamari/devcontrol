/**
 * IAM action names are case-insensitive, service prefix and action name alike:
 * "eks:DescribeNodeGroup" (SecurityAudit v95) and "eks:DescribeNodegroup"
 * (ViewOnlyAccess v49) are one action. Founder ruling Q5 of the PR-1b part 1 fix round
 * (Dec 7): every guard that compares action names (exact-name classification, wildcard
 * expansion, managed-policy drift, duplicate detection, the DevControlDenyExtras and
 * never-in-Allow checks, the SDK import guard) compares them through
 * normalizeActionName, and normalization never hides a conflict: spellings of one
 * action that carry different values are reported, never merged.
 *
 * For comparison only. Nothing here rewrites a policy, snapshot, fixture or baseline.
 * The Python scripts mirror it as normalize_action() (scripts/lint-customer-role-policies.py,
 * scripts/refresh-iam-fixtures.py).
 */

/** The one normalization for comparing IAM action names. */
export function normalizeActionName(name: string): string {
  return name.toLowerCase();
}

/** An IAM action pattern as a predicate on action names: `*` any run of characters, `?` exactly one; normalized on both sides. */
export function actionMatcher(pattern: string): (action: string) => boolean {
  const body = normalizeActionName(pattern)
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const re = new RegExp(`^${body}$`, 's');
  return (action: string) => re.test(normalizeActionName(action));
}

export const actionMatches = (pattern: string, action: string): boolean => actionMatcher(pattern)(action);

/** Stable JSON: object keys sorted, so equal values compare equal whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

export type ActionGroup<V> = { name: string; spellings: string[]; value: V };

/**
 * Groups `entries` by normalized action name (`key`, normalizeActionName unless a caller
 * passes its own). Spellings of one action merge when their values are equal. When they
 * differ, each such action is a conflict: an explicit message is returned for it, and
 * callers must fail on it. The group keeps the first spelling's value only so a caller
 * can go on reporting other findings.
 */
export function groupByActionName<V>(
  entries: Iterable<readonly [string, V]>,
  what: string,
  key: (name: string) => string = normalizeActionName,
): { groups: Map<string, ActionGroup<V>>; conflicts: string[] } {
  const groups = new Map<string, ActionGroup<V>>();
  const values = new Map<string, Array<[string, V]>>();
  for (const [name, value] of entries) {
    const k = key(name);
    const group = groups.get(k);
    if (group) {
      if (!group.spellings.includes(name)) group.spellings.push(name);
      values.get(k)!.push([name, value]);
    } else {
      groups.set(k, { name, spellings: [name], value });
      values.set(k, [[name, value]]);
    }
  }
  const conflicts: string[] = [];
  for (const [k, list] of values) {
    const distinct = new Set(list.map(([, v]) => canonical(v)));
    if (distinct.size > 1) {
      conflicts.push(`conflict: ${groups.get(k)!.spellings.join(' and ')} are one IAM action (action names are case-insensitive) `
        + `but carry different ${what}: ${list.map(([n, v]) => `${n} = ${canonical(v)}`).join('; ')}`);
    }
  }
  return { groups, conflicts };
}
