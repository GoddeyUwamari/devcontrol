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
 * Safe with several servers and across deploys: a run is held by a lease, and a
 * step without an outcome counts as unknown, never as not sent.
 */
export const REMEDIATION_CRON = '*/15 * * * * *';
export const RUNS_PER_TICK = 20;
const AT_ONCE = 4;
const PREFIX = '[remediation-worker]';

/** The migration is not applied yet: there can be no run. */
const NOT_MIGRATED = new Set(['42P01', '42883']);
const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? (error as { name?: unknown } | null)?.name ?? 'unknown');

export class RemediationExecutionJob {
  private task: ReturnType<typeof cron.schedule> | null = null;
  private current: Promise<number> | null = null;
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
    await Promise.race([this.current ?? Promise.resolve(), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
  }

  /** One pass. Returns how many runs it held; a pass still going is not overlapped. */
  tick(): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    this.current ??= this.pass().finally(() => { this.current = null; });
    return this.current;
  }

  private async pass(): Promise<number> {
    let due: Awaited<ReturnType<typeof listDueRuns>>;
    try {
      due = await withUntaggedClient(this.deps.source, (db) => listDueRuns(db, RUNS_PER_TICK));
    } catch (error) {
      if (!NOT_MIGRATED.has(codeOf(error))) console.error(`${PREFIX} listing failed code=${codeOf(error)}`);
      else if (!this.saidNotMigrated) {
        this.saidNotMigrated = true;
        console.log(`${PREFIX} idle: migration 202612301200 is not applied`);
      }
      return 0;
    }
    let held = 0;
    const next = async (): Promise<void> => {
      for (let run = due.shift(); run && !this.stopping; run = due.shift()) {
        try {
          if (await advance(this.deps, run.organizationId, run.executionId)) held += 1;
        } catch (error) {
          console.error(`${PREFIX} run failed org=${run.organizationId} execution=${run.executionId} code=${codeOf(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    return held;
  }
}
