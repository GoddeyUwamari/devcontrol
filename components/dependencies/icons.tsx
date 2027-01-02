/** The locked design's icons, path for path. Decorative: the control or text beside each one names it. */
const PATHS = {
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  chevron: 'M6 9l6 6 6-6',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  close: 'M6 6l12 12M18 6L6 18',
  edit: 'M4 20h4L19 9l-4-4L4 16z',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  check: 'M5 12l5 5 9-10',
  back: 'M15 5l-7 7 7 7',
  search: 'M20 20l-3.5-3.5M18 11a7 7 0 1 1-14 0a7 7 0 1 1 14 0',
  alert: 'M12 7v6M12 16.5v.5M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0',
  info: 'M12 11v6M12 7.5v.5M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0',
  warning: 'M12 3l10 18H2zM12 10v5M12 18v.5',
  lock: 'M7 11h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zM8 11V8a4 4 0 0 1 8 0v3',
} as const

export function Icon({ name, size = 16, stroke = 'currentColor', weight = 2, className }: {
  name: keyof typeof PATHS
  size?: number
  stroke?: string
  weight?: number
  className?: string
}) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={weight} className={className}>
      <path d={PATHS[name]} />
    </svg>
  )
}

/** The three dots of an actions menu. */
export function DotsIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
    </svg>
  )
}
