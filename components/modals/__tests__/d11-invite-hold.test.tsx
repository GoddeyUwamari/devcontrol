/**
 * D11 billing-hold truth, invite member while held (locked mock r2.1 MK-E1; inventory invite-toast,
 * team-held, rm-invite-modal; FD-1): a users-limit 402 that carries details.reason (BILLING_RESTRICTED or
 * SUBSCRIPTION_INACTIVE) shows the "Invitation failed" toast with the server's details.message (real
 * used/max); no UpgradeModal, no "Upgrade to …"; the form stays open. A 402 without a hold reason keeps
 * today's UpgradeModal (d11-baseline-invite.test.tsx).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({ invite: vi.fn(), push: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => h.toastError(...a), success: (...a: unknown[]) => h.toastSuccess(...a) } }))
vi.mock('@/lib/safe-log', () => ({ logError: vi.fn() }))
vi.mock('@/lib/services/organizations.service', () => ({ organizationsService: { inviteMember: (...a: unknown[]) => h.invite(...a) } }))

import { InviteMemberModal } from '../invite-member-modal'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

function Harness() {
  const [open, setOpen] = useState(true)
  return <InviteMemberModal open={open} onOpenChange={setOpen} organizationId="org-test" />
}

const TAIL = "Your payment needs attention, so the Visibility plan's limits apply until it's resolved."
const held402 = (reason: string, used: number, max: number) => Object.assign(new Error('Request failed with status code 402'), {
  response: {
    status: 402,
    data: {
      success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
      details: { resourceType: 'users', currentUsage: used, maxLimit: max, tier: 'free', reason, message: `You've reached your team member limit (${used}/${max}). ${TAIL}` },
    },
  },
})

async function send() {
  render(<Harness />)
  fireEvent.change(screen.getByLabelText(/Email Address/), { target: { value: 'new.person@example.com' } })
  fireEvent.click(screen.getByRole('button', { name: /Send Invitation/ }))
}

beforeEach(() => { vi.clearAllMocks() })

describe('D11 invite member while held', () => {
  for (const [reason, used, max] of [['BILLING_RESTRICTED', 5, 1], ['SUBSCRIPTION_INACTIVE', 3, 1]] as const) {
    heldIt(`${reason}, ${used}/${max}: "Invitation failed" with the team-held sentence; no upgrade dialog; the form stays open`, async () => {
      h.invite.mockRejectedValue(held402(reason, used, max))
      await send()
      await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Invitation failed', { description: `You've reached your team member limit (${used}/${max}). ${TAIL}` }))
      expect(h.toastError).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog', { name: "You've reached your team member limit" })).toBeNull()
      expect(screen.queryByText(/Upgrade to /)).toBeNull()
      expect(screen.queryByRole('button', { name: /Upgrade/ })).toBeNull()
      expect(screen.getByText('Invite Team Member')).toBeInTheDocument()
      expect(h.push).not.toHaveBeenCalled()
    })
  }

  it('a 402 whose details.reason is not a billing hold keeps the UpgradeModal (never inferred)', async () => {
    h.invite.mockRejectedValue(Object.assign(new Error('402'), { response: { status: 402, data: { success: false, code: 'RESOURCE_LIMIT_REACHED', details: { resourceType: 'users', currentUsage: 1, maxLimit: 1, tier: 'free', reason: 'SOMETHING_ELSE', message: 'x' }, upgrade: { nextTier: 'starter', currentLimit: 1, nextLimit: 5 } } } }))
    await send()
    expect(await screen.findByRole('dialog', { name: "You've reached your team member limit" })).toBeInTheDocument()
    expect(h.toastError).not.toHaveBeenCalled()
  })
})
