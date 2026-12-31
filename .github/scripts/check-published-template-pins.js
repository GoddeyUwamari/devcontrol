/**
 * CI guard (Compute Optimizer v2, gate G14): the pin of a HOSTED customer role
 * template never changes.
 *
 * lib/aws/cloudformation/published-templates.json marks each version `hosted`
 * true or false. A hosted template's bytes are public and under S3 Object
 * Lock, and customers' stacks were made from them. This script compares the
 * manifest with the one at the merge base, in git history, and fails when a
 * hosted version:
 *   - is removed, or its `sourceSha256` or `file` changes;
 *   - has its `hosted` marker cleared or removed;
 *   - is marked hosted in the same change that moves its pin or adds it (what
 *     was hosted was rendered from the pin already on main).
 * Adding a version that is not hosted stays allowed, and so does a re-pin of
 * one (founder-ruled; recorded in REPINS, see below).
 *
 * Why git and not only a test: customer-role-template.static.test.ts (TT9)
 * pins the same values, but a change that edits the manifest together with the
 * test's own literals passes it. History can't be edited in the same change.
 *
 * The base:
 *   - pull_request, workflow_dispatch, a local run: origin/main. On a pull
 *     request HEAD is GitHub's merge commit, so the merge base is the main
 *     commit it was merged with.
 *   - push: the commit main was at before the push (PUSH_BEFORE). origin/main
 *     is already HEAD there, so comparing with it would compare nothing.
 *
 * Fails closed: an unreadable or malformed manifest, on either side, or a base
 * that can't be found is a failure, never a pass. Messages name versions and
 * fields only, never a value from the file or git's own output.
 *
 * Node built-ins and git only; needs full history (fetch-depth: 0). No
 * network, no AWS.
 */
'use strict';

/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
/* eslint-enable @typescript-eslint/no-require-imports */

const REPO_ROOT = path.join(__dirname, '..', '..');
const MANIFEST = 'lib/aws/cloudformation/published-templates.json';
/** The optional remediation role's templates (Auto-Remediation PR-2). Held to the same freeze. */
const REMEDIATION_MANIFEST = 'lib/aws/cloudformation/published-remediation-templates.json';
const PINNED_FIELDS = ['sourceSha256', 'file'];

class Refusal extends Error {}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** git's stdout, or a Refusal with `message`. */
function git(args, message) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    throw new Refusal(message);
  }
}

/**
 * The manifest in `text`, every entry checked. `side` names it in messages.
 * Only the base may lack `hosted` markers: main's manifest had none before this guard.
 */
function parseManifest(text, side, { markerRequired }) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Refusal(`the ${side} manifest is not valid JSON`);
  }
  if (!isObject(manifest)) throw new Refusal(`the ${side} manifest is not a JSON object`);
  if (Object.keys(manifest).length === 0) throw new Refusal(`the ${side} manifest lists no version`);
  for (const [version, entry] of Object.entries(manifest)) {
    if (!/^[1-9]\d{0,3}$/.test(version)) throw new Refusal(`the ${side} manifest has a key that is not a version number`);
    if (!isObject(entry)) throw new Refusal(`v${version} in the ${side} manifest is not an object`);
    if (typeof entry.file !== 'string' || entry.file === '') throw new Refusal(`v${version} in the ${side} manifest has no valid file`);
    if (typeof entry.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sourceSha256)) {
      throw new Refusal(`v${version} in the ${side} manifest has no valid sourceSha256`);
    }
    if ((markerRequired || has(entry, 'hosted')) && typeof entry.hosted !== 'boolean') {
      throw new Refusal(`v${version} in the ${side} manifest must have hosted: true or hosted: false`);
    }
  }
  return manifest;
}

/** Every way `head` breaks the freeze of a version that is hosted in `base` or in `head`. */
function violations(base, head) {
  const found = [];
  for (const [version, before] of Object.entries(base)) {
    const after = has(head, version) ? head[version] : null;
    // A base entry with no marker is held to the freeze too: nothing says it isn't hosted.
    const frozen = before.hosted !== false;
    if (!after) {
      if (frozen) found.push(`v${version} is hosted and was removed`);
      continue;
    }
    if (before.hosted === true && !after.hosted) found.push(`v${version} is hosted and its hosted marker was cleared`);
    for (const field of PINNED_FIELDS) {
      if (before[field] === after[field]) continue;
      if (frozen) found.push(`v${version} is hosted and its ${field} changed`);
      else if (after.hosted) found.push(`v${version} is marked hosted in the same change that moves its ${field}`);
    }
  }
  for (const [version, after] of Object.entries(head)) {
    if (after.hosted && !has(base, version)) found.push(`v${version} is marked hosted in the same change that adds it`);
  }
  return found;
}

/** The ref the merge base is taken with; see the header. */
function baseRef(env) {
  if (env.GITHUB_EVENT_NAME !== 'push') return 'refs/remotes/origin/main';
  const before = env.PUSH_BEFORE || '';
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) throw new Refusal('a push run needs the commit before the push in PUSH_BEFORE');
  return before;
}

function check(env, manifest) {
  let headText = null;
  try {
    headText = fs.readFileSync(path.join(REPO_ROOT, manifest), 'utf8');
  } catch {
    if (manifest === MANIFEST) throw new Refusal('the current manifest is missing or unreadable');
  }
  const mergeBase = git(['merge-base', baseRef(env), 'HEAD'], 'no merge base found (this check needs full git history and origin/main)').trim();
  // Only the remediation manifest may be new: then every version in it is new too.
  const isNew = manifest !== MANIFEST && git(['ls-tree', '--name-only', mergeBase, '--', manifest], 'the merge base could not be read').trim() === '';
  if (headText === null && isNew) return { mergeBase, found: [], absent: true };
  if (headText === null) throw new Refusal('the current manifest is missing or unreadable');
  const head = parseManifest(headText, 'current', { markerRequired: true });
  const base = isNew ? {} : parseManifest(git(['show', `${mergeBase}:${manifest}`], 'the merge-base manifest is missing or unreadable'), 'merge-base', { markerRequired: false });

  return { mergeBase, found: violations(base, head) };
}

/** False when the manifest breaks the freeze, or can't be verified. */
function passes(manifest) {
  let result;
  try {
    result = check(process.env, manifest);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${manifest}: published-pin guard could not verify the pins: ${error.message}.`);
    return false;
  }
  if (result.found.length > 0) {
    console.error(`${manifest}: a hosted template version never changes; a permission change is a new version.`);
    for (const violation of result.found) console.error(`  - ${violation}`);
    return false;
  }
  if (!result.absent) console.log(`${manifest}: no hosted version changed since ${result.mergeBase}.`);
  return true;
}

if (![MANIFEST, REMEDIATION_MANIFEST].map(passes).every(Boolean)) process.exit(1);
