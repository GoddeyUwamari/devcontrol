/**
 * The Dashboard's compliance facts (Across DevControl › Compliance): SOC 2
 * readiness, resource compliance and custom frameworks, each from the same
 * hook the Security and Compliance pages use, so the Dashboard never runs a
 * second, divergent calculation. A failed request with nothing to show is
 * "Unavailable", never the empty or not-evaluated text; an in-flight one is
 * loading. Moved here from the page (PR A) so the Security page's regression
 * test reads one module: app/(app)/security/__tests__/page.test.tsx.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */

export const UNAVAILABLE = 'Unavailable'

export function complianceFacts({ isDemoActive, isAwsConnected, soc2Criteria, soc2QueryError, customFrameworks, customFrameworksFetchError }: {
  isDemoActive: boolean
  isAwsConnected: boolean
  soc2Criteria: ReadonlyArray<{ evaluated: boolean }> | undefined
  soc2QueryError: unknown
  customFrameworks: ReadonlyArray<unknown>
  customFrameworksFetchError: unknown
}) {
  // Without these a failed SOC 2 request reads as "0 of 6 criteria evaluated" and a
  // failed frameworks request as "No custom frameworks yet". (useComplianceFrameworks
  // only reports non-404 HTTP errors.)
  const soc2Error = !isDemoActive && !!soc2QueryError && soc2Criteria === undefined
  const customFrameworksError = !isDemoActive && !!customFrameworksFetchError && customFrameworks.length === 0

  const soc2EvaluatedCount = soc2Criteria?.filter((c) => c.evaluated).length ?? 0
  const soc2Total = soc2Criteria?.length ?? 6
  const soc2Subtext = isAwsConnected ? `${soc2EvaluatedCount} of ${soc2Total} criteria evaluated` : 'Not yet evaluated'
  const customFrameworksSubtext = isDemoActive
    ? 'CIS AWS · PCI-DSS · NIST 800-53 · Security Hub-backed'
    : customFrameworks.length > 0
      ? `${customFrameworks.length} framework${customFrameworks.length !== 1 ? 's' : ''} configured`
      : 'No custom frameworks yet'

  return { soc2Error, customFrameworksError, soc2Subtext, customFrameworksSubtext }
}
