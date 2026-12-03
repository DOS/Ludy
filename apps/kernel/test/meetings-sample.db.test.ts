// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for the first-use sample meeting dismissal table and exclusion guarantees (#6178).
// Verifies per-member isolation, RLS/privilege enforcement (SELECT + INSERT only, viewer refusal, system insert refusal),
// idempotency, org_purge cleanup, and absence from search, org export, MCP, AI runs, notifications, and morning brief.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MeetingSampleDismissResult, MeetingSampleStatus } from '@ludy/kernel-contract';
import { Runtime, defineCommand, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 24 * 60 * 60 * 1000;
const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

const systemInsertProbe = defineCommand({
  name: 'test.sample_dismissal_system_insert_probe',
  input: z.strictObject({ userId: z.uuid() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    await ctx.trx
      .insertInto('ludy_meetings.sample_dismissal')
      .values({ org_id: ctx.orgId, user_id: input.userId })
      .execute();
    return { inserted: true };
  },
});

const systemReadProbe = defineCommand({
  name: 'test.sample_dismissal_system_read_probe',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx) => {
    const dismissals = await ctx.trx.selectFrom('ludy_meetings.sample_dismissal').select('id').where('org_id', '=', ctx.orgId).execute();
    const meetingsExport = await sql<{ id: string }>`SELECT id FROM ludy_kernel.meeting_export_rows()`.execute(ctx.trx);
    return { dismissals: dismissals.length, exportedMeetings: meetingsExport.rows.length };
  },
});

suite('Sample meeting on first use (#6178)', () => {
  const dbName = `ludy_test_sample_meeting_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let worker: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};

  const asUser = (who: string, org = orgId) => ({
    actor: { type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const },
    orgId: org,
  });
  const system = (org = orgId) => ({ actor: { type: 'system' as const, component: 'sample-test' }, orgId: org });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);

    const db = createDb(appPool);
    const defs = {
      commands: [...kernelCommands, ...meetingsCommands, systemInsertProbe, systemReadProbe],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(defs)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });

    for (const [k, name] of [
      ['owner', 'Chủ Doanh Nghiệp'],
      ['memberA', 'Thành Viên A'],
      ['memberB', 'Thành Viên B'],
      ['viewer', 'Người Xem'],
    ] as const) {
      users[k] = await upsertIdentity(db, { issuer: 'sample-test', subject: k, email: `${k}@sample.test`, name });
    }
    orgId = (await createOrg(runtime, asUser('owner').actor, 'Công ty Họp Mẫu')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, users.memberA, users.memberB, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('tracks dismissal per member, is idempotent, and never affects other members', async () => {
    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('owner'))).toEqual({ dismissed: false });
    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('memberA'))).toEqual({ dismissed: false });
    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('memberB'))).toEqual({ dismissed: false });

    expect(await runtime.execute<MeetingSampleDismissResult>('meetings.sample.dismiss', {}, asUser('memberA'))).toEqual({ dismissed: true });
    // Repeat dismiss is idempotent.
    expect(await runtime.execute<MeetingSampleDismissResult>('meetings.sample.dismiss', {}, asUser('memberA'))).toEqual({ dismissed: true });

    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('memberA'))).toEqual({ dismissed: true });
    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('memberB'))).toEqual({ dismissed: false });
    expect(await runtime.query<MeetingSampleStatus>('meetings.sample.status', {}, asUser('owner'))).toEqual({ dismissed: false });
  });

  it('enforces append-only privileges, viewer refusal, and system refusal', async () => {
    await expect(runtime.execute('meetings.sample.dismiss', {}, asUser('viewer'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(worker.execute('test.sample_dismissal_system_insert_probe', { userId: users.memberB }, system())).rejects.toThrow(/row-level security policy|42501/i);

    const appClient = new pg.Client({
      connectionString: (() => {
        const u = new URL(adminUrl);
        u.username = 'ludy_app';
        u.password = 'test-app-pw';
        return u.toString();
      })(),
    });
    await appClient.connect();
    try {
      await expect(appClient.query('UPDATE ludy_meetings.sample_dismissal SET org_id = org_id')).rejects.toThrow(/permission denied/i);
      await expect(appClient.query('DELETE FROM ludy_meetings.sample_dismissal')).rejects.toThrow(/permission denied/i);
    } finally {
      await appClient.end();
    }
  });

  it('keeps the sample absent from search, exports, MCP, AI runs, notifications, and morning brief, and is removed on org_purge', async () => {
    // Search & list return nothing from the built-in sample script ("giao ban", "bao bi", "chiet khau", etc.).
    const listRes = await runtime.query<unknown[]>('meetings.meeting.list', { limit: 50 }, asUser('owner'));
    expect(listRes).toEqual([]);
    const searchRes = await runtime.query<{ hits: unknown[] }>('meetings.search', { q: 'bao bi', limit: 20 }, asUser('owner'));
    expect(searchRes.hits).toEqual([]);

    // System context / export views return zero sample meetings and cannot read sample_dismissal.
    expect(await worker.execute('test.sample_dismissal_system_read_probe', {}, system())).toEqual({
      dismissals: 0,
      exportedMeetings: 0,
    });

    // Company MCP client sees zero meetings, decisions, open actions, and search hits.
    const grantId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, users.owner, `oauth-${grantId}`, `client-${grantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: users.owner as string,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test client', scopes: ['ludy.read'], kind: 'company' },
    };
    expect(await runtime.query('meetings.mcp.list', { limit: 20 }, { actor: mcpActor, orgId })).toEqual({
      meetings: [],
      total: 0,
      truncated: false,
    });
    expect(await runtime.query('meetings.mcp.search', { q: 'bao bi', limit: 20 }, { actor: mcpActor, orgId })).toEqual({
      items: [],
      truncated: false,
    });
    expect(await runtime.query('meetings.mcp.decisions', { days: 30, limit: 20 }, { actor: mcpActor, orgId })).toEqual({
      items: [],
      truncated: false,
    });
    expect(await runtime.query('meetings.mcp.open_actions', { limit: 20 }, { actor: mcpActor, orgId })).toEqual({
      items: [],
      total: 0,
      truncated: false,
    });

    // Zero side-effect rows created for the sample meeting.
    expect((await sqlAdmin('SELECT 1 FROM ludy_kernel.ai_run WHERE org_id = $1', [orgId])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_kernel.notification WHERE org_id = $1', [orgId])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.morning_brief_lines WHERE org_id = $1', [orgId])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.sample_dismissal WHERE org_id = $1', [orgId])).rowCount).toBe(1);

    // Offboard org with an aged export and verify org_purge removes sample_dismissal cleanly.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', users.owner, 35, {}],
        ['kernel.org.export.record', 'system', null, 30, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [orgId, new Date(Date.now() - daysAgo * DAY_MS), actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }
    });
    const purge = await worker.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Sample meeting org_purge verification' },
      system(),
    );
    expect(purge.counts.deleted['ludy_meetings.sample_dismissal']).toBe(1);
    expect((await sqlAdmin('SELECT 1 FROM ludy_meetings.sample_dismissal WHERE org_id = $1', [orgId])).rowCount).toBe(0);
  });
});
