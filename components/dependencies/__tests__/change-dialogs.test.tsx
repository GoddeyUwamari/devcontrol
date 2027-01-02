/**
 * Add, edit and delete, and what each answer from the server lets the page say.
 * The real dialogs and the real dependencies.service run; the axios instance
 * answers with the bodies backend/src/controllers/dependencies.controller.ts sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AxiosError } from 'axios'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import api from '@/lib/api'
import { tokenManager } from '@/lib/services/auth.service'
import { ChangeDialog, type Change } from '../ChangeDialogs'
import { dep, service } from './fixtures'

const SERVICES = ['web-app', 'auth-service', 'api-gateway'].map((n) => service(n))
const ROW = dep('d6', 'auth-service', 'postgres-main', { dependencyType: 'data', description: 'User and session tables', createdAt: '2026-12-14T12:00:00.000Z' })
const SAVED = { data: { success: true, data: { id: 'd6' }, changed: true } }
/** The answer to an edit that changed nothing, with the dependency as the server has it. */
const unchanged = (over: object = {}) => ({ data: { success: true, changed: false, data: { id: 'd6', dependency_type: 'data', is_critical: ROW.isCritical, description: 'User and session tables', ...over } } })
const SOMEONE_ELSE = 'Nothing was saved. This dependency has changed since you loaded it.'
const NO_CHANGE = 'No changes were needed. This dependency already has these details.'

const answer = (status: number, data: unknown) => new AxiosError('failed', 'ERR', undefined, undefined, { status, data, statusText: '', headers: {}, config: {} as never })
const noAnswer = (code: string) => new AxiosError(code, code)
const body = (error: string, code?: string) => ({ success: false, error, ...(code && { code }) })

const spies = { onSaved: vi.fn(), onForbidden: vi.fn(), onUnknown: vi.fn(), onRefresh: vi.fn(), onClose: vi.fn(), onReturnFocus: vi.fn() }
let client: QueryClient
function open(change: Change) {
  client = new QueryClient()
  return render(
    <QueryClientProvider client={client}><ChangeDialog change={change} organizationId="org" services={SERVICES} {...spies} /></QueryClientProvider>
  )
}
const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })

const KINDS = {
  add: {
    method: 'post' as const,
    submit: async () => { open({ kind: 'add', sourceServiceId: null }); pick('Service', 'id-web-app'); pick('Depends on', 'id-auth-service'); await press('Add dependency') },
  },
  edit: {
    method: 'put' as const,
    submit: async () => { open({ kind: 'edit', dep: ROW }); fireEvent.click(screen.getByRole('checkbox')); await press('Save changes') },
  },
  delete: { method: 'delete' as const, submit: async () => { open({ kind: 'delete', dep: ROW }); await press('Delete') } },
}
type Kind = keyof typeof KINDS
const ALL = Object.keys(KINDS) as Kind[]
const send = async (kind: Kind, result: unknown) => {
  const spy = vi.spyOn(api, KINDS[kind].method)
  if (result instanceof Error) spy.mockRejectedValue(result); else spy.mockResolvedValue(result as never)
  await KINDS[kind].submit()
  return spy
}

/** Sentences that claim to know the outcome. */
const CLAIMS = /Nothing was saved|same as before|still recorded|weren't saved|already deleted/

beforeEach(() => {
  Object.values(spies).forEach((s) => s.mockReset())
  vi.spyOn(tokenManager, 'getCurrentOrganizationId').mockReturnValue('org')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('confirmed changes', () => {
  it.each([
    ['add', 'Dependency added: web-app → auth-service. Recorded in the audit log.'],
    ['edit', 'Dependency updated: auth-service → postgres-main. Recorded in the audit log.'],
    ['delete', 'Dependency deleted: auth-service → postgres-main. Recorded in the audit log.'],
  ] as [Kind, string][])('%s: one sentence, this workspace\'s data is refreshed, and the dialog closes', async (kind, sentence) => {
    const refreshed = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    await send(kind, SAVED)
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spies.onSaved.mock.calls[0][0]).toBe(sentence)
    expect(refreshed).toHaveBeenCalledWith({ queryKey: ['dependencies', 'org'] })
    expect(spies.onClose).toHaveBeenCalledTimes(1)
  })

  it('add sends what was chosen', async () => {
    const post = await send('add', SAVED)
    expect(post.mock.calls[0]).toEqual(['/api/dependencies', {
      source_service_id: 'id-web-app', target_service_id: 'id-auth-service', dependency_type: 'runtime', description: undefined, is_critical: false, metadata: undefined,
    }, { timeout: 15_000 }])
  })

  it('edit sends only what changed, and clears a description with an empty one', async () => {
    const put = vi.spyOn(api, 'put').mockResolvedValue(SAVED as never)
    open({ kind: 'edit', dep: ROW })
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: '' } })
    await press('Save changes')
    expect(JSON.parse(JSON.stringify(put.mock.calls[0][1]))).toEqual({ description: '' })
  })

  // 3b-11: real change, no change and failed save each say their own thing, from the server's answer alone.
  it.each([
    ['a form nobody touched', async () => { open({ kind: 'edit', dep: ROW }); await press('Save changes') }, {}, {}],
    ['a value someone else had just saved', () => KINDS.edit.submit(), { is_critical: true }, { is_critical: true }],
  ])('an edit the server says changed nothing (%s): says so, and never that it was recorded', async (_name, submit, sent, stored) => {
    const put = vi.spyOn(api, 'put').mockResolvedValue(unchanged(stored) as never)
    const refreshed = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    await submit()
    expect(JSON.parse(JSON.stringify(put.mock.calls[0][1]))).toEqual(sent)
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spies.onSaved.mock.calls[0][0]).toBe(NO_CHANGE)
    expect(refreshed).toHaveBeenCalledWith({ queryKey: ['dependencies', 'org'] })
    expect(spies.onClose).toHaveBeenCalledTimes(1)
  })

  // 3br-3
  it.each([
    ['its type', { dependency_type: 'runtime' }],
    ['critical', { is_critical: !ROW.isCritical }],
    ['its description', { description: 'Sessions' }],
    ['its description, now gone', { description: null }],
  ])('nothing saved because someone else changed %s: says that, not that it already has these details', async (_name, stored) => {
    vi.spyOn(api, 'put').mockResolvedValue(unchanged(stored) as never)
    const refreshed = vi.spyOn(QueryClient.prototype, 'invalidateQueries')
    open({ kind: 'edit', dep: ROW })
    await press('Save changes')
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spies.onSaved.mock.calls[0][0]).toBe(SOMEONE_ELSE)
    expect(refreshed).toHaveBeenCalledWith({ queryKey: ['dependencies', 'org'] })
  })
  it('a field the person did change counts as equal when the server says so, however it is written', async () => {
    // Typed as &lt;: the server stores that and < as one value, and the page reads it back as <.
    vi.spyOn(api, 'put').mockResolvedValue(unchanged({ description: 'a &lt; b' }) as never)
    open({ kind: 'edit', dep: { ...ROW, description: 'a < b' } })
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'a &lt; b' } })
    await press('Save changes')
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spies.onSaved.mock.calls[0][0]).toBe(NO_CHANGE)
  })

  it('a real change says it was recorded, and not that none was needed', async () => {
    await send('edit', SAVED)
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spies.onSaved.mock.calls[0][0]).toMatch(/^Dependency updated: .* Recorded in the audit log\.$/)
  })

  it('a failed save claims neither', async () => {
    await send('edit', answer(500, body('x', 'DEPENDENCY_NOT_SAVED')))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your changes. This dependency is the same as before.")
    expect(spies.onSaved).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toMatch(/No changes were needed|audit log/)
  })

  it('an edit answer that does not say whether anything changed is unknown, not recorded', async () => {
    await send('edit', { data: { success: true, data: { id: 'd6' } } })
    expect(await screen.findByRole('alert')).toHaveTextContent("We couldn't confirm whether your change was saved.")
    expect(spies.onSaved).not.toHaveBeenCalled()
  })
})

describe('the server proved nothing was saved (DEPENDENCY_NOT_SAVED)', () => {
  it.each([
    ['add', "Couldn't add this dependency. Nothing was saved."],
    ['edit', "Couldn't save your changes. This dependency is the same as before."],
    ['delete', "Couldn't delete this dependency. It's still recorded."],
  ] as [Kind, string][])('%s: "%s", and Try again sends it again', async (kind, sentence) => {
    const spy = await send(kind, answer(500, body('x', 'DEPENDENCY_NOT_SAVED')))
    expect(await screen.findByRole('alert')).toHaveTextContent(sentence)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    spy.mockResolvedValue(SAVED as never)
    await press('Try again')
    await waitFor(() => expect(spies.onSaved).toHaveBeenCalledTimes(1))
    expect(spy).toHaveBeenCalledTimes(2)
  })
})

describe('nobody can say whether it was saved', () => {
  const UNCLEAR: [string, unknown][] = [
    ['DEPENDENCY_OUTCOME_UNKNOWN', answer(500, body('x', 'DEPENDENCY_OUTCOME_UNKNOWN'))],
    ['a 500 without a code', answer(500, body('Internal server error'))],
    ['a gateway 502 page', answer(502, '<html>Bad gateway</html>')],
    ['a gateway 504', answer(504, '')],
    ['a 408', answer(408, body('Request timeout'))],
    ['a 403 page from something in between', answer(403, '<html>Forbidden</html>')],
    ['no connection', noAnswer('ERR_NETWORK')],
    ['a timeout', noAnswer('ECONNABORTED')],
    ['a 200 without success', { data: {} }],
  ]
  it.each(ALL.flatMap((kind) => UNCLEAR.map(([name, result]) => [kind, name, result] as [Kind, string, unknown])))('%s, %s', async (kind, _name, result) => {
    await send(kind, result)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(kind === 'delete'
      ? "We couldn't confirm whether the dependency was deleted. Refresh the list before trying again."
      : "We couldn't confirm whether your change was saved. Refresh the list before trying again.")
    expect(document.body.textContent).not.toMatch(CLAIMS)
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expect(spies.onUnknown).toHaveBeenCalledTimes(1)
    await press('Refresh list')
    expect(spies.onRefresh).toHaveBeenCalledTimes(1)
    expect(spies.onClose).toHaveBeenCalledTimes(1)
  })
})

describe('refusals', () => {
  it.each([
    ['add', 'One of these services no longer exists. Refresh and choose again.'],
    ['edit', "This dependency no longer exists. It was deleted after you opened it. Your changes weren't saved."],
    ['delete', 'This dependency was already deleted.'],
  ] as [Kind, string][])('%s, 404: "%s"', async (kind, sentence) => {
    await send(kind, answer(404, body('Dependency not found')))
    expect(await screen.findByRole('alert')).toHaveTextContent(sentence)
    await press('Close and refresh')
    expect(spies.onRefresh).toHaveBeenCalledTimes(1)
    expect(spies.onClose).toHaveBeenCalledTimes(1)
  })

  it.each([['add', 'Depends on'], ['edit', 'Type']] as [Kind, string][])('%s, 409: the sentence belongs to "%s", the form keeps its values, and changing it clears the sentence', async (kind, field) => {
    await send(kind, answer(409, body('This dependency already exists')))
    expect(await screen.findByRole('alert')).toHaveTextContent('This dependency already exists.')
    const control = screen.getByLabelText(field)
    expect(control).toBeInvalid()
    expect(control).toHaveAccessibleDescription('This dependency already exists.')
    fireEvent.change(control, { target: { value: kind === 'add' ? 'id-api-gateway' : 'deployment' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a service as its own dependency', async () => {
    await send('add', answer(400, body("A service can't depend on itself.")))
    expect(await screen.findByRole('alert')).toHaveTextContent("A service can't depend on itself.")
  })

  it.each(ALL)('%s, 403 from the role check: closes, and the page becomes read-only', async (kind) => {
    await send(kind, answer(403, { error: 'Insufficient permissions', required: ['owner', 'admin'], current: 'member' }))
    await waitFor(() => expect(spies.onForbidden).toHaveBeenCalledTimes(1))
    expect(spies.onClose).toHaveBeenCalledTimes(1)
    expect(spies.onSaved).not.toHaveBeenCalled()
  })

  it.each(ALL)('%s, another refusal: says only that it did not go through', async (kind) => {
    await send(kind, answer(400, body('Validation failed')))
    expect((await screen.findByRole('alert')).textContent).toBe({ add: "Couldn't add this dependency.", edit: "Couldn't save your changes.", delete: "Couldn't delete this dependency." }[kind])
    expect(document.body.textContent).not.toMatch(CLAIMS)
  })

  it.each(ALL)('%s, the session moved to another workspace: nothing is sent', async (kind) => {
    vi.mocked(tokenManager.getCurrentOrganizationId).mockReturnValue('other')
    const spy = await send(kind, SAVED)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your session switched to another organization. Reload the page and try again.')
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('the forms', () => {
  it('add: a source can be given; it is never offered as its own dependency', () => {
    open({ kind: 'add', sourceServiceId: 'id-web-app' })
    expect(screen.getByLabelText('Service')).toHaveValue('id-web-app')
    expect(within(screen.getByLabelText('Depends on')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Select a service', 'api-gateway', 'auth-service'])
    expect(within(screen.getByLabelText('Type')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Runtime', 'Data', 'Deployment', 'Shared library'])
    expect(screen.getByText(/Labeled Critical in the graph and list\. The Critical only filter shows it\./)).toBeInTheDocument()
  })
  it('edit: shows the services, who recorded it and when, and says how to change the services', () => {
    open({ kind: 'edit', dep: ROW })
    const dialog = screen.getByRole('dialog', { name: 'Edit dependency' })
    expect(dialog).toHaveTextContent('auth-service → postgres-main')
    expect(dialog).toHaveTextContent('To change the services, delete this dependency and add a new one.')
    expect(dialog).toHaveTextContent(/Recorded by owner@example\.invalid on Dec 14/)
    expect(screen.queryByLabelText('Service')).not.toBeInTheDocument()
  })
  it('delete: says what it does', () => {
    open({ kind: 'delete', dep: ROW })
    expect(screen.getByRole('dialog', { name: 'Delete this dependency?' })).toHaveTextContent('This permanently deletes the dependency. Both services stay registered. The deletion is recorded in the audit log.')
  })
  it('while saving, nothing closes the dialog or sends twice', async () => {
    const spy = vi.spyOn(api, 'delete').mockReturnValue(new Promise(() => {}))
    open({ kind: 'delete', dep: ROW })
    await press('Delete')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(spies.onClose).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
