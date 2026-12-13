// SPDX-License-Identifier: AGPL-3.0-only
// Projection, allowlist, ordering, bounds and refusal invariants for `kernel.mcp.party_timeline` (#6625, epic #3857; ADR-0051 decisions 2 and 11).
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  MCP_PARTY_TIMELINE_MAX,
  MCP_PARTY_TIMELINE_SUMMARY_MAX,
  PARTY_TIMELINE_MCP_KINDS,
  upsertIdentity,
  type McpPartyTimeline,
} from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY = 'BÍ MẬT-6625';
const HIDDEN_IN_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const RLO = '\u202e';
const BEL = '\u0007';

const RESPONSE_KEYS = ['items', 'partyId', 'tainted', 'truncated'];
const ITEM_KEYS = ['actorOrigin', 'actorType', 'at', 'id', 'kind', 'summary'];

suite('the contact timeline MCP read: projection, allowlist, privacy, bounds and refusals (#6625)', () => {
  const dbName = `ludy_test_mcp_party_timeline_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;
  const parties = { a: '', many: '', empty: '', b: '' };
  let agentA = '';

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

  let counter = 0;
  async function grant(
    org: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[] = ['ludy.read', 'ludy.engage.write'],
    dbScopes: readonly string[] = kind === 'member' || !scopes.includes('ludy.read') ? ['ludy.read'] : scopes,
  ): Promise<UserActor> {
    const id = randomUUID();
    counter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, `client-${counter}-${id}`, dbScopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return { type: 'user', userId, aal: 'aal1', mcp: { grantId: id, clientId: `client-${counter}`, clientName: 'Test client', scopes, kind } };
  }

  const asEngage = async (who: RoleKey, kind: 'company' | 'member' = 'company', org = orgA, scopes: readonly string[] = ['ludy.read', 'ludy.engage.write']) => ({
    actor: await grant(org, users[who], kind, scopes),
    orgId: org,
  });
  const browser = (who: RoleKey, org = orgA) => ({ actor: { type: 'user', userId: users[who], aal: 'aal1' } as UserActor, orgId: org });
  const readTimeline = async (input: unknown, who: RoleKey = 'owner', org = orgA, kind: 'company' | 'member' = 'company', scopes: readonly string[] = ['ludy.read', 'ludy.engage.write']) =>
    runtime.query<McpPartyTimeline>('kernel.mcp.party_timeline', input, await asEngage(who, kind, org, scopes));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function insertParty(org: string, name: string): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', $3)`, [org, id, name]);
    return id;
  }

  async function insertActivity(opts: {
    org: string;
    recordType?: string | undefined;
    recordId: string;
    kind: string;
    summary: string;
    actorId?: string | null | undefined;
    agentId?: string | null | undefined;
    occurredAt: string;
  }): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.activity (org_id, id, record_type, record_id, kind, summary, actor_id, agent_id, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)`,
      [opts.org, id, opts.recordType ?? 'kernel.party', opts.recordId, opts.kind, opts.summary, opts.actorId ?? null, opts.agentId ?? null, opts.occurredAt],
    );
    return id;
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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign'] as const) {
      users[key] = await upsertIdentity(db, {
        issuer: 'mcp-party-timeline',
        subject: key,
        email: `${key}-secret@mcp-party-timeline.test`,
        name: `Secret Name ${key}`,
      });
    }
    const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1' });
    orgA = (await createOrg(runtime, asUser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    agentA = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, created_by, kind, status)
         VALUES ($1, $2, 'finance.chief_accountant', 'Ly', $3, 'org_chart', 'active')`,
        [orgA, agentA, users.owner],
      );
      await c.query('COMMIT');
    });

    parties.a = await insertParty(orgA, 'Khách hàng A');
    parties.many = await insertParty(orgA, 'Khách hàng nhiều sự kiện');
    parties.empty = await insertParty(orgA, 'Khách hàng trống');
    parties.b = await insertParty(orgB, 'Khách hàng B');

    // Seed allowed events with user, agent, and system actors, plus control/invisible chars and long summary.
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'party.created',
      summary: 'Thêm liên hệ',
      actorId: users.owner,
      occurredAt: '2026-12-01T08:00:00Z',
    });
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'deal.created',
      summary: `Tạo cơ hội${ZWSP}${RLO}${BEL}\n\r\t${'A'.repeat(260)}`,
      actorId: null,
      agentId: agentA,
      occurredAt: '2026-12-01T09:00:00Z',
    });
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'crm.deal.meeting_update',
      summary: 'Cập nhật cơ hội sau cuộc họp',
      actorId: null,
      agentId: null,
      occurredAt: '2026-12-01T10:00:00Z',
    });
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'notes.note_linked',
      summary: 'Thêm ghi chú',
      actorId: users.admin,
      occurredAt: '2026-12-01T11:00:00Z',
    });

    // Unlisted, sensitive, and wrong-record-type activity rows that must never appear.
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'notes.private_note_added',
      summary: `${CANARY} private note summary`,
      actorId: users.owner,
      occurredAt: '2026-12-01T11:30:00Z',
    });
    await insertActivity({
      org: orgA,
      recordId: parties.a,
      kind: 'custom.sensitive_event',
      summary: `${CANARY} unlisted kind`,
      actorId: users.owner,
      occurredAt: '2026-12-01T11:45:00Z',
    });
    await insertActivity({
      org: orgA,
      recordType: 'crm.deal',
      recordId: parties.a,
      kind: 'deal.created',
      summary: `${CANARY} wrong record type`,
      actorId: users.owner,
      occurredAt: '2026-12-01T11:50:00Z',
    });

    // Private and org notes in ludy_notes.note whose bodies must never leak into the timeline.
    const privateNoteId = randomUUID();
    const orgNoteId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body)
       VALUES ($1, $2, $3, 'private', $4, $5), ($1, $6, $3, 'org', $7, $8)`,
      [orgA, privateNoteId, users.owner, `${CANARY} private title`, `${CANARY} private body`, orgNoteId, `${CANARY} org title`, `${CANARY} org body`],
    );
    await sqlAdmin(
      `INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, party_id, created_by)
       VALUES ($1, $2, 'kernel.party', $3, $3, $4), ($1, $5, 'kernel.party', $3, $3, $4)`,
      [orgA, privateNoteId, parties.a, users.owner, orgNoteId],
    );

    // Foreign org activity on orgB party.
    await insertActivity({
      org: orgB,
      recordId: parties.b,
      kind: 'party.created',
      summary: `${CANARY} orgB activity`,
      actorId: users.foreign,
      occurredAt: '2026-12-01T12:00:00Z',
    });

    // 55 allowed events + 5 unlisted events for bounds/truncation tests.
    for (let i = 0; i < 55; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 2, 0, i, 0)).toISOString();
      await insertActivity({
        org: orgA,
        recordId: parties.many,
        kind: 'party.updated',
        summary: `Cập nhật ${String(i).padStart(2, '0')}`,
        actorId: users.owner,
        occurredAt: ts,
      });
    }
    for (let i = 0; i < 5; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 2, 2, i, 0)).toISOString();
      await insertActivity({
        org: orgA,
        recordId: parties.many,
        kind: 'unlisted.extra',
        summary: `${CANARY} unlisted ${i}`,
        actorId: users.owner,
        occurredAt: ts,
      });
    }
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns the exact projection keys, scrubs summaries with plainLine, hides actor ids/emails and private notes, and filters by allowlist', async () => {
    const got = await readTimeline({ partyId: parties.a });
    // Step 0 (#8184): allow `referrals` ({ customers, won }, non-negative integers) once Step 1 adds referral counts; Step 1 graduates it into RESPONSE_KEYS.
    expect(Object.keys(got).filter((k) => k !== 'referrals').sort()).toEqual(RESPONSE_KEYS);
    if ('referrals' in got) {
      const ref = (got as unknown as { referrals: { customers: number; won: number } }).referrals;
      expect(Object.keys(ref).sort()).toEqual(['customers', 'won']);
      expect(Number.isInteger(ref.customers) && ref.customers >= 0).toBe(true);
      expect(Number.isInteger(ref.won) && ref.won >= 0).toBe(true);
    }
    expect(got.partyId).toBe(parties.a);
    expect(got.tainted).toBe(true);
    expect(got.truncated).toBe(false);
    expect(got.items.map((i) => i.kind)).toEqual(['party.created', 'deal.created', 'crm.deal.meeting_update', 'notes.note_linked']);
    expect(got.items.map((i) => i.actorType)).toEqual(['user', 'agent', 'system', 'user']);
    for (const item of got.items) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      expect(item.actorOrigin).toBe('ui');
      expect(item.summary).not.toMatch(HIDDEN_IN_LINE);
      expect([...item.summary].length).toBeLessThanOrEqual(MCP_PARTY_TIMELINE_SUMMARY_MAX);
    }
    const dealItem = got.items[1];
    expect(dealItem?.summary.startsWith('Tạo cơ hội ')).toBe(true);
    expect([...(dealItem?.summary ?? '')].length).toBe(MCP_PARTY_TIMELINE_SUMMARY_MAX);

    const json = JSON.stringify(got);
    expect(json).not.toContain(CANARY);
    expect(json).not.toMatch(HIDDEN_IN_LINE);
    for (const secret of [users.owner, users.admin, agentA, 'owner-secret@mcp-party-timeline.test', 'Secret Name owner', 'actor_id', 'agent_id', 'actorName', 'recordType']) {
      expect(json, secret).not.toContain(secret);
    }

    // Admin reads the same projection.
    expect(await readTimeline({ partyId: parties.a }, 'admin')).toEqual(got);
  });

  it('records actorOrigin as mcp when an Engage MCP write creates a party', async () => {
    const created = await runtime.execute<{ partyId: string }>(
      'kernel.mcp.party_create',
      { kind: 'person', name: 'Khách từ MCP' },
      await asEngage('owner'),
    );
    const got = await readTimeline({ partyId: created.partyId });
    expect(got.items).toHaveLength(1);
    expect(got.items[0]).toMatchObject({
      kind: 'party.created',
      summary: 'Thêm liên hệ',
      actorType: 'user',
      actorOrigin: 'mcp',
    });
  });

  it('bounds results to default 20 and max 50, orders oldest-first among newest events, and sets truncated only on allowed rows', async () => {
    const byDefault = await readTimeline({ partyId: parties.many });
    expect(byDefault.items).toHaveLength(20);
    expect(byDefault.truncated).toBe(true);
    expect(byDefault.items[0]?.summary).toBe('Cập nhật 35');
    expect(byDefault.items[19]?.summary).toBe('Cập nhật 54');

    const byMax = await readTimeline({ partyId: parties.many, limit: MCP_PARTY_TIMELINE_MAX });
    expect(byMax.items).toHaveLength(50);
    expect(byMax.truncated).toBe(true);
    expect(byMax.items[0]?.summary).toBe('Cập nhật 05');
    expect(byMax.items[49]?.summary).toBe('Cập nhật 54');

    const exact = await readTimeline({ partyId: parties.a, limit: 4 });
    expect(exact.items).toHaveLength(4);
    expect(exact.truncated).toBe(false);

    const smaller = await readTimeline({ partyId: parties.a, limit: 2 });
    expect(smaller.items).toHaveLength(2);
    expect(smaller.truncated).toBe(true);
    expect(smaller.items.map((i) => i.kind)).toEqual(['crm.deal.meeting_update', 'notes.note_linked']);

    const empty = await readTimeline({ partyId: parties.empty });
    expect(empty).toMatchObject({ partyId: parties.empty, items: [], truncated: false, tainted: true });
    expect(Object.keys(empty).filter((k) => k !== 'referrals').sort()).toEqual(RESPONSE_KEYS);
    if ('referrals' in empty) {
      expect((empty as unknown as { referrals: unknown }).referrals).toEqual({ customers: 0, won: 0 });
    }
    expect(PARTY_TIMELINE_MCP_KINDS).toContain('crm.deal.meeting_update');
  });

  it('refuses invalid input, cross-org parties, read-only grants, member-bound grants, non-owner/admin grants and browser sessions', async () => {
    for (const bad of [{}, { partyId: 'not-a-uuid' }, { partyId: parties.a, limit: 0 }, { partyId: parties.a, limit: 51 }, { partyId: parties.a, limit: 1.5 }, { partyId: parties.a, orgId: orgB }]) {
      expect((await refusal(readTimeline(bad))).status, JSON.stringify(bad)).toBeLessThan(500);
    }

    // Cross-org party and unknown party answer the same 404 PARTY_NOT_FOUND.
    const crossOrg = await refusal(readTimeline({ partyId: parties.b }));
    const missing = await refusal(readTimeline({ partyId: randomUUID() }));
    expect(crossOrg.status).toBe(404);
    expect(crossOrg.code).toBe('PARTY_NOT_FOUND');
    expect(missing.status).toBe(404);
    expect(missing.code).toBe('PARTY_NOT_FOUND');

    // Read-only grant (`ludy.read` without `ludy.engage.write`) -> 403 FORBIDDEN.
    const readOnly = await refusal(readTimeline({ partyId: parties.a }, 'owner', orgA, 'company', ['ludy.read']));
    expect(readOnly.status).toBe(403);
    expect(readOnly.code).toBe('FORBIDDEN');

    // Grant holding only `ludy.engage.write` without `ludy.read` -> 403 mcp_scope.
    const writeWithoutRead = await refusal(readTimeline({ partyId: parties.a }, 'owner', orgA, 'company', ['ludy.engage.write']));
    expect(writeWithoutRead.status).toBe(403);
    expect(writeWithoutRead.details).toMatchObject({ rule: 'mcp_scope' });

    // No scope -> 403 mcp_scope.
    const noScope = await refusal(readTimeline({ partyId: parties.a }, 'owner', orgA, 'company', []));
    expect(noScope.status).toBe(403);
    expect(noScope.details).toMatchObject({ rule: 'mcp_scope' });

    // Member-bound grant -> 403 FORBIDDEN even for owner/admin holding `ludy.engage.write`.
    for (const who of ['owner', 'admin', 'member', 'viewer'] as const) {
      const err = await refusal(readTimeline({ partyId: parties.a }, who, orgA, 'member'));
      expect(err.status, `member-bound ${who}`).toBe(403);
      expect(err.code, `member-bound ${who}`).toBe('FORBIDDEN');
    }

    // Non-MCP browser session -> 403 FORBIDDEN.
    const nonMcp = await refusal(runtime.query('kernel.mcp.party_timeline', { partyId: parties.a }, browser('owner')));
    expect(nonMcp.status).toBe(403);
    expect(nonMcp.code).toBe('FORBIDDEN');

    // Non-owner/admin company grant -> refused (401 or 403).
    for (const who of ['member', 'viewer'] as const) {
      expect([401, 403], `company ${who}`).toContain((await refusal(readTimeline({ partyId: parties.a }, who))).status);
    }
  });
});
