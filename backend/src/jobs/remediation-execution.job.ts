import cron from 'node-cron';
import { listDueRuns } from '../repositories/remediation-execution.repository';
import { withUntaggedClient } from '../services/github-app/db';
import { advance, defaultExecutionDeps, type ExecutionDeps } from '../services/remediation-execution/runner';

/**
 * Remediation worker (Auto-Remediation PR-2): every 15 seconds, moves on the runs
 * that are due. It starts nothing by itself: a run exists only after its approver
 * applied an approval, with every switch on.
 *
 * It looks at runs whatever the switches say, because a run already going must
 * still be ended honestly; the switches are read again before each AWS write.
 * Closed workspaces are included for the same reason: their runs are closed in
 * the database, with no AWS call (services/remediation-execution/runner.ts).
 *
 * One workspace never holds up another: a pass waits for none before it, each run
 * is carried on its own, and only a workspace's own runs count against its limit.
 * Every AWS call also has a time limit (config/remediation-execution.ts), so a
 * call that hangs ends, and its run with it or at its next visit.
 *
 * Safe with several servers and across deploys: a run is held by a lease, and a
 * step without an outcome counts as unknown, never as not sent.
 */
export const REMEDIATION_CRON = '*/15 * * * * *';
/** Due runs listed at each pass: the most the database function gives. */
export const RUNS_PER_TICK = 500;
/** Of those, runs started: a burst this size leaves the connection pool to the rest of the application. The others are due again at the next pass. */
export const STARTED_PER_TICK = 20;
/** Of one workspace, at the same time. There is no limit shared by workspaces: one that is slow would use up the others'. */
export const RUNS_AT_ONCE_PER_WORKSPACE = 4;
const PREFIX = '[remediation-worker]';

type DueRun = Awaited<ReturnType<typeof listDueRuns>>[number];

/** The migration is not applied yet: there can be no run. */
const NOT_MIGRATED = new Set(['42P01', '42883']);
const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? (error as { name?: unknown } | null)?.name ?? 'unknown');

export class RemediationExecutionJob {
  private task: ReturnType<typeof cron.schedule> | null = null;
  /** Passes still going: each ends when the runs it took have been moved on. */
  private readonly passes = new Set<Promise<number>>();
  /** Workspace -> how many of its runs are being carried now. */
  private readonly carrying = new Map<string, number>();
  private listing = false;
  private stopping = false;
  private saidNotMigrated = false;
  private readonly deps: ExecutionDeps;

  constructor(deps: Partial<ExecutionDeps> = {}) {
    this.deps = { ...defaultExecutionDeps, keepGoing: () => !this.stopping, ...deps };
  }

  start(): void {
    this.task ??= cron.schedule(REMEDIATION_CRON, () => { void this.tick(); });
  }

  /** Takes no new step, and waits for the calls in progress so their answers are saved, but not for ever. */
  async stop(waitMs: number): Promise<void> {
    this.stopping = true;
    this.task?.stop();
    this.task = null;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.passes), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
  }

  /** One pass. Returns how many runs it held. It takes what is due now, whatever earlier passes are still waiting for. */
  tick(): Promise<number> {
    if (this.stopping || this.listing) return Promise.resolve(0);
    const pass = this.pass().finally(() => { this.passes.delete(pass); });
    this.passes.add(pass);
    return pass;
  }

  private async pass(): Promise<number> {
    const taken: Array<Promise<boolean>> = [];
    for (const run of await this.due()) {
      if (this.stopping || taken.length >= STARTED_PER_TICK) break;
      if ((this.carrying.get(run.organizationId) ?? 0) < RUNS_AT_ONCE_PER_WORKSPACE) taken.push(this.carry(run));
    }
    return (await Promise.all(taken)).filter(Boolean).length;
  }

  private async due(): Promise<DueRun[]> {
    this.listing = true;
    try {
      return await withUntaggedClient(this.deps.source, (db) => listDueRuns(db, RUNS_PER_TICK));
    } catch (error) {
      if (!NOT_MIGRATED.has(codeOf(error))) console.error(`${PREFIX} listing failed code=${codeOf(error)}`);
      else if (!this.saidNotMigrated) {
        this.saidNotMigrated = true;
        console.log(`${PREFIX} idle: migration 202612301200 is not applied`);
      }
      return [];
    } finally {
      this.listing = false;
    }
  }

  private async carry({ organizationId, executionId }: DueRun): Promise<boolean> {
    this.carrying.set(organizationId, (this.carrying.get(organizationId) ?? 0) + 1);
    try {
      return await advance(this.deps, organizationId, executionId);
    } catch (error) {
      console.error(`${PREFIX} run failed org=${organizationId} execution=${executionId} code=${codeOf(error)}`);
      return false;
    } finally {
      const left = (this.carrying.get(organizationId) ?? 1) - 1;
      if (left > 0) this.carrying.set(organizationId, left);
      else this.carrying.delete(organizationId);
    }
  }
}
