import type { Client, Pool, PoolClient } from 'pg';

/** The part of pg's Client that sends and receives, which a checkout's handle does not have. */
export type Wire = {
  connection: {
    stream: { destroy(): void; write: (...args: unknown[]) => boolean };
    query: (text: string) => void;
    emit: (event: string, message?: unknown) => boolean;
    on: (event: string, listener: (message: { status: string }) => void) => void;
  };
};

const pidOf = (client: unknown): number => (client as { processID: number }).processID;

/**
 * pg's own client behind a checkout of `pool`. Code gets a handle per checkout
 * (leaseHandle in config/database.ts), and nothing on the handle leads to the
 * client, so a test that watches the connection itself takes it from the pool's
 * event. Attach before the first checkout it is asked about.
 */
export function rawClients(pool: Pool): (handle: PoolClient) => Client & Wire {
  const byPid = new Map<number, Client & Wire>();
  pool.on('acquire', (client) => byPid.set(pidOf(client), client as unknown as Client & Wire));
  return (handle) => {
    const raw = byPid.get(pidOf(handle));
    if (!raw) throw new Error('no connection known for this checkout');
    return raw;
  };
}
