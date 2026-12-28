/** Marks a control or column that is placed but not built yet. */
export function ComingSoonTag({ neutral = false }: { /** The redesign's: violet stays on Scan now, links and the Home badge. */ neutral?: boolean }) {
  return (
    <span className={neutral ? 'inline-block rounded px-1.5 py-0.5 align-middle text-label bg-muted text-ink-body dark:text-slate-200' : 'inline-block rounded px-1.5 py-0.5 align-middle text-label text-violet-800 bg-violet-100'}>
      Coming soon
    </span>
  )
}
