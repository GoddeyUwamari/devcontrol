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

const CONTACT = FOOTER_LINKS[FOOTER_LINKS.length - 1]

/** The Dashboard footer (PR A, design §10; match-mock: centred): Docs · Changelog · Status · Contact support · the support email. */
export function DashboardFooter() {
  return (
    <footer className="mt-8 pt-2" data-testid="dashboard-footer">
      <nav aria-label="Help and support" className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-label font-normal text-ink-muted">
        {FOOTER_LINKS.filter((link) => link !== CONTACT).map((link) => (
          <Link key={link.href} href={link.href} className="text-ink-muted no-underline hover:text-ink hover:underline">{link.label}</Link>
        ))}
        {/* The mock's last item: "Contact support · <the support address>". */}
        <span className="inline-flex items-center gap-1">
          <Link href={CONTACT.href} className="text-ink-muted no-underline hover:text-ink hover:underline">{CONTACT.label}</Link>
          <span aria-hidden="true">·</span>
          <a href={SUPPORT_EMAIL_HREF} className="text-ink-muted no-underline hover:text-ink hover:underline" data-testid="dashboard-footer-email">{SUPPORT_EMAIL}</a>
        </span>
      </nav>
    </footer>
  )
}
