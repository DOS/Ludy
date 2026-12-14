// SPDX-License-Identifier: AGPL-3.0-only
// Access and tenancy invariants of `meetings.action_item.open_list` (#8773, promoted from the product test by #8815): a viewer and a system actor are refused, a caller in another org sees nothing of this
// org, and a filter target the caller cannot read (here: a party of another org) answers like an empty result, whatever case its UUID is written in.
// Part of the invariant suite: imports only package code under test and test/invariant/fixtures.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { OpenActionItemsInput, OpenActionItemsResponse } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meetings.action_item.open_list access invariants (#8815)', () => {
  const dbName = `ludy_test_open_act_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const users: Record<string, string> = {};
  const NAMES: Record<string, string> = {
    owner: 'Chủ Công Ty',
    rec: 'Người Ghi',
    nam: 'Nguyễn Văn Nam',
    viewer: 'Người Xem',
    otherOwner: 'Chủ Công Ty Khác',
  };
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const openActions = (who: string, input: OpenActionItemsInput = {}, targetOrg = orgId) =>
    runtime.query<OpenActionItemsResponse>('meetings.action_item.open_list', input, { actor: asUser(who), orgId: targetOrg });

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

  async function seedMeetingWithItem(targetOrg: string, recorder: string, meetingTitle: string, itemTitle: string): Promise<{ meetingId: string; itemId: string }> {
    const meetingId = randomUUID();
    const itemId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now() - interval '3 hours', now() - interval '2 hours', 3600, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [targetOrg, meetingId, users[recorder], meetingTitle],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, '', NULL, '', NULL, 'published', 'suggested', NULL, false, 15)`,
      [targetOrg, itemId, meetingId, itemTitle],
    );
    return { meetingId, itemId };
  }

  const addParty = (targetOrg: string, name: string) =>
    sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [targetOrg, name]).then((r) => r.rows[0]!.id);

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (role: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(role) : role;
      url.password = password;
      return url.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    pools.push(appPool, workerPool);
    const db = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of Object.keys(NAMES)) {
      users[key] = await upsertIdentity(db, { issuer: 'open-act-inv', subject: key, email: `${key}@open-act-inv.test`, name: NAMES[key] as string });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Việc Bất Biến')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOwner'), 'Công ty Khác Bất Biến')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgId, users.rec, users.nam, users.viewer]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a viewer and a system actor, and never shows this org to a caller in another org', async () => {
    await seedMeetingWithItem(orgId, 'rec', 'Họp chung Bất Biến', 'Việc chỉ của công ty này');

    // The assertions of the product test (meetings-open-actions.db.test.ts, #8773) that this file took over.
    await expect(openActions('viewer')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(workerRuntime.query('meetings.action_item.open_list', {}, { actor: { type: 'system', component: 'test.open-actions' }, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await openActions('otherOwner', {}, otherOrgId)).rows).toEqual([]);
    // A member of the other org who names this org is not a member of it: refused with NOT_A_MEMBER (403), so nothing of this org is in an answer.
    await expect(openActions('otherOwner', {}, orgId)).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
  });

  it('answers a party filter like an empty result when the caller cannot read it, in either case of the UUID, and lists the rows of one it can', async () => {
    const mine = await addParty(orgId, 'Khách hàng Bất Biến');
    const theirs = await addParty(otherOrgId, 'Khách hàng của công ty khác');
    const { meetingId, itemId } = await seedMeetingWithItem(orgId, 'rec', 'Họp gắn khách hàng', 'Việc gắn khách hàng');
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4, $5)', [orgId, randomUUID(), meetingId, mine, users.rec]);
    // A link to another org's party id cannot exist through the product (the id is read under RLS), but the filter must not rely on that: the probe is answered the same as an unreadable target.
    for (const partyId of [theirs, theirs.toUpperCase()]) {
      const probe = await openActions('nam', { partyId });
      expect(probe.rows).toEqual([]);
      expect(probe.totalOpen).toBe(0);
      expect(probe.overdueCount).toBe(0);
    }
    // A readable party lists its rows whether its id is written in lower or upper case (the resolver answers in lower case).
    for (const partyId of [mine, mine.toUpperCase()]) {
      const found = await openActions('nam', { partyId });
      expect(found.rows.map((r) => r.id)).toEqual([itemId]);
      expect(found.totalOpen).toBe(1);
    }
  });

  it('refuses an MCP grant on the open action items: the query declares no MCP scope, so even a company grant that holds the read scope is refused with the mcp_scope rule and nothing of the org is in the answer (#8862)', async () => {
    await seedMeetingWithItem(orgId, 'rec', 'Họp chung cho MCP', 'Việc không được lộ cho MCP');
    const grantId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'Client', 'client.example.test', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '7 days', $3::uuid, 'company', NULL)`,
      [orgId, grantId, users.owner, `c-${grantId}`, `o-${grantId}`],
    );
    const mcp: UserActor = { type: 'user', userId: users.owner as string, aal: 'aal1', mcp: { grantId, clientId: `c-${grantId}`, clientName: 'Client', scopes: ['ludy.read'], kind: 'company' } };
    let answer: unknown = null;
    let refusal: { code?: string; status?: number; details?: { rule?: string } } | null = null;
    try {
      answer = await runtime.query('meetings.action_item.open_list', {}, { actor: mcp, orgId });
    } catch (error: unknown) {
      refusal = error as { code?: string; status?: number; details?: { rule?: string } };
    }
    expect(answer).toBeNull();
    expect(refusal).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'mcp_scope' } });
    // The same member as themselves (no MCP grant) does read the list, so the refusal is the grant's and not the member's.
    expect((await openActions('owner')).rows.length).toBeGreaterThanOrEqual(1);
  });
});
