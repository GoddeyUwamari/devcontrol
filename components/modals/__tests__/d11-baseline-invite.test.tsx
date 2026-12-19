/**
 * D11 billing-hold truth, commit 1: the invite-member modal's refusal paths for a workspace that is NOT
 * held, pinned at the base commit (4799ac68) before any D11 change (Stage A §10 "No test today: the invite
 * modal's 402 path (A1)", §11.1, §12.1; inventory keep-nonheld). A 402 closes the form and opens the
 * UpgradeModal built from the server's body; any other failure keeps the "Invitation failed" toast, whose
 * description is the server's `error` first. Nothing here may change while D11 is built.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const h = vi.hoisted(() => ({ invite: vi.fn(), push: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }) }))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => h.toastError(...a), success: (...a: unknown[]) => h.toastSuccess(...a) } }))
vi.mock('@/lib/safe-log', () => ({ logError: vi.fn() }))
vi.mock('@/lib/services/organizations.service', () => ({ organizationsService: { inviteMember: (...a: unknown[]) => h.invite(...a) } }))

import { InviteMemberModal } from '../invite-member-modal'

function Harness() {
  const [open, setOpen] = useState(true)
  return <InviteMemberModal open={open} onOpenChange={setOpen} organizationId="org-test" />
}

const axios402 = (data: unknown) => Object.assign(new Error('Request failed with status code 402'), { response: { status: 402, data } })

/** The non-held users-limit 402 body, exactly as checkResourceLimit('users') sends it (d11-nonheld-baseline.test.ts). */
const USERS_402 = {
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'users', currentUsage: 1, maxLimit: 1, tier: 'free', message: 'You have reached your users limit (1/1). Upgrade to add more users.' },
  upgrade: { cta: 'Upgrade to starter to increase your users limit.', url: '/settings/billing?upgrade=starter', nextTier: 'starter', currentLimit: 1, nextLimit: 5 },
}

async function send() {
  render(<Harness />)
  fireEvent.change(screen.getByLabelText(/Email Address/), { target: { value: 'new.person@example.com' } })
  fireEvent.click(screen.getByRole('button', { name: /Send Invitation/ }))
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('D11 baseline: invite member, not held', () => {
  it('a users-limit 402: the form closes and the UpgradeModal opens with the server\'s sentence, Visibility 1 → Cost Control 5, "Upgrade to Cost Control"', async () => {
    h.invite.mockRejectedValue(axios402(USERS_402))
    await send()
    const dialog = await screen.findByRole('dialog', { name: "You've reached your team member limit" })
    expect(screen.queryByText('Invite Team Member')).toBeNull()
    expect(within(dialog).getByText('You have reached your users limit (1/1). Upgrade to add more users.')).toBeInTheDocument()
    expect(within(dialog).getByText('Visibility')).toBeInTheDocument()
    expect(within(dialog).getAllByText('Cost Control').length).toBeGreaterThan(0)
    expect(within(dialog).getByText('Current limit').closest('div.flex.items-center.justify-between')!.textContent).toMatch(/1$/)
    expect(within(dialog).getByText('New limit').closest('div.flex.items-center.justify-between')!.textContent).toMatch(/5$/)
    expect(within(dialog).getByRole('button', { name: 'Not Now' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /Upgrade to Cost Control/ }))
    expect(h.push).toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('a 402 without a body still opens the UpgradeModal (defaults), never a toast', async () => {
    h.invite.mockRejectedValue(axios402(undefined))
    await send()
    expect(await screen.findByRole('dialog', { name: "You've reached your team member limit" })).toBeInTheDocument()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it.each([
    ['400 with an error', { status: 400, data: { success: false, error: 'User is already a member of this organization' } }, 'User is already a member of this organization'],
    ['409 with a message only', { status: 409, data: { message: 'An invitation is already pending' } }, 'An invitation is already pending'],
    ['500 without a body', { status: 500, data: undefined }, 'Failed to send invitation'],
  ] as const)('any other failure (%s): the "Invitation failed" toast with the server\'s error first; the form stays open', async (_l, response, description) => {
    h.invite.mockRejectedValue(Object.assign(new Error('failed'), { response }))
    await send()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Invitation failed', { description }))
    expect(screen.getByText('Invite Team Member')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: "You've reached your team member limit" })).toBeNull()
  })
})
