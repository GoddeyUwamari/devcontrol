/**
 * The DevControl template version new connections are offered (PR-1b part 2, Option B).
 *
 * A mirror of the backend's CURRENT_TEMPLATE_VERSION (backend/src/services/customer-role-template.ts):
 * customer-role-template.static.test.ts fails unless the two are equal, so the switch PR that
 * offers v2 changes both together. v2 is prepared, not offered: while this is '1', the setup view
 * shows the v1 manual setup only, and nothing v2-specific renders anywhere on the Connect page
 * (setup items 4-5, their JSON, the v2 blocks panel, Can-read's Compute Optimizer line and the
 * setup view's v2 deny lines). Tests simulate '2' by mocking this module; production never does.
 */
export type TemplateVersion = '1' | '2'

export const OFFERED_TEMPLATE_VERSION: TemplateVersion = '1'

/** Whether the page offers template v2 (and so shows its policies). */
export function offersTemplateV2(): boolean {
  return OFFERED_TEMPLATE_VERSION === '2'
}
