'use client'

import { useSyncExternalStore, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react'
import type { Tone } from '../_lib/outcomes'
import type { Risk } from '@/lib/services/remediation-approvals.service'

/** Colors, sizes and spacing are the locked mock's (mocks/remediation-v3.5-locked). */

const PHONE = '(max-width: 767px)'
const subscribe = (onChange: () => void) => {
  const query = window.matchMedia?.(PHONE)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}
/** The phone board's layout, below 768px. */
export const useIsPhone = () => useSyncExternalStore(subscribe, () => window.matchMedia?.(PHONE).matches ?? false, () => false)

export const CARD: CSSProperties = { background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: 12 }
export const EYEBROW: CSSProperties = { margin: 0, fontSize: 11, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#64748B' }
const LINK_BOX: CSSProperties = { display: 'inline-flex', alignItems: 'center', border: '1px solid #E2E8F0', borderRadius: 8, padding: '0 14px', fontSize: 13, fontWeight: 500, textDecoration: 'none', color: '#334155', background: '#FFFFFF' }

export function Button({ kind = 'outline', height = 40, style, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'outline'; height?: number }) {
  const primary = kind === 'primary'
  return (
    <button
      type="button"
      {...rest}
      style={{
        minHeight: height, padding: '0 14px', borderRadius: 8, fontSize: 13, fontWeight: primary ? 600 : 500, fontFamily: 'inherit',
        border: primary ? 'none' : '1px solid #E2E8F0', background: primary ? (rest.disabled ? '#C4B5FD' : '#6D28D9') : '#FFFFFF',
        color: primary ? '#FFFFFF' : '#334155', cursor: rest.disabled ? 'not-allowed' : 'pointer', opacity: !primary && rest.disabled ? 0.6 : 1, ...style,
      }}
    />
  )
}

export function BoxLink({ href, external, height = 44, children }: { href: string; external?: boolean; height?: number; children: ReactNode }) {
  return <a href={href} {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})} style={{ ...LINK_BOX, minHeight: height }}>{children}</a>
}

export const TONES: Record<Tone, { text: string; dot: string }> = {
  success: { text: '#047857', dot: '#047857' },
  neutral: { text: '#334155', dot: '#64748B' },
  warning: { text: '#B45309', dot: '#B45309' },
  danger: { text: '#B91C1C', dot: '#B91C1C' },
  active: { text: '#5B21B6', dot: '#6D28D9' },
  muted: { text: '#475569', dot: '#94A3B8' },
}

export function StatusLine({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <p style={{ margin: '0 0 3px', display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 600, color: TONES[tone].text }}>
      <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 999, background: TONES[tone].dot, flexShrink: 0 }} />
      <span>{children}</span>
    </p>
  )
}

const PILLS = {
  amber: { background: '#FEF3C7', color: '#92400E' },
  green: { background: '#D1FAE5', color: '#065F46' },
  red: { background: '#FEE2E2', color: '#991B1B' },
  violet: { background: '#EDE9FE', color: '#5B21B6' },
} as const
export const RISK_PILL: Record<Risk['level'], keyof typeof PILLS> = { low: 'green', medium: 'amber', high: 'red' }
export const Pill = ({ color, children }: { color: keyof typeof PILLS; children: ReactNode }) => (
  <span style={{ fontSize: 12, fontWeight: 600, padding: '3px 10px', borderRadius: 999, ...PILLS[color] }}>{children}</span>
)

export function Icon({ size, color, width = 2, children, style }: { size: number; color: string; width?: number; children: ReactNode; style?: CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={style}>
      {children}
    </svg>
  )
}
export const SHIELD = <><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" /><path d="M9 12l2 2 4-4" /></>
export const LOCK = <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>
export const WARNING = <><path d="M12 3l9 16H3z" /><path d="M12 10v4M12 17h.01" /></>
export const INFO = <><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></>
export const PAUSE = <><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></>
export const REFRESH = <><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></>
export const CROSS = <path d="M6 6l12 12M18 6L6 18" />
export const TICK = <path d="M20 6L9 17l-5-5" />
export const ARROW = <path d="M5 12h14M13 6l6 6-6 6" />

const BANNERS = {
  plain: { background: '#FFFFFF', border: '#E2E8F0', chip: '#F1F5F9', icon: '#64748B', title: '#0F172A', body: '#475569' },
  amber: { background: '#FFFBEB', border: '#FDE68A', chip: '#FEF3C7', icon: '#B45309', title: '#78350F', body: '#78350F' },
  violet: { background: '#F5F3FF', border: '#DDD6FE', chip: '#EDE9FE', icon: '#6D28D9', title: '#4C1D95', body: '#4C1D95' },
} as const

/** The setup, access and pause banners (A1, A1b, A2, A3, P). */
export function Banner({ look, icon, title, children, action }: { look: keyof typeof BANNERS; icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  const c = BANNERS[look]
  return (
    <section style={{ background: c.background, border: `1px solid ${c.border}`, borderRadius: 12, padding: '20px 24px', display: 'flex', flexWrap: 'wrap', gap: '16px 20px', alignItems: 'center', justifyContent: 'space-between' }}>
      <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start', minWidth: 0, flex: '1 1 min(600px, 100%)' }}>
        <div style={{ width: 36, height: 36, borderRadius: 10, background: c.chip, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <Icon size={17} color={c.icon}>{icon}</Icon>
        </div>
        <div style={{ minWidth: 0 }}>
          <p style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 600, color: c.title }}>{title}</p>
          <p style={{ margin: 0, fontSize: 13, color: c.body, lineHeight: 1.6 }}>{children}</p>
        </div>
      </div>
      {action}
    </section>
  )
}

/** A plain title-and-sentence card (M-4, M-5, M-6, N-5). */
export function Notice({ title, children, action, alert }: { title?: string; children: ReactNode; action?: ReactNode; alert?: boolean }) {
  return (
    <section role={alert ? 'alert' : undefined} style={{ ...CARD, padding: '18px 22px' }}>
      {title && <p style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 600 }}>{title}</p>}
      <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.55 }}>{children}</p>
      {action && <div style={{ marginTop: 12 }}>{action}</div>}
    </section>
  )
}

export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <Notice alert title="Couldn't load fixes" action={<Button onClick={onRetry} style={{ fontWeight: 600 }}>Try again</Button>}>
      Something went wrong loading this page.
    </Notice>
  )
}

export const Code = ({ children }: { children: ReactNode }) => (
  <code style={{ fontSize: 12, background: '#F1F5F9', padding: '1px 5px', borderRadius: 4 }}>{children}</code>
)
