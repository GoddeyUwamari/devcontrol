'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import awsAccountsService, { type AwsAccount, type ConnectAwsResult, type ConnectInitData, type ConnectionChecks } from '@/lib/services/aws-accounts.service'
import { useAuth } from '@/lib/contexts/auth-context'
import { PageHeader } from '@/components/ui/typography'
import {
  ACCOUNTS_ERROR,
  AMBIGUOUS_TEXT,
  CONNECTED_PAGE_SUBTITLE,
  CONNECTED_TOAST,
  CONNECTION_PAGE_TITLE,
  COST_EXPLORER_BILLING_NOTE,
  MANUAL_SETUP_ID,
  PAGE_SUBTITLE,
  PAGE_TITLE,
  SECURITY_ID,
  SIDE_MANUAL_LINK,
  SIDE_NEED_HELP,
  SIDE_READS,
  SIDE_READS_TITLE,
  SIDE_SECURITY,
  SIDE_SECURITY_LINK,
  SIDE_SECURITY_TITLE,
  SUPPORT_MAILTO,
} from './connectAwsCopy'
import { CONNECTION_CHECKS_KEY } from './ConnectionChecksParts'
import { ConnectSetup } from './ConnectSetup'
import { ConnectedView, type JustConnected } from './ConnectedView'
import { DisconnectSentence } from './connectAwsParts'
import { SecurityExplanation } from './SecurityExplanation'
import { usableLaunchStack } from './launchStackUrl'

type PageView = 'loading' | 'connected' | 'ambiguous' | 'setup'

/**
 * The page title and subtitle by view (AWS connect PR D1, T1-T3): the setup keeps "Connect your
 * AWS account"; a page that shows (or is about to show) an existing connection is "AWS connection",
 * with a subtitle only when connected.
 */
function pageHeading(view: PageView): { title: string; subtitle: string | undefined } {
  if (view === 'setup') return { title: PAGE_TITLE, subtitle: PAGE_SUBTITLE }
  return { title: CONNECTION_PAGE_TITLE, subtitle: view === 'connected' ? CONNECTED_PAGE_SUBTITLE : undefined }
}

/** The organization's active connection row, which the connected view describes. */
function activeAccount(accounts: AwsAccount[] | undefined): AwsAccount | null {
  return accounts?.find((account) => account.status === 'active') ?? null
}

/**
 * Connect AWS. The page reads the server's connection state first (GET /api/aws/accounts):
 * a connected organization sees its connection, never the setup form; only an organization
 * that isn't connected loads connect-init and the setup.
 */
export default function ConnectAwsPage() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const { organization } = useAuth()
  const orgId = organization?.id ?? null

  const accountsQuery = useQuery({
    queryKey: ['aws-accounts'],
    queryFn: awsAccountsService.getAccountsAndConnection,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  })
  const [justConnected, setJustConnected] = useState<JustConnected | null>(null)
  const [initData, setInitData] = useState<ConnectInitData | null>(null)
  const [initError, setInitError] = useState<string | null>(null)
  const initStarted = useRef(false)

  const connection = accountsQuery.data?.connection
  const view: PageView = justConnected ? 'connected'
    : accountsQuery.isPending ? 'loading'
    : connection === 'connected' ? 'connected'
    : connection === 'ambiguous' ? 'ambiguous'
    // not_connected, or the state couldn't be read: the server refuses a second connection anyway.
    : 'setup'

  // The External ID and trust policy, only for an organization that isn't connected.
  useEffect(() => {
    if (view !== 'setup' || initStarted.current) return
    initStarted.current = true
    awsAccountsService.connectInit()
      .then(setInitData)
      .catch((err: unknown) => {
        const response = (err as { response?: { status?: number; data?: { message?: string } } })?.response
        // Only an owner may connect AWS: show the server's reason, not a refresh prompt.
        if (response?.status === 403) {
          const reason = (response.data?.message ?? 'Only an organization owner can connect an AWS account').replace(/\.$/, '')
          setInitError(`${reason}. Ask your owner to connect your account.`)
          return
        }
        setInitError('Could not load your trust policy. Please refresh the page.')
        toast.error('Could not start the connect flow. Please refresh and try again.')
      })
  }, [view])

  const handleConnected = (result: ConnectAwsResult) => {
    setJustConnected({ account: result.account, permissionCheck: result.permissionCheck, receivedAt: new Date().toISOString() })
    queryClient.invalidateQueries({ queryKey: ['aws-accounts'] })
    // The dashboard's platform-dashboard-stats query caches for 4 hours with
    // refetchOnMount disabled (see app/(app)/dashboard/page.tsx) — without this,
    // an owner going to the dashboard right after connecting would see the
    // pre-connection (empty) stats for up to 4 hours.
    queryClient.invalidateQueries({ queryKey: ['platform-dashboard-stats'] })
    queryClient.invalidateQueries({ queryKey: ['services-coverage'] })
    // The saved checks of this new connection, never a cached "no checks yet" (review L-2).
    queryClient.invalidateQueries({ queryKey: [CONNECTION_CHECKS_KEY] })
    toast.success(CONNECTED_TOAST)
  }

  const account = justConnected?.account ?? activeAccount(accountsQuery.data?.accounts)
  const heading = pageHeading(view)
  // The saved checks ConnectedView fetches, read from the cache only (no request of its own): the
  // security panel shows a v2 policy's denies only when its served verdict is "matches" (PR-1b part 2).
  const savedChecks = useQuery<ConnectionChecks | null>({
    queryKey: [CONNECTION_CHECKS_KEY, orgId],
    queryFn: () => awsAccountsService.getConnectionChecks(),
    enabled: false,
  })
  const savedPolicy = view === 'connected' ? savedChecks.data?.policyCheck ?? null : null

  return (
    <div className="min-h-screen bg-[var(--app-page-bg)] font-sans px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 overflow-x-hidden">
      <div className="max-w-7xl mx-auto">
        <div className="grid grid-cols-1 lg:grid-cols-[2fr_1fr] gap-8 lg:gap-12 items-start">

          {/* LEFT */}
          <div>
            <PageHeader className="mb-8" title={heading.title} subtitle={heading.subtitle} />

            {view === 'connected' && (
              <ConnectedView
                account={account}
                justConnected={justConnected}
                orgId={orgId}
                onGoToDashboard={() => router.push('/dashboard')}
                homeRegion={accountsQuery.data?.homeRegion}
              />
            )}

            {view === 'ambiguous' && (
              <div role="alert" data-testid="connection-ambiguous" className="bg-white rounded-2xl border border-amber-200 p-6 text-body text-ink">
                {AMBIGUOUS_TEXT}<DisconnectSentence />
              </div>
            )}

            {view === 'setup' && (
              <>
                {accountsQuery.isError && (
                  <p className="text-meta text-ink-muted mb-4" data-testid="aws-connection-line">{ACCOUNTS_ERROR}</p>
                )}
                <ConnectSetup
                  initData={initData}
                  initError={initError}
                  onConnected={handleConnected}
                  onAlreadyConnected={() => queryClient.invalidateQueries({ queryKey: ['aws-accounts'] })}
                />
              </>
            )}
          </div>

          {/* RIGHT */}
          <div className="lg:sticky lg:top-8">
            <div className="bg-white rounded-2xl border border-slate-200 p-6 sm:p-7">
              <p className="text-label text-ink-muted uppercase tracking-[0.04em] mb-3.5">{SIDE_READS_TITLE}</p>
              <ul className="space-y-2.5 mb-1">
                {SIDE_READS.map((item) => (
                  <li key={item} className="flex items-start gap-2.5 text-ui text-ink-body">
                    <span className="text-ink-success font-semibold shrink-0">✓</span>{item}
                  </li>
                ))}
              </ul>
              <p className="text-meta text-ink-muted mt-3 mb-0" data-testid="cost-explorer-billing-note">{COST_EXPLORER_BILLING_NOTE}</p>

              <p className="text-label text-ink-muted uppercase tracking-[0.04em] mt-6 mb-3.5">{SIDE_SECURITY_TITLE}</p>
              <ul className="space-y-2.5">
                {SIDE_SECURITY.map((item) => (
                  <li key={item} className="flex items-start gap-2.5 text-ui text-ink-body">
                    <span className="shrink-0">🛡️</span>{item}
                  </li>
                ))}
              </ul>

              <p className="text-label uppercase tracking-[0.04em] mt-6 mb-3.5">
                <a href={SUPPORT_MAILTO} className="text-ink-accent hover:text-violet-800 transition-colors">{SIDE_NEED_HELP}</a>
              </p>
              <ul className="space-y-2">
                {view === 'setup' && (
                  <li><a href={`#${MANUAL_SETUP_ID}`} className="text-ui text-ink-accent font-medium hover:text-violet-800 transition-colors">{SIDE_MANUAL_LINK}</a></li>
                )}
                <li><a href={`#${SECURITY_ID}`} className="text-ui text-ink-accent font-medium hover:text-violet-800 transition-colors">{SIDE_SECURITY_LINK}</a></li>
              </ul>
            </div>
          </div>

        </div>

        <div className="mt-8">
          <SecurityExplanation
            cloudFormation={view === 'setup' && usableLaunchStack(initData?.launchStack) !== null}
            setup={view === 'setup'}
            policy={savedPolicy}
          />
        </div>
      </div>
    </div>
  )
}
