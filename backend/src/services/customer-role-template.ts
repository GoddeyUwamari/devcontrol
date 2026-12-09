/**
 * The DevControl CloudFormation template versions (AWS connect PR D2) and the
 * permission contract each one implements.
 *
 * The template files live in lib/aws/cloudformation/ with their pinned SHA-256
 * in published-templates.json; the backend builds from src/ only, so it keeps
 * just the version → contract map it needs to decide whether a configured
 * template may be offered. customer-role-template.static.test.ts fails unless
 * this map equals the manifest, and unless the current version's file matches
 * the manual setup exactly.
 *
 * PR-1b part 2 (Option B, founder ruling Dec 9): template v2 is in the map and the
 * manifest, PREPARED but not offered. CURRENT_TEMPLATE_VERSION stays '1', so new
 * connections keep getting v1 until a separately authorized switch PR flips it (and
 * its pins: the Connect page's OFFERED_TEMPLATE_VERSION mirror and the tests).
 */

/** A role contract a template can implement (ROLE_CONTRACT_MANIFEST in connect-policy-compare.ts). */
export type RoleContract = 1 | 2;

export const CUSTOMER_ROLE_TEMPLATES: Readonly<Record<string, { contractVersion: RoleContract }>> = {
  '1': { contractVersion: 1 },
  // Prepared, not offered (PR-1b part 2): published in the manifest with its pinned SHA-256.
  '2': { contractVersion: 2 },
};

/** The version new connections are offered (Launch stack and the manual setup). */
export const CURRENT_TEMPLATE_VERSION = '1';

/**
 * The role contract new connections are offered: the current template's, never set
 * on its own. The policy compare records it as contractVersion (policy_contract_version),
 * "the offered contract at compare time": it says nothing about the role itself.
 */
export const OFFERED_ROLE_CONTRACT: RoleContract = CUSTOMER_ROLE_TEMPLATES[CURRENT_TEMPLATE_VERSION].contractVersion;

/**
 * Whether template `version` may be offered by this build: published, and
 * implementing the offered contract, so a stack-made role never reads anything but
 * "current" the moment it is connected. Today only v1; v2 is prepared, not offered.
 */
export function isOfferableTemplateVersion(version: string, offered: RoleContract = OFFERED_ROLE_CONTRACT): boolean {
  if (!Object.prototype.hasOwnProperty.call(CUSTOMER_ROLE_TEMPLATES, version)) return false;
  return CUSTOMER_ROLE_TEMPLATES[version].contractVersion === offered;
}
