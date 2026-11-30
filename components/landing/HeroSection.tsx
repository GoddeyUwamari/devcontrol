'use client'

import type { ReactNode } from 'react'

// The hero, the "What your first scan covers" cards and the audit strip follow the founder-approved
// mock (colours, sizes, spacing and copy): the base classes are its 390 px design, the `sm:`/`lg:`
// classes its 1280 px design. Pixel `leading-*` values are the mock font's normal line heights.

// "GDPR Ready" was removed: no dedicated GDPR program (DPA, subprocessor list, data-subject
// tooling) exists to substantiate it — see the Phase 5 product-truthfulness audit. Do not
// re-add a GDPR badge here without real, traceable implementation evidence behind it.
// No SOC 2 badge either: SOC 2 is readiness planning only, not an audit or certification.
const trustBadges = ['Read-only access', 'No agents', 'AES-256 encryption']

interface SampleRow {
  title: string
  subtitle: string
  /** A sample monthly cost, in whole dollars. */
  monthly: number
}

/**
 * The hero's sample panel: what a first scan can find, as an illustration.
 * Not a customer's data, and the panel says so (its "Sample data" tag and the
 * caption under it).
 */
const SAMPLE_ROWS: SampleRow[] = [
  { title: 'Server running but idle', subtitle: 'Waste · Idle EC2 instance', monthly: 142 },
  { title: 'Storage attached to nothing', subtitle: 'Waste · Unattached EBS volume', monthly: 38 },
  { title: 'Old storage type, cheaper one exists', subtitle: 'Optimization · gp2 to gp3 upgrade', monthly: 21 },
  { title: 'Steady server billed on demand', subtitle: 'Commitment · 1-yr Reserved Instance', monthly: 64 },
]

interface ScanArea {
  title: string
  line: string
  /** The existing marketing page for this area. */
  href: string
  icon: ReactNode
}

const SCAN_AREAS: ScanArea[] = [
  {
    title: 'AWS cost optimization',
    line: 'Find idle and underutilized resources.',
    href: '/platform/costs',
    icon: (
      <span className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-[#6D28D9] sm:h-[34px] sm:w-[34px]">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="h-4 w-4 sm:h-[18px] sm:w-[18px]"
        >
          <path d="M12 3v18M16.5 7.5c0-1.7-2-3-4.5-3s-4.5 1.3-4.5 3 2 2.6 4.5 3 4.5 1.3 4.5 3-2 3-4.5 3-4.5-1.3-4.5-3" />
        </svg>
      </span>
    ),
  },
  {
    title: 'Security posture',
    line: 'Spot risky configurations.',
    href: '/solutions/security',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[26px] w-[26px] sm:h-[30px] sm:w-[30px]">
        <path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5z" fill="#6D28D9" />
        <path
          d="M8.5 12l2.5 2.5 4.5-5"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    title: 'Operational health',
    line: 'Keep your cloud running efficiently.',
    href: '/platform/service-health',
    icon: (
      <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[22px] w-[22px] sm:h-[26px] sm:w-[26px]">
        <rect x="3" y="13" width="4.5" height="8" rx="1.2" fill="#6D28D9" />
        <rect x="9.75" y="8" width="4.5" height="13" rx="1.2" fill="#6D28D9" />
        <rect x="16.5" y="3" width="4.5" height="18" rx="1.2" fill="#6D28D9" />
      </svg>
    ),
  },
]

/** The sum of the sample costs above, so the total can never disagree with its rows. */
const SAMPLE_TOTAL = SAMPLE_ROWS.reduce((sum, row) => sum + row.monthly, 0)

const perMonth = (dollars: number) => `$${dollars.toLocaleString('en-US')}/mo`

/**
 * Labelled sample findings, in the same style as the in-app preview panel
 * (components/dashboard/dashboard-unconnected-preview.tsx). Not interactive.
 * The tag and the caption are always shown, and name the panel for assistive
 * technology.
 */
function SamplePanel() {
  return (
    <div className="min-w-0 sm:max-w-[470px]" data-testid="hero-sample">
      <section
        className="overflow-hidden rounded-[14px] border border-[#ECE8F8] bg-white shadow-[0_10px_26px_rgba(20,17,43,0.08)] sm:rounded-[16px] sm:shadow-[0_12px_32px_rgba(20,17,43,0.08)]"
        aria-labelledby="hero-sample-panel-title hero-sample-panel-tag"
        aria-describedby="hero-sample-panel-caption"
        data-testid="hero-sample-panel"
      >
        <div className="flex items-center justify-between border-b border-[#F0EDF9] px-[18px] py-4 sm:px-6 sm:py-5">
          <h2
            id="hero-sample-panel-title"
            className="m-0 text-[16px] font-semibold leading-[20px] text-[#14112B] sm:text-[18px] sm:leading-[21px]"
          >
            Cost optimization
          </h2>
          <span
            id="hero-sample-panel-tag"
            className="shrink-0 rounded-full bg-[#EDE9FE] px-2.5 py-[5px] text-[11px] font-semibold uppercase leading-[14px] tracking-[0.04em] text-[#5B21B6] sm:px-3 sm:py-1.5 sm:text-[12px] sm:leading-[15px]"
            data-testid="hero-sample-panel-tag"
          >
            Sample data
          </span>
        </div>
        <ul className="m-0 list-none p-0">
          {SAMPLE_ROWS.map((row) => (
            <li
              key={row.title}
              className="flex items-center justify-between gap-3 border-b border-[#F0EDF9] px-[18px] py-[13px] last:border-b-0 sm:gap-4 sm:px-6 sm:py-4"
              data-testid="hero-sample-panel-row"
            >
              <div className="min-w-0">
                <p className="m-0 text-[14px] font-semibold leading-[17px] text-[#14112B] sm:text-[15px] sm:leading-[19px]">{row.title}</p>
                <p className="m-0 mt-0.5 text-[12px] leading-[15px] text-[#5B5670] sm:mt-[3px] sm:text-[13px] sm:leading-[16px]">
                  {row.subtitle}
                </p>
              </div>
              {/* Fixed green: lighter greens fall below AA for text on white. */}
              <span
                className="shrink-0 text-[15px] font-bold leading-[19px] text-[#15803D] sm:text-[17px] sm:leading-[20px]"
                data-testid="hero-sample-panel-row-value"
              >
                {perMonth(row.monthly)}
              </span>
            </li>
          ))}
        </ul>
        <div
          className="mx-3.5 mb-3.5 mt-0.5 flex items-center justify-between rounded-[10px] bg-[#EDE9FE] px-4 py-[13px] sm:mx-5 sm:mb-5 sm:mt-1 sm:rounded-[12px] sm:px-5 sm:py-4"
          data-testid="hero-sample-panel-total"
        >
          <p className="m-0 text-[14px] font-semibold leading-[17px] text-[#2E2650] sm:text-[15px] sm:leading-[19px]">
            Estimated monthly saving
          </p>
          <span
            className="shrink-0 text-[22px] font-extrabold leading-[26px] text-[#5B21B6] sm:text-[26px] sm:leading-[31px]"
            data-testid="hero-sample-panel-total-value"
          >
            {perMonth(SAMPLE_TOTAL)}
          </span>
        </div>
      </section>
      <p
        id="hero-sample-panel-caption"
        className="m-0 mt-3 flex gap-2 text-[12px] leading-[1.5] text-[#5B5670] sm:mt-3.5 sm:text-[13px]"
        data-testid="hero-sample-panel-caption"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="#6D28D9"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
          className="mt-px h-[15px] w-[15px] shrink-0 sm:h-4 sm:w-4"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 11v6M12 7.5v.01" />
        </svg>
        Illustrative example. Actual findings and savings estimates depend on your AWS account data.
      </p>
    </div>
  )
}

/** Centred heading between rules, then one card per area, each linked to that area's page. */
function ScanCoverage() {
  return (
    <section className="mt-10 sm:mt-16" aria-labelledby="hero-scan-title" data-testid="hero-scan-coverage">
      <div className="flex items-center gap-3.5 sm:gap-6">
        <span aria-hidden="true" className="flex-1 border-t border-[#DCD5F2]" />
        <h2
          id="hero-scan-title"
          className="m-0 whitespace-nowrap text-[18px] font-bold leading-[21px] text-[#14112B] sm:text-[20px] sm:leading-[24px]"
        >
          What your first scan covers
        </h2>
        <span aria-hidden="true" className="flex-1 border-t border-[#DCD5F2]" />
      </div>
      <div
        className="mt-[18px] grid grid-cols-1 gap-3 sm:mt-[26px] sm:gap-5 lg:grid-cols-3"
        data-testid="hero-scan-cards"
      >
        {SCAN_AREAS.map((area) => (
          <a
            key={area.title}
            href={area.href}
            className="flex items-center gap-3.5 rounded-[12px] border border-[#ECE8F8] bg-white p-4 text-[#14112B] no-underline sm:gap-4 sm:rounded-[14px] sm:p-[22px] sm:shadow-[0_6px_18px_rgba(20,17,43,0.05)]"
            data-testid="hero-scan-card"
          >
            <span className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-full bg-[#EDE9FE] sm:h-[52px] sm:w-[52px]">
              {area.icon}
            </span>
            <span className="min-w-0 flex-auto">
              <span className="block text-[15px] font-bold leading-[19px] sm:text-[16px] sm:leading-[20px]">{area.title}</span>
              <span className="mt-[3px] block text-[13px] leading-[16px] text-[#5B5670] sm:mt-1 sm:text-[14px] sm:leading-[17px]">
                {area.line}
              </span>
            </span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="#6D28D9"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-[18px] w-[18px] shrink-0 sm:h-5 sm:w-5"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          </a>
        ))}
      </div>
    </section>
  )
}

/** The dark "Rather talk it through?" strip: stacked on a phone, one row from sm. */
function AuditStrip() {
  return (
    <section
      className="mt-6 flex flex-col gap-3 rounded-[14px] bg-[#16122F] px-5 py-[22px] sm:mt-8 sm:flex-row sm:flex-wrap sm:items-center sm:gap-5 sm:rounded-[16px] sm:px-7"
      aria-labelledby="hero-audit-title"
      data-testid="hero-audit-card"
    >
      <div className="flex items-center gap-3 sm:gap-5">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="h-[30px] w-[30px] shrink-0 sm:h-9 sm:w-9"
        >
          <path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20.5l1.6-5A8.5 8.5 0 1 1 21 11.5z" />
          <path d="M8.5 11.5l2.5 2.5 4.5-4.5" />
        </svg>
        <h2 id="hero-audit-title" className="m-0 text-[19px] font-bold leading-[23px] text-white sm:text-[21px] sm:leading-[25px]">
          Rather talk it through?
        </h2>
      </div>
      <p className="m-0 text-[14px] leading-[1.5] text-[#D6D2E8] sm:flex-[1_1_280px] sm:text-[15px] sm:leading-[19px]">
        Book a free 15-minute AWS audit with our team. No commitment.
      </p>
      <a
        href="/contact"
        className="flex justify-center rounded-[10px] bg-white px-5 py-[13px] text-[15px] font-semibold leading-[19px] text-[#16122F] transition-colors hover:bg-slate-100 sm:px-[26px]"
      >
        Book a free audit
      </a>
    </section>
  )
}

export function HeroSection() {
  return (
    <section className="bg-[#F6F4FE] pt-8 pb-10 sm:pt-14 sm:pb-[72px]" data-testid="hero-section">
      <div className="mx-auto w-full max-w-[1168px] px-4 sm:px-6">
        {/* Two columns from lg: the copy, then the sample panel (470px at most). Stacked, in that order, below. */}
        <div
          className="grid grid-cols-1 items-start gap-8 sm:gap-12 lg:grid-cols-[minmax(0,1fr)_min(470px,calc(50%-64px))]"
          data-testid="hero-columns"
        >
          <div className="min-w-0" data-testid="hero-copy">
            <p className="m-0 text-[13px] font-semibold leading-[16px] text-[#6D28D9] sm:text-[14px] sm:leading-[17px]">
              AI-powered cloud operations &amp; infrastructure intelligence
            </p>

            <h1 className="m-0 mt-3 text-[40px] font-extrabold leading-[1.06] tracking-[-0.03em] text-[#14112B] sm:mt-3.5 sm:text-[60px] sm:leading-[1.04] sm:tracking-[-0.035em]">
              Find the <span className="text-[#7c3aed]">AWS waste</span> and risks hiding in your account.
            </h1>

            <p className="m-0 mt-[18px] text-[16px] leading-[1.55] text-[#3F3A56] sm:mt-6 sm:max-w-[520px] sm:text-[18px]">
              Connect read-only to uncover idle resources, security risks and cloud cost drivers. No agents. No code
              changes.
            </p>

            <div className="mt-6 flex flex-col gap-3.5 sm:mt-[30px] sm:flex-row sm:flex-wrap sm:items-center sm:gap-7">
              <a
                href="/register"
                className="inline-flex w-full items-center justify-center gap-2.5 rounded-[10px] bg-[#6D28D9] px-5 py-[15px] text-[16px] font-semibold leading-[20px] text-white shadow-[0_6px_18px_rgba(109,40,217,0.28)] transition-[opacity,transform,translate] duration-150 motion-safe:hover:-translate-y-px hover:opacity-90 motion-reduce:transform-none motion-reduce:transition-none sm:w-auto sm:px-7"
              >
                Find My AWS Waste <span aria-hidden="true">→</span>
              </a>
              <a
                href="/tour"
                className="inline-flex min-h-11 items-center justify-center gap-2 text-[15px] font-semibold leading-[19px] text-[#6D28D9] hover:text-[#5B21B6] hover:underline"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="#6D28D9"
                  aria-hidden="true"
                  className="h-[13px] w-[13px] sm:h-3.5 sm:w-3.5"
                >
                  <path d="M6 4l14 8-14 8z" />
                </svg>
                Take a product tour
              </a>
            </div>

            <p className="m-0 mt-2.5 text-center text-[13px] leading-[1.5] text-[#5B5670] sm:mt-[22px] sm:text-left sm:text-[14px] sm:leading-[17px]">
              One CloudFormation stack · Takes a few minutes · Delete the stack anytime
            </p>

            <ul
              className="m-0 mt-3.5 flex list-none flex-wrap justify-center gap-2 p-0 sm:justify-start sm:gap-2.5"
              aria-label="Trust badges"
            >
              {trustBadges.map((label) => (
                <li
                  key={label}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#E6E1F5] bg-white px-3 py-[7px] text-[13px] font-medium leading-[16px] text-[#14112B] sm:gap-2 sm:px-4 sm:py-2 sm:text-[14px] sm:leading-[17px]"
                  data-testid="hero-trust-badge"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#6D28D9"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="h-[13px] w-[13px] sm:h-[15px] sm:w-[15px]"
                  >
                    <path d="M5 12l5 5L20 7" />
                  </svg>
                  {label}
                </li>
              ))}
            </ul>
          </div>

          <SamplePanel />
        </div>

        <ScanCoverage />
        <AuditStrip />
      </div>
    </section>
  )
}
