/**
 * L8: the owned-workspace cap and the creation rate limit (founder rulings
 * F4-F9 and F11, 2026-12-27).
 *
 * Drives the real POST /api/organizations over HTTP -- authenticate ->
 * workspaceCreationRateLimiter -> controller -> OrganizationService --
 * against live Postgres; only authService.verifyToken is stubbed, to choose
 * the caller. The limiter keeps its counts for the whole file, so every test
 * uses its own user.
 *
 * "A refusal seeds no feature flag" needs the platform switch on, which is
 * shared by every file: it is in new-workspace-defaults.test.ts (serial).
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import organizationRoutes from '../organizations.routes';
import { authService } from '../../services/auth.service';
import { emailService } from '../../services/email.service';
import { organizationService } from '../../services/organization.service';
import { MAX_OWNED_WORKSPACES, WORKSPACE_CREATIONS_PER_DAY } from '../../config/workspace-limits';

jest.setTimeout(30000);

const F11 =
  "You can't create another workspace. The limit is 3 workspaces that you own. Your existing workspaces are not affected.";
const REFUSED = { success: false, error: F11, code: 'WORKSPACE_LIMIT_REACHED' };
const PASSWORD = 'l8-correct-horse-battery';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const userIds: string[] = [];
const orgIds: string[] = [];
let server: http.Server;
let baseUrl: string;

let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `l8-${label}-${process.pid}-${Date.now().toString(36)}-${counter}`;
}

type Caller = { userId: string; homeOrgId: string };

/** A real signup: a user who owns exactly their signup workspace. */
async function signUp(label: string, email = `${unique(label)}@example.test`): Promise<Caller> {
  const result = await authService.register({ email, password: PASSWORD, fullName: unique(label) });
  userIds.push(result.user.id);
  orgIds.push(result.organization.id);
  return { userId: result.user.id, homeOrgId: result.organization.id };
}

/** A workspace with `userId` as a member, written directly: no cap, no limiter. */
async function insertWorkspace(userId: string, membership: { role?: string; active?: boolean } = {}): Promise<string> {
  const slug = unique('ws');
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, max_users) VALUES ($1, $1, $1, 20) RETURNING id`,
    [slug]
  );
  orgIds.push(rows[0].id);
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, $3, NOW(), $4)`,
    [rows[0].id, userId, membership.role ?? 'owner', membership.active ?? true]
  );
  return rows[0].id;
}

async function softDelete(orgId: string): Promise<void> {
  await pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [orgId]);
}

async function send(caller: Caller, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId: caller.userId,
    email: 'l8-caller@example.test',
    organizationId: caller.homeOrgId,
    role: 'owner',
    type: 'access',
  } as any);
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

async function create(caller: Caller, slug = unique('new')): Promise<{ status: number; body: any; remaining: string | null }> {
  const res = await send(caller, '', { name: slug, slug, displayName: slug });
  const body: any = await res.json();
  if (res.status === 201) orgIds.push(body.data.id);
  return { status: res.status, body, remaining: res.headers.get('ratelimit-remaining') };
}

/** Every membership of the user, with the state of its workspace. */
async function holdings(userId: string) {
  const { rows } = await pool.query(
    `SELECT om.organization_id, om.role, om.is_active, o.is_active AS org_active, o.deleted_at,
            o.subscription_tier, o.max_services, o.max_users, o.updated_at
       FROM organization_memberships om JOIN organizations o ON o.id = om.organization_id
      WHERE om.user_id = $1 ORDER BY om.organization_id`,
    [userId]
  );
  return rows;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/organizations', organizationRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/organizations`;
});

beforeEach(() => {
  jest.spyOn(emailService, 'sendVerificationEmail').mockResolvedValue(true as any);
  jest.spyOn(emailService, 'sendInvitationEmail').mockResolvedValue(true as any);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const table of ['organization_feature_flags', 'organization_memberships', 'sessions', 'analytics_events', 'organization_invitations']) {
    await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1::uuid[])`, [orgIds]);
  }
  await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  await pool.end();
});

describe('the owned-workspace cap', () => {
  it('is 3, and the refusal names the same number', () => {
    expect(MAX_OWNED_WORKSPACES).toBe(3);
    expect(F11).toContain(`The limit is ${MAX_OWNED_WORKSPACES} workspaces`);
  });

  it('the signup workspace counts as one: two more are created, the next is refused with 409 and the F11 text', async () => {
    const user = await signUp('cap');
    expect((await create(user)).status).toBe(201);
    expect((await create(user)).status).toBe(201);
    const refused = await create(user);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual(REFUSED);
    expect(await holdings(user.userId)).toHaveLength(3);
  });

  it('a user over the cap keeps every workspace unchanged and is refused only a new one', async () => {
    const user = await signUp('over');
    for (let i = 0; i < 4; i += 1) await insertWorkspace(user.userId);
    const before = await holdings(user.userId);
    expect(before).toHaveLength(5);
    const refused = await create(user);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual(REFUSED);
    expect(await holdings(user.userId)).toEqual(before);
    expect(await organizationService.getUserOrganizations(user.userId)).toHaveLength(5);
  });

  it('a refusal writes no organization or membership', async () => {
    const user = await signUp('nowrite');
    await insertWorkspace(user.userId);
    await insertWorkspace(user.userId);
    const slug = unique('refused');
    expect((await create(user, slug)).status).toBe(409);
    const { rows } = await pool.query('SELECT 1 FROM organizations WHERE slug = $1 OR name = $1', [slug]);
    expect(rows).toEqual([]);
    expect(await holdings(user.userId)).toHaveLength(3);
  });

  it('deleted workspaces, inactive memberships and non-owner roles do not count', async () => {
    const user = await signUp('uncounted');
    await insertWorkspace(user.userId);
    await softDelete(await insertWorkspace(user.userId));
    await insertWorkspace(user.userId, { active: false });
    for (const role of ['admin', 'member', 'viewer']) await insertWorkspace(user.userId, { role });
    expect((await create(user)).status).toBe(201);
    expect((await create(user)).status).toBe(409);
  });

  it('a suspended workspace that is not deleted still counts', async () => {
    const user = await signUp('suspended');
    await insertWorkspace(user.userId);
    const suspended = await insertWorkspace(user.userId);
    await pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [suspended]);
    expect((await create(user)).status).toBe(409);
  });

  it('parallel creates at cap minus one: exactly one succeeds', async () => {
    const user = await signUp('parallel');
    await insertWorkspace(user.userId);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, () => {
        const slug = unique('par');
        return organizationService.createOrganization({ name: slug, slug, displayName: slug, createdBy: user.userId });
      })
    );
    const created = outcomes.filter((o): o is PromiseFulfilledResult<any> => o.status === 'fulfilled');
    created.forEach((o) => orgIds.push(o.value.id));
    expect(created).toHaveLength(1);
    for (const o of outcomes) {
      if (o.status === 'rejected') expect(o.reason).toMatchObject({ message: F11, statusCode: 409, code: 'WORKSPACE_LIMIT_REACHED' });
    }
    expect(await holdings(user.userId)).toHaveLength(3);
  });

  it('other errors on the route stay a 400 without a code', async () => {
    const user = await signUp('dup');
    const slug = unique('dup-slug');
    expect((await create(user, slug)).status).toBe(201);
    const duplicate = await create(user, slug);
    expect(duplicate.status).toBe(400);
    expect(duplicate.body).toEqual({ success: false, error: 'Organization slug already exists' });
  });
});

describe('signup and invitations are not limited', () => {
  it('a user at the cap, with the day\'s creations used up, still accepts both kinds of invitation', async () => {
    const owner = await signUp('inviter');
    const inviteeEmail = `${unique('invitee')}@example.test`;

    // To an email without an account (organization_invitations), accepted after signing up.
    const pendingOrg = await insertWorkspace(owner.userId);
    const pending = await organizationService.inviteUser(pendingOrg, { email: inviteeEmail, role: 'member', invitedBy: owner.userId });
    const invitee = await signUp('invitee', inviteeEmail);

    // Use up the day (create and delete), then fill the cap.
    for (let i = 0; i < WORKSPACE_CREATIONS_PER_DAY; i += 1) {
      const made = await create(invitee);
      expect(made.status).toBe(201);
      await softDelete(made.body.data.id);
    }
    await insertWorkspace(invitee.userId);
    await insertWorkspace(invitee.userId);
    expect((await create(invitee)).status).toBe(429);

    // To an existing account (organization_memberships).
    const directOrg = await insertWorkspace(owner.userId);
    const direct = await organizationService.inviteUser(directOrg, { email: inviteeEmail, role: 'admin', invitedBy: owner.userId });

    for (const { invitationToken } of [pending, direct]) {
      expect((await send(invitee, '/accept-invitation', { invitationToken })).status).toBe(200);
    }
    const joined = (await holdings(invitee.userId)).filter((h) => [pendingOrg, directOrg].includes(h.organization_id));
    expect(joined.map((h) => [h.role, h.is_active]).sort()).toEqual([['admin', true], ['member', true]]);
  });

  it('more signups than the daily creation limit all get their workspace', async () => {
    for (let i = 0; i <= WORKSPACE_CREATIONS_PER_DAY; i += 1) {
      const user = await signUp('signup');
      expect(await holdings(user.userId)).toEqual([expect.objectContaining({ organization_id: user.homeOrgId, role: 'owner', is_active: true })]);
    }
  });
});

describe('the creation rate limit: 5 per user per day', () => {
  async function createAndDelete(user: Caller, times: number): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      const made = await create(user);
      expect(made.status).toBe(201);
      await softDelete(made.body.data.id);
    }
  }

  it('the 6th creation in a day is refused; another user is unaffected; it works again after a day', async () => {
    expect(WORKSPACE_CREATIONS_PER_DAY).toBe(5);
    const user = await signUp('daily');
    const other = await signUp('daily-other');
    await createAndDelete(user, 5);
    const sixth = await create(user);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual({ success: false, error: "You've reached today's limit for creating workspaces. Please try again later.", retry_after: 86400 });
    expect(await holdings(user.userId)).toHaveLength(6); // signup + the 5 deleted ones
    expect((await create(other)).status).toBe(201);

    const realNow = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 24 * 60 * 60 * 1000 + 1000);
    expect((await create(user)).status).toBe(201);
  });

  it('refused attempts do not use up the day: at the cap the answer stays the 409, and a freed slot can be used', async () => {
    const user = await signUp('refund');
    await insertWorkspace(user.userId);
    const last = await insertWorkspace(user.userId);
    for (let i = 0; i < 7; i += 1) expect((await create(user)).status).toBe(409);
    await softDelete(last);
    const made = await create(user);
    expect(made.status).toBe(201);
    expect(made.remaining).toBe('4');
  });

  it('a creation whose client disconnected before the answer still counts', async () => {
    const user = await signUp('abort');
    const real = organizationService.createOrganization.bind(organizationService);
    const abort = new AbortController();
    const closed = new Promise<void>((resolve) => {
      server.once('request', (_req, res) => res.once('close', () => resolve()));
    });
    let finished!: Promise<any>;
    const spy = jest.spyOn(organizationService, 'createOrganization').mockImplementationOnce((data) => {
      abort.abort();
      finished = closed.then(() => real(data));
      return finished;
    });
    const slug = unique('abort');
    await expect(send(user, '', { name: slug, slug, displayName: slug }, abort.signal)).rejects.toThrow();
    await closed;
    orgIds.push((await finished).id);
    spy.mockRestore();
    const next = await create(user);
    expect(next.status).toBe(201);
    expect(next.remaining).toBe('3');
  });
});
