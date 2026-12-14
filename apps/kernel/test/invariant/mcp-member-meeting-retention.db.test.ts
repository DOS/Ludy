// SPDX-License-Identifier: AGPL-3.0-only
// A member-bound MCP grant never reads a meeting past its text retention, in the database itself (#8884, hardening; ADR-0051, #3790 "the database should hold the line itself").
// The member branches of the read policies on meeting, meeting_result and action_item ask ludy_meetings.is_mcp_member_meeting_reader, which says true for the recorder or an attendee of the meeting. The company
// branch (is_org_minutes_meeting) also needs `text_retention_date` to be NULL or after today in Asia/Ho_Chi_Minh; the member branch must too, so that no member-grant query, now or later, reads expired minutes
// through row security, whatever it filters at the query layer. Cases, each with a control row that still reads:
// - the helper itself: true for the recorder and for an attendee of an unexpired meeting (NULL or a later day), false for the same people once the day is today or past;
// - the three tables: a sealed member context reads the rows of the unexpired meetings and none of the expired ones, for the recorder's own and for the ones they attend;
// - a person's own session and a company grant are not touched by this change (the person branch reads as before; the company branch had the condition already).
// The sealed contexts are written by the superuser (ctx_write) in the exact shape the entries write, then read as ludy_tenant; no entry or tool of the feature is needed.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// The retention days the cases use, as SQL on the Vietnam day (the day the nightly purge counts): the control rows are NULL and tomorrow; the expired ones are today and yesterday.
const VN_TODAY = `(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
type Retention = { label: string; sql: string; reads: boolean };
const RETENTIONS: Retention[] = [
  { label: 'none', sql: 'NULL', reads: true },
  { label: 'tomorrow', sql: `${VN_TODAY} + 1`, reads: true },
  { label: 'today', sql: VN_TODAY, reads: false },
  { label: 'yesterday', sql: `${VN_TODAY} - 1`, reads: false },
];

suite('a member-bound MCP grant reads no meeting past its text retention (#8884)', () => {
  const dbName = `ludy_test_mcp_member_retention_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgId = '';
  const users: Record<string, string> = {};
  // Meeting ids by [who the member is to it][retention label], and the title each carries, so a read names which row it was.
  const recorded: Record<string, string> = {};
  const attended: Record<string, string> = {};
  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  type Sealed = Record<string, unknown>;
  const grants: Record<string, string> = {};
  // A member grant as the consent makes it, so the sealed context carries a real grant id as the entry writes it.
  async function makeMemberGrant(who: string) {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'member', $3)`,
      [orgId, id, users[who], `client-${id}`, `oauth-${id}`],
    );
    return id;
  }
  const memberCtx = (who: string): Sealed => ({
    v: 1, org: orgId, actor: 'agent', user: null, role: 'member', agent: grants[who] ?? randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_member', member: users[who],
  });
  const personCtx = (who: string): Sealed => ({ v: 1, org: orgId, actor: 'user', user: users[who], role: 'member', le_scope: ['*'], flags: [] });
  async function asSealed<T>(ctx: Sealed, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
      await c.query('SET LOCAL ROLE ludy_tenant');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }
  // The ids of the meetings, and the meeting ids of the results and items, a context reads.
  async function readMeetings(ctx: Sealed): Promise<string[]> {
    return asSealed(ctx, async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_meetings.meeting')).rows.map((r) => r.id));
  }
  async function readResultMeetings(ctx: Sealed): Promise<string[]> {
    return asSealed(ctx, async (c) => (await c.query<{ meeting_id: string }>('SELECT meeting_id FROM ludy_meetings.meeting_result')).rows.map((r) => r.meeting_id));
  }
  async function readItemMeetings(ctx: Sealed): Promise<string[]> {
    return asSealed(ctx, async (c) => (await c.query<{ meeting_id: string }>('SELECT meeting_id FROM ludy_meetings.action_item')).rows.map((r) => r.meeting_id));
  }
  async function helper(ctx: Sealed, meetingId: string): Promise<boolean> {
    return asSealed(ctx, async (c) => (await c.query<{ ok: boolean }>('SELECT ludy_meetings.is_mcp_member_meeting_reader($1::uuid, $2::uuid) AS ok', [orgId, meetingId])).rows[0]!.ok);
  }

  // A meeting of `recorder` with the retention day asked for, a published result and a published action item; an attendee when one is named.
  async function seedMeeting(recorder: string, retention: Retention, attendee?: string): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, ${retention.sql})`,
      [orgId, meetingId, users[recorder], `[8884:${recorder}:${retention.label}] meeting`],
    );
    if (attendee) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users[attendee]]);
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt thử', '[]'::jsonb, 'manual', 'published')`, [orgId, meetingId]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, stage, status, flags, tainted) VALUES ($1, $2, $3, $4, '', 'published', 'suggested', '[]'::jsonb, false)`,
      [orgId, randomUUID(), meetingId, `[8884:${recorder}:${retention.label}] item`],
    );
    return meetingId;
  }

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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] });
    for (const key of ['owner', 'alice', 'bob']) users[key] = await upsertIdentity(db, { issuer: 'mcp-member-retention', subject: key, email: `${key}@mcp-member-retention.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Org Retention')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgId, users.alice, users.bob]);
    grants.alice = await makeMemberGrant('alice');
    grants.bob = await makeMemberGrant('bob');
    // Alice records one meeting for each retention day; Bob records one for each, with Alice an attendee.
    for (const retention of RETENTIONS) {
      recorded[retention.label] = await seedMeeting('alice', retention);
      attended[retention.label] = await seedMeeting('bob', retention, 'alice');
    }
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const expectedReads = () => RETENTIONS.filter((r) => r.reads).flatMap((r) => [recorded[r.label] as string, attended[r.label] as string]).sort();

  it('says true of the helper for the recorder and for an attendee of an unexpired meeting, and false once the retention day is today or past', async () => {
    const ctx = memberCtx('alice');
    for (const retention of RETENTIONS) {
      expect(await helper(ctx, recorded[retention.label] as string), `recorder, retention ${retention.label}`).toBe(retention.reads);
      expect(await helper(ctx, attended[retention.label] as string), `attendee, retention ${retention.label}`).toBe(retention.reads);
    }
    // A member who is neither the recorder nor an attendee reads none of them, as before, expired or not.
    expect(await helper(memberCtx('bob'), recorded.none as string)).toBe(false);
  });

  it('reads, in meeting, meeting_result and action_item, only the rows of the unexpired meetings: the recorder\'s own and the ones the member attends', async () => {
    const ctx = memberCtx('alice');
    expect((await readMeetings(ctx)).sort()).toEqual(expectedReads());
    expect((await readResultMeetings(ctx)).sort()).toEqual(expectedReads());
    expect((await readItemMeetings(ctx)).sort()).toEqual(expectedReads());
    // The control rows exist, so the cases above do not pass over an empty table.
    expect(expectedReads()).toHaveLength(4);
  });

  it('leaves a person\'s own session as it was: the recorder still reads their own meetings whatever the retention day (the purge, not row security, removes them)', async () => {
    const ctx = personCtx('alice');
    const read = await readMeetings(ctx);
    for (const retention of RETENTIONS) expect(read, `retention ${retention.label}`).toContain(recorded[retention.label]);
  });
});
