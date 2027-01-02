'use client'

import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { dependencyKeys, SessionOrganizationChangedError } from '@/lib/hooks/use-dependencies'
import { tokenManager } from '@/lib/services/auth.service'
import { dependenciesService, dependencyWriteFailure, SELF_DEPENDENCY_MESSAGE, type DependencyWriteFailure } from '@/lib/services/dependencies.service'
import { sameOnceSaved } from '@/lib/utils/sanitized-text'
import { Icon } from './icons'
import { byName, dayText, DEPENDENCY_TYPES, pairText, sourceName, targetName, TYPE_LABELS, typeLabel } from './model'
import { buttonClass } from './ui'
import type { DependencyType, RegisteredService, ServiceDependency, UpdateDependencyPayload } from '@/lib/types'

export type Change =
  | { kind: 'add'; sourceServiceId: string | null }
  | { kind: 'edit' | 'delete'; dep: ServiceDependency }

export interface ChangeDialogProps {
  organizationId: string
  services: RegisteredService[]
  /** The server confirmed the change and its audit record, or that none was needed: one sentence to show. */
  onSaved: (message: string, change: Change) => void
  /** The server refused because of the person's role. */
  onForbidden: () => void
  /** Nobody knows whether the change was saved. */
  onUnknown: () => void
  onRefresh: () => void
  onClose: () => void
  /** Where the focus goes when the dialog is gone. */
  onReturnFocus: () => void
}

type Failure = DependencyWriteFailure | 'session'

interface FailureText {
  tone: 'red' | 'amber' | 'grey'
  lead: string
  rest?: string
  /** What the person can do next. */
  next: 'retry' | 'refresh' | 'close-and-refresh' | 'close'
}

const UNKNOWN_CHANGE: FailureText = { tone: 'amber', lead: "We couldn't confirm whether your change was saved.", rest: 'Refresh the list before trying again.', next: 'refresh' }

/**
 * What each failure says. "Nothing was saved.", "This dependency is the same as
 * before." and "It's still recorded." are said only for not-saved, which only
 * the server's DEPENDENCY_NOT_SAVED gives. A refusal with no words of its own
 * says just that the change didn't go through.
 */
const FAILURE_TEXT: Record<Change['kind'], Record<'not-saved' | 'refused' | 'unknown' | 'missing', FailureText>> = {
  add: {
    'not-saved': { tone: 'red', lead: "Couldn't add this dependency.", rest: 'Nothing was saved.', next: 'retry' },
    refused: { tone: 'red', lead: "Couldn't add this dependency.", next: 'retry' },
    unknown: UNKNOWN_CHANGE,
    missing: { tone: 'grey', lead: 'One of these services no longer exists.', rest: 'Refresh and choose again.', next: 'close-and-refresh' },
  },
  edit: {
    'not-saved': { tone: 'red', lead: "Couldn't save your changes.", rest: 'This dependency is the same as before.', next: 'retry' },
    refused: { tone: 'red', lead: "Couldn't save your changes.", next: 'retry' },
    unknown: UNKNOWN_CHANGE,
    missing: { tone: 'grey', lead: 'This dependency no longer exists.', rest: "It was deleted after you opened it. Your changes weren't saved.", next: 'close-and-refresh' },
  },
  delete: {
    'not-saved': { tone: 'red', lead: "Couldn't delete this dependency.", rest: "It's still recorded.", next: 'retry' },
    refused: { tone: 'red', lead: "Couldn't delete this dependency.", next: 'retry' },
    unknown: { tone: 'amber', lead: "We couldn't confirm whether the dependency was deleted.", rest: 'Refresh the list before trying again.', next: 'refresh' },
    missing: { tone: 'grey', lead: 'This dependency was already deleted.', next: 'close-and-refresh' },
  },
}
const SESSION_TEXT: FailureText = { tone: 'grey', lead: 'Your session switched to another organization. Reload the page and try again.', next: 'close' }

function failureText(kind: Change['kind'], failure: Failure): FailureText {
  if (failure === 'session') return SESSION_TEXT
  const key = failure === 'not-saved' || failure === 'unknown' || failure === 'missing' ? failure : 'refused'
  return FAILURE_TEXT[kind][key]
}

const DONE: Record<Change['kind'], string> = { add: 'added', edit: 'updated', delete: 'deleted' }
/** The server wrote nothing, so nothing was recorded either (3b-11). */
const NO_CHANGE = 'No changes were needed. This dependency already has these details.'
/** As above, and what the server has isn't what the form shows (3br-3). */
const CHANGED_MEANWHILE = 'Nothing was saved. This dependency has changed since you loaded it.'

/** Resolves once the server confirms: to a sentence, when it says that nothing was written. */
type Send = () => Promise<unknown>

/**
 * Sends one change. The request carries the shared access token, so it is sent
 * only while that token still names this page's organization. If the page moves
 * to another workspace first, nothing is shown there about this one's change.
 */
function useChange(change: Change, { organizationId, onSaved, onForbidden, onUnknown, onClose }: ChangeDialogProps) {
  const queryClient = useQueryClient()
  const [failure, setFailure] = useState<Failure | null>(null)
  const { mutate, isPending } = useMutation({
    mutationFn: async (send: Send) => {
      if (tokenManager.getCurrentOrganizationId() !== organizationId) throw new SessionOrganizationChangedError()
      return send()
    },
  })
  const submit = (send: Send, names: string) => {
    mutate(send, {
      onSuccess: (unchanged) => {
        void queryClient.invalidateQueries({ queryKey: dependencyKeys.all(organizationId) })
        onSaved(typeof unchanged === 'string' ? unchanged : `Dependency ${DONE[change.kind]}: ${names}. Recorded in the audit log.`, change)
        onClose()
      },
      onError: (error) => {
        const why: Failure = error instanceof SessionOrganizationChangedError ? 'session' : dependencyWriteFailure(error)
        if (why === 'forbidden') {
          onForbidden()
          onClose()
          return
        }
        if (why === 'unknown') onUnknown()
        setFailure(why)
      },
    })
  }
  return { submit, isPending, failure, clearFailure: () => setFailure(null) }
}

const NOTICE = {
  red: { box: 'border-[#FECACA] bg-[#FEF2F2]', stroke: '#B91C1C' },
  amber: { box: 'border-[#FCD34D] bg-[#FFFBEB]', stroke: '#B45309' },
  grey: { box: 'border-[#E2E8F0] bg-[#F8FAFC]', stroke: '#475569' },
}

function FailureView({ text, names, busy, onRetry, onRefresh, onClose }: {
  text: FailureText
  names: React.ReactNode
  busy: boolean
  onRetry: () => void
  onRefresh: () => void
  onClose: () => void
}) {
  const refresh = () => { onRefresh(); onClose() }
  return (
    <>
      <div className="text-ui">{names}</div>
      <div role="alert" className={cn('flex gap-2.5 rounded-lg border border-solid px-3.5 py-3 text-ui leading-[1.5] text-slate-700', NOTICE[text.tone].box)}>
        <Icon name="alert" size={18} stroke={NOTICE[text.tone].stroke} className="mt-0.5 shrink-0" />
        <div><b className="font-semibold text-ink">{text.lead}</b>{text.rest && <> {text.rest}</>}</div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {text.next === 'retry' && <><button type="button" disabled={busy} onClick={onClose} className={buttonClass('plain', 'dialog')}>Cancel</button><button type="button" autoFocus disabled={busy} aria-busy={busy} onClick={onRetry} className={buttonClass('primary', 'dialog')}>Try again</button></>}
        {text.next === 'refresh' && <><button type="button" onClick={onClose} className={buttonClass('plain', 'dialog')}>Close</button><button type="button" autoFocus onClick={refresh} className={buttonClass('primary', 'dialog')}>Refresh list</button></>}
        {text.next === 'close-and-refresh' && <button type="button" autoFocus onClick={refresh} className={buttonClass('primary', 'dialog')}>Close and refresh</button>}
        {text.next === 'close' && <button type="button" autoFocus onClick={onClose} className={buttonClass('plain', 'dialog')}>Close</button>}
      </div>
    </>
  )
}

/** Stays open while a change is being sent: its answer must be seen. */
function Shell({ title, busy, onClose, onReturnFocus, children }: { title: string; busy: boolean; onClose: () => void; onReturnFocus: () => void; children: React.ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onCloseAutoFocus={(e) => { e.preventDefault(); onReturnFocus() }}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 overflow-y-auto rounded-xl border-0 p-6 text-ui text-ink shadow-[0_12px_32px_rgba(15,23,42,.18)] [overflow-wrap:anywhere] sm:max-w-[376px]"
      >
        <DialogTitle className="m-0 text-section text-ink">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

const FIELD = 'box-border h-10 w-full rounded-lg border border-solid bg-white px-3 text-ui font-normal text-ink max-md:h-11'
const FIELD_LABEL = 'flex flex-col gap-1.5 text-ui font-medium text-slate-700'

function FieldError({ id, children }: { id: string; children: string }) {
  return <span id={id} role="alert" className="flex items-center gap-1.5 text-ui font-normal text-red-700"><Icon name="alert" size={14} className="shrink-0" />{children}</span>
}

interface Values { type: DependencyType; critical: boolean; description: string }

/** Type, critical and description: the same in Add and Edit. */
function ValueFields({ values, onChange, typeError }: { values: Values; onChange: (values: Values) => void; typeError: string | null }) {
  const errorId = useId()
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <label className={FIELD_LABEL}>Type
          <select value={values.type} aria-invalid={typeError !== null} aria-describedby={typeError ? errorId : undefined} onChange={(e) => onChange({ ...values, type: e.target.value as DependencyType })} className={cn(FIELD, typeError ? 'border-[#B91C1C]' : 'border-[#CBD5E1]')}>
            {DEPENDENCY_TYPES.map((type) => <option key={type} value={type}>{TYPE_LABELS[type]}</option>)}
          </select>
        </label>
        {typeError && <FieldError id={errorId}>{typeError}</FieldError>}
      </div>
      <label className="flex cursor-pointer items-start gap-2.5 text-ui text-slate-700">
        <input type="checkbox" checked={values.critical} onChange={(e) => onChange({ ...values, critical: e.target.checked })} className="mt-0.5 size-4 shrink-0 accent-[#4F46E5]" />
        <span><span className="font-medium">Critical</span><br /><span className="text-ink-muted">Labeled Critical in the graph and list. The Critical only filter shows it.</span></span>
      </label>
      <label className={FIELD_LABEL}>
        <span>Description <span className="font-normal text-ink-muted">(optional)</span></span>
        <textarea value={values.description} onChange={(e) => onChange({ ...values, description: e.target.value })} className={cn(FIELD, 'h-[72px] resize-none border-[#CBD5E1] py-2.5 max-md:h-[72px]')} />
      </label>
    </>
  )
}

const Names = ({ source, target }: { source: string; target: string }) => <><b className="font-semibold">{source}</b> → <b className="font-semibold">{target}</b></>

function Buttons({ busy, submit, danger = false, onClose }: { busy: boolean; submit: string; danger?: boolean; onClose: () => void }) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <button type="button" disabled={busy} onClick={onClose} className={buttonClass('plain', 'dialog')}>Cancel</button>
      <button type="submit" disabled={busy} aria-busy={busy} className={buttonClass(danger ? 'danger' : 'primary', 'dialog')}>{submit}</button>
    </div>
  )
}

function AddDialog({ change, ...props }: ChangeDialogProps & { change: Extract<Change, { kind: 'add' }> }) {
  const [source, setSource] = useState(change.sourceServiceId ?? '')
  const [target, setTarget] = useState('')
  const [values, setValues] = useState<Values>({ type: 'runtime', critical: false, description: '' })
  const { submit, isPending, failure, clearFailure } = useChange(change, props)
  const errorId = useId()
  const services = [...props.services].sort(byName)
  const nameOf = (id: string) => services.find((s) => s.id === id)?.name ?? id

  const send = () => submit(() => dependenciesService.create({
    sourceServiceId: source, targetServiceId: target, dependencyType: values.type, description: values.description || undefined, isCritical: values.critical,
  }), `${nameOf(source)} → ${nameOf(target)}`)

  const inline = failure === 'duplicate' ? 'This dependency already exists.' : failure === 'self' ? SELF_DEPENDENCY_MESSAGE : null
  return (
    <Shell title="Add dependency" busy={isPending} onClose={props.onClose} onReturnFocus={props.onReturnFocus}>
      {failure && !inline ? (
        <FailureView text={failureText('add', failure)} names={<Names source={nameOf(source)} target={nameOf(target)} />} busy={isPending} onRetry={send} onRefresh={props.onRefresh} onClose={props.onClose} />
      ) : (
        <form method="post" onSubmit={(e) => { e.preventDefault(); send() }} className="flex flex-col gap-4">
          <label className={FIELD_LABEL}>Service
            <select required value={source} onChange={(e) => { setSource(e.target.value); if (e.target.value === target) setTarget(''); clearFailure() }} className={cn(FIELD, 'border-[#CBD5E1]')}>
              <option value="" disabled>Select a service</option>
              {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <div className="flex flex-col gap-1.5">
            <label className={FIELD_LABEL}>Depends on
              <select required value={target} aria-invalid={inline !== null} aria-describedby={inline ? errorId : undefined} onChange={(e) => { setTarget(e.target.value); clearFailure() }} className={cn(FIELD, inline ? 'border-[#B91C1C]' : 'border-[#CBD5E1]')}>
                <option value="" disabled>Select a service</option>
                {/* Without the service chosen above: a service can't depend on itself. */}
                {services.filter((s) => s.id !== source).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            {inline && <FieldError id={errorId}>{inline}</FieldError>}
          </div>
          <ValueFields values={values} onChange={(next) => { if (next.type !== values.type) clearFailure(); setValues(next) }} typeError={null} />
          <Buttons busy={isPending} submit="Add dependency" onClose={props.onClose} />
        </form>
      )}
    </Shell>
  )
}

function EditDialog({ change, ...props }: ChangeDialogProps & { change: Extract<Change, { kind: 'edit' | 'delete' }> }) {
  const { dep } = change
  const [values, setValues] = useState<Values>({ type: dep.dependencyType, critical: dep.isCritical, description: dep.description ?? '' })
  const { submit, isPending, failure, clearFailure } = useChange(change, props)

  const send = () => {
    // Only what changed: another person's change to another field is kept. With
    // nothing changed it is still sent, so that the answer is the server's.
    const payload: UpdateDependencyPayload = {
      ...(values.type !== dep.dependencyType && { dependencyType: values.type }),
      ...(values.critical !== dep.isCritical && { isCritical: values.critical }),
      ...(values.description !== (dep.description ?? '') && { description: values.description }),
    }
    submit(async () => {
      const { dependency: stored, changed } = await dependenciesService.update(dep.id, payload)
      if (changed) return
      const same = stored.dependencyType === values.type && stored.isCritical === values.critical && sameOnceSaved(stored.description ?? '', values.description)
      return same ? NO_CHANGE : CHANGED_MEANWHILE
    }, pairText(dep))
  }
  return (
    <Shell title="Edit dependency" busy={isPending} onClose={props.onClose} onReturnFocus={props.onReturnFocus}>
      {failure && failure !== 'duplicate' ? (
        <FailureView text={failureText('edit', failure)} names={<Names source={sourceName(dep)} target={targetName(dep)} />} busy={isPending} onRetry={send} onRefresh={props.onRefresh} onClose={props.onClose} />
      ) : (
        <form method="post" onSubmit={(e) => { e.preventDefault(); send() }} className="flex flex-col gap-4">
          <div className="rounded-[10px] border border-solid border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-3">
            <Names source={sourceName(dep)} target={targetName(dep)} />
            <p className="m-0 mt-1 text-meta leading-[1.45] text-ink-muted">To change the services, delete this dependency and add a new one.</p>
          </div>
          <ValueFields values={values} onChange={(next) => { if (next.type !== values.type) clearFailure(); setValues(next) }} typeError={failure === 'duplicate' ? 'This dependency already exists.' : null} />
          <p className="m-0 text-meta text-ink-muted">Recorded by {dep.createdBy} on {dayText(dep.createdAt)}</p>
          <Buttons busy={isPending} submit="Save changes" onClose={props.onClose} />
        </form>
      )}
    </Shell>
  )
}

function DeleteDialog({ change, ...props }: ChangeDialogProps & { change: Extract<Change, { kind: 'edit' | 'delete' }> }) {
  const { dep } = change
  const { submit, isPending, failure } = useChange(change, props)
  const send = () => submit(() => dependenciesService.delete(dep.id), pairText(dep))
  return (
    <Shell title="Delete this dependency?" busy={isPending} onClose={props.onClose} onReturnFocus={props.onReturnFocus}>
      {failure ? (
        <FailureView text={failureText('delete', failure)} names={<Names source={sourceName(dep)} target={targetName(dep)} />} busy={isPending} onRetry={send} onRefresh={props.onRefresh} onClose={props.onClose} />
      ) : (
        <form method="post" onSubmit={(e) => { e.preventDefault(); send() }} className="flex flex-col gap-4">
          <div className="rounded-[10px] border border-solid border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-3">
            <Names source={sourceName(dep)} target={targetName(dep)} />
            <p className="m-0 mt-1 text-meta text-ink-muted">{typeLabel(dep.dependencyType)}</p>
          </div>
          <p className="m-0 text-ui leading-[1.5] text-ink-muted">This permanently deletes the dependency. Both services stay registered. The deletion is recorded in the audit log.</p>
          <Buttons busy={isPending} submit="Delete" danger onClose={props.onClose} />
        </form>
      )}
    </Shell>
  )
}

export function ChangeDialog({ change, ...props }: ChangeDialogProps & { change: Change }) {
  if (change.kind === 'add') return <AddDialog change={change} {...props} />
  return change.kind === 'edit' ? <EditDialog change={change} {...props} /> : <DeleteDialog change={change} {...props} />
}
