'use client'

import { useEffect, useRef, useState } from 'react'
import awsAccountsService, { type ConnectionChecks } from '@/lib/services/aws-accounts.service'

/**
 * Whether the viewer can use Check again on the Connect AWS page, by that page's own rule
 * (connect-aws/ConnectedView.tsx isOwner): GET /api/aws/accounts/checks sends `checkAgain` to the
 * organization's owner only (backend aws.routes.ts, isCurrentOwner, the same rule POST /check-again
 * enforces). 'unknown' until that answer is in, when it fails, or from a server that doesn't send it
 * (null); the page words 'unknown' as it words a member.
 */
export type CheckAgainRole = 'owner' | 'not_owner' | 'unknown'

export function checkAgainRole(checks: ConnectionChecks | null | undefined): CheckAgainRole {
  if (!checks) return 'unknown'
  return checks.checkAgain !== undefined ? 'owner' : 'not_owner'
}

/**
 * The viewer's Check again role, read once (the same GET /api/aws/accounts/checks the Connect AWS page
 * reads; database only, no AWS call) and only once `needed`: while no refused-access reason is shown,
 * nothing is requested.
 */
export function useCheckAgainRole(needed: boolean): CheckAgainRole {
  const [role, setRole] = useState<CheckAgainRole>('unknown')
  const asked = useRef(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!needed || asked.current) return
    asked.current = true
    awsAccountsService.getConnectionChecks().then(
      (checks) => {
        if (mounted.current) setRole(checkAgainRole(checks))
      },
      () => {
        // A failed read leaves the role unknown (the member wording).
      }
    )
  }, [needed])

  return role
}
