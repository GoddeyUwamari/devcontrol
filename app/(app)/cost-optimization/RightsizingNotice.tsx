'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle, Info } from 'lucide-react';
import { useCurrentRole } from '@/lib/hooks/use-current-role';
import { usePlan } from '@/lib/hooks/use-plan';
import { ASK_BILLING_ADMIN, GO_TO_BILLING, billingHoldText, canManageBillingRole } from '@/lib/plan/tier-required';
import type { Ec2RightsizingAccountState } from '@/lib/types';
import { cn } from '@/lib/utils';
import { NOTICE_PLAN, NOTICE_TITLE } from './rightsizingCopy';
import { rightsizingNotice, type RightsizingNoticeContent } from './rightsizingAccountMessage';

/** The account's one EC2 rightsizing message, under the summary cards (C4b-on ON-8). Nothing when none applies. */
export function RightsizingNotice({ state, region }: { state: Ec2RightsizingAccountState; region: string | null }): ReactNode {
  if (state.planHold) return <BillingHoldNotice hold={state.planHold} />;
  const content = rightsizingNotice(state, { region, now: new Date() });
  return content && <NoticeCard {...content} />;
}

/**
 * A billing hold: the app's own sentence for it, and the way to billing for an owner or admin. Never See plans, never
 * "move to Pro": the customer already pays. The plan is read only here. Nothing until it is known, since the sentence
 * names it. A plan below Pro isn't what the hold withholds EC2 rightsizing from, so "this feature is paused" would be
 * false there: the plan's own sentence, with no action.
 */
function BillingHoldNotice({ hold }: { hold: NonNullable<Ec2RightsizingAccountState['planHold']> }) {
  const { tier, isKnown } = usePlan();
  const canManage = canManageBillingRole(useCurrentRole());
  if (!isKnown) return null;
  if (tier !== 'pro' && tier !== 'enterprise') return <NoticeCard tone="info" sentences={[NOTICE_PLAN]} action={null} />;
  const text = billingHoldText(hold === 'payment' ? 'BILLING_RESTRICTED' : 'SUBSCRIPTION_INACTIVE', tier);
  return <NoticeCard tone="warn" sentences={canManage ? [text] : [text, ASK_BILLING_ADMIN]} action={canManage ? GO_TO_BILLING : null} />;
}

function NoticeCard({ tone, sentences, action }: RightsizingNoticeContent) {
  const warn = tone === 'warn';
  const Icon = warn ? AlertTriangle : Info;
  return (
    <div
      className={cn('mb-6 flex items-start gap-3 rounded-xl border px-4 py-3', warn ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-white')}
      data-testid="rightsizing-notice"
      data-tone={tone}
    >
      <Icon size={16} className={cn('mt-0.5 shrink-0', warn ? 'text-ink-warning' : 'text-ink-muted')} aria-hidden="true" />
      <div className="min-w-0">
        <p className="text-ui font-semibold text-slate-900">{NOTICE_TITLE}</p>
        <p className="text-meta text-slate-700 mt-0.5" data-testid="rightsizing-notice-text">{sentences.join(' ')}</p>
        {action && (
          <Link href={action.href} className="inline-flex min-h-11 sm:min-h-0 items-center mt-1 text-meta font-semibold text-violet-700 hover:text-violet-800">
            {action.label}<span aria-hidden="true">&nbsp;→</span>
          </Link>
        )}
      </div>
    </div>
  );
}
