import { format } from 'date-fns';
import { LOW_ACTIVITY_STORAGE_NOTE } from '@/lib/finding-display';
import { LESS_THAN_ONE_CENT, NO_DOLLAR_ESTIMATE } from '@/lib/savings-basis';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_RIGHTSIZING, awsFigureOf, awsSignalFigureOf, type AwsFigure } from '@/lib/aws-figure';
import type { CostRecommendation } from '@/lib/types';
import { cn, formatSavingsCurrency } from '@/lib/utils';
import {
  FIGURE_LABEL, KIND_TEXT, NO_AWS_FIGURE, NO_AWS_FIGURE_IN_USD, NO_SAVING, SIGNALS_TITLE, SIGNAL_AWS_IDLE, SIGNAL_DEVCONTROL, SIGNAL_LOW_ACTIVITY,
  figureBasis, idleAwsUnder, reopenedKind, reopenedRecommendation, reopenedType, signalAwsOver,
} from './rightsizingCopy';

/** AWS's evidence on an opportunity card (C4b-on ON-8). Which figure may be shown is lib/aws-figure.ts's rule. */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** The EC2 rightsizing check's own two findings: never a DevControl figure on them. */
export const isRightsizingFinding = ({ issue }: Pick<CostRecommendation, 'issue'>) => issue === ISSUE_EC2_RIGHTSIZING || issue === ISSUE_EC2_AWS_IDLE;

/** "$58/mo"; under a cent "Less than $0.01/mo", as every row figure. */
const monthly = (amount: number) => `${amount < 0.01 ? LESS_THAN_ONE_CENT : formatSavingsCurrency(amount)}/mo`;

const WITHOUT_AMOUNT = (figure: Exclude<AwsFigure, { state: 'amount' }>): string => {
  switch (figure.state) {
    case 'no_saving': return NO_SAVING[figure.kind];
    case 'not_usd': return NO_AWS_FIGURE_IN_USD;
    case 'none': return NO_AWS_FIGURE;
    case 'withheld': return NO_DOLLAR_ESTIMATE;
  }
};

const BASIS_CLASS = 'text-label text-ink-muted font-medium sm:max-w-[16rem] sm:ml-auto';

/** AWS's figure as the card's headline, labelled as AWS's. `idle`: what stopping the instance would save. */
export function AwsFigureHeadline({ figure, idle }: { figure: AwsFigure; idle: boolean }) {
  if (figure.state !== 'amount') {
    return (
      <div className="sm:text-right" data-testid="opportunity-savings">
        <p className={cn('text-section tabular-nums text-ink-muted', figure.state === 'no_saving' ? 'sm:max-w-[16rem]' : 'sm:whitespace-nowrap')}>{WITHOUT_AMOUNT(figure)}</p>
      </div>
    );
  }
  return (
    <div className="sm:text-right" data-testid="opportunity-savings">
      <p className={cn('text-section tabular-nums sm:whitespace-nowrap', figure.amount < 0.01 ? 'text-ink-muted' : 'text-slate-900')}>
        {monthly(figure.amount)}{idle && " if it's no longer needed"}
      </p>
      <p className="text-label text-ink-muted font-semibold" data-testid="aws-figure-label">{FIGURE_LABEL[figure.kind]}</p>
      <p className={BASIS_CLASS} data-testid="aws-figure-basis">{figureBasis(figure.source)}</p>
      {idle && <p className={cn(BASIS_CLASS, 'mt-1')}>{LOW_ACTIVITY_STORAGE_NOTE}</p>}
    </div>
  );
}

/** Under DevControl's own list-price estimate: AWS's idle figure, attributed. Nothing without one to show. */
export function AwsFigureUnderEstimate({ rec }: { rec: CostRecommendation }) {
  const figure = awsFigureOf(rec);
  return figure.state !== 'amount' ? null : (
    <p className={cn(BASIS_CLASS, 'mt-1.5')} data-testid="aws-figure-under">{idleAwsUnder(figure.kind, monthly(figure.amount), figure.source)}</p>
  );
}

export interface Signals { lines: string[]; disagree: boolean }

/**
 * What each check found, or null. Only where AWS's own signal is served with the finding: DevControl's outcome alone
 * (always served, even with the gate off) never draws the block. They disagree only when DevControl judged the
 * instance, never when it skipped it or couldn't check.
 */
export function signalsOf({ metadata }: Pick<CostRecommendation, 'metadata'>): Signals | null {
  const idle = isRecord(metadata?.aws_idle_estimate);
  const over = isRecord(metadata?.aws_rightsizing_signal) ? textOf(metadata.aws_rightsizing_signal.recommended_instance_type) : null;
  if (!idle && over === null) return null;
  const outcome = isRecord(metadata?.devcontrol_low_activity) ? metadata.devcontrol_low_activity : null;
  const lowActivity = outcome?.kind === 'low_activity';
  const reason = textOf(outcome?.reason);
  const devControl = lowActivity ? SIGNAL_LOW_ACTIVITY
    : reason !== null && Object.prototype.hasOwnProperty.call(SIGNAL_DEVCONTROL, reason) ? SIGNAL_DEVCONTROL[reason] : null;
  const figure = awsSignalFigureOf({ metadata });
  const aws = over === null ? SIGNAL_AWS_IDLE : signalAwsOver(over, figure.state === 'amount' ? monthly(figure.amount) : null);
  return {
    lines: devControl ? [devControl, aws] : [aws],
    disagree: over === null ? reason === 'cpu_peak' || reason === 'network' : lowActivity,
  };
}

export function SignalsBlock({ lines }: Pick<Signals, 'lines'>) {
  return (
    <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2" data-testid="signals">
      <p className="text-label font-semibold text-slate-700">{SIGNALS_TITLE}</p>
      <ul className="list-none m-0 p-0 mt-1 flex flex-col gap-0.5">{lines.map((line) => <li key={line} className="text-meta text-slate-700">{line}</li>)}</ul>
    </div>
  );
}

const dateOf = (value: unknown): string | null => {
  const text = textOf(value);
  return text !== null && !Number.isNaN(Date.parse(text)) ? format(new Date(text), 'MMM d, yyyy') : null;
};

export interface RightsizingHistory { foundOn: string | null; backOn: string | null; reopened: string | null }

/**
 * A rightsizing finding's own dates, and why it came back after a dismissal. Never the row's created_at: each scan
 * writes the row again. The line needs what AWS says now as well as what it said then; without both there is none.
 */
export function rightsizingHistoryOf({ issue, metadata }: Pick<CostRecommendation, 'issue' | 'metadata'>): RightsizingHistory {
  const rightsizing = isRecord(metadata?.ec2_rightsizing) ? metadata.ec2_rightsizing : {};
  const change = isRecord(rightsizing.reopened) ? rightsizing.reopened : null;
  const backOn = dateOf(change?.at);
  return { foundOn: dateOf(rightsizing.first_found_at), backOn, reopened: backOn === null ? null : reopenedLine() };

  function reopenedLine(): string | null {
    const from = textOf(change?.from);
    if (from === null) return null;
    if (change?.kind === 'category') {
      const now = issue === ISSUE_EC2_AWS_IDLE ? KIND_TEXT.idle : KIND_TEXT.over_provisioned;
      return Object.prototype.hasOwnProperty.call(KIND_TEXT, from) ? reopenedKind(now, KIND_TEXT[from]) : null;
    }
    if (change?.kind === 'instance_type') {
      const now = textOf(metadata?.instance_type);
      return now && reopenedType(now, from);
    }
    if (change?.kind === 'recommended_type') {
      const now = isRecord(rightsizing.aws_recommendation) ? textOf(rightsizing.aws_recommendation.recommended_instance_type) : null;
      return now && reopenedRecommendation(now, from);
    }
    return null;
  }
}
