import Link from 'next/link'
import { SERVICE_LIMIT_CONTACT_HREF } from '@/lib/service-limit/copy'

/** The one existing support address constant (lib/service-limit/copy.ts), never another literal. */
export const SUPPORT_EMAIL_HREF = SERVICE_LIMIT_CONTACT_HREF
export const SUPPORT_EMAIL = SERVICE_LIMIT_CONTACT_HREF.replace(/^mailto:/, '')

export const FOOTER_LINKS = [
  { href: '/docs', label: 'Docs' },
  { href: '/changelog', label: 'Changelog' },
  { href: '/status', label: 'Status' },
  { href: '/contact', label: 'Contact support' },
] as const

/** The Dashboard footer (PR A, design §10): Docs · Changelog · Status · Contact support · the support email. */
export function DashboardFooter() {
  return (
    <footer className="mt-8 pt-4 border-t border-border" data-testid="dashboard-footer">
      <nav aria-label="Help and support" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-muted">
        {FOOTER_LINKS.map((link) => (
          <span key={link.href} className="inline-flex items-center gap-2">
            <Link href={link.href} className="text-ink-muted no-underline hover:text-ink hover:underline">{link.label}</Link>
            <span aria-hidden="true">·</span>
          </span>
        ))}
        <a href={SUPPORT_EMAIL_HREF} className="text-ink-muted no-underline hover:text-ink hover:underline" data-testid="dashboard-footer-email">{SUPPORT_EMAIL}</a>
      </nav>
    </footer>
  )
}
