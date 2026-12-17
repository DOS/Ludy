// SPDX-License-Identifier: AGPL-3.0-only
// Own-grant isolation, projection, filters, bounds and refusal invariants for `kernel.mcp.my_proposals` (#6817, epic #3857; ADR-0051 decisions 10 and 13): what became of the proposals THIS connected app made.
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
  upsertIdentity,
} from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY = 'BÍ MẬT-6817';
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const BEL = '\u0007';
const RESPONSE_KEYS = ['proposals', 'tainted'];
const ITEM_KEYS = ['command', 'createdOn', 'decidedOn', 'id', 'note', 'state', 'title'];
// #9314 (Step 0 two-step transition): allows non-PII edit feedback fields (`edited` boolean + closed-vocabulary `styleSignal` tokens) alongside the existing 7-key projection.
const ITEM_KEYS_WITH_FEEDBACK = ['command', 'createdOn', 'decidedOn', 'edited', 'id', 'note', 'state', 'styleSignal', 'title'];
const STYLE_SIGNAL_TOKEN = /^[a-z][a-z0-9_]{1,47}$/;

interface MyProposals {
  proposals: Array<{
    id: string;
    command: string;
    title: string;
    state: string;
    createdOn: string;
    decidedOn: string | null;
    note: string | null;
    edited?: boolean;
    styleSignal?: readonly string[] | null;
  }>;
  tainted: true;
}

suite('the own proposals MCP read: own grant only, projection, filters and refusals (#6817)', () => {
  const dbName = `ludy_test_mcp_my_proposals_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;
  let foreignProposal = '';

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
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  const grantOf = (ctx: { actor: UserActor }) => (ctx.actor.mcp as { grantId: string }).grantId;
  const mine = (ctx: Awaited<ReturnType<typeof asEngage>>, input: unknown = {}) => runtime.query<MyProposals>('kernel.mcp.my_proposals', input, ctx);
  // A proposal as a connected app's grant left it (a standing grant of the same org: the database stamps the card title from the grant's client name), or, with no grant, as a person asked for it.
  async function proposal(org: string, grantId: string | null, o: { status?: string; note?: string | null; ageHours?: number } = {}): Promise<string> {
    const id = randomUUID();
    const status = o.status ?? 'pending';
    await sqlAdmin(
      `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, title, payload, eligible_approvers, authors, status, decided_at, decision_note, requested_by_grant, mcp_client_name, mcp_client_host, tainted, created_at)
       VALUES ($1, $2, 'engage.twin', 'kernel.conversation.reply', 'Trả lời khách', $3::jsonb, ARRAY[$4]::uuid[], '[]', $5, ${status === 'pending' ? 'NULL' : 'now()'}, $6, $7, ${grantId === null ? 'NULL' : "'Test client'"}, ${grantId === null ? 'NULL' : "'client.example.com'"}, ${grantId !== null}, now() - make_interval(hours => $8))`,
      [org, id, JSON.stringify({ secret: CANARY }), users.owner, status, o.note ?? null, grantId, o.ageHours ?? 0],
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
        issuer: 'mcp-my-proposals',
        subject: key,
        email: `${key}-secret@mcp-my-proposals.test`,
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

    // Org B's own standing grant and one proposal of it: a grant stands in one org only.
    const foreignGrant = grantOf(await asEngage('foreign', 'company', orgB));
    foreignProposal = await proposal(orgB, foreignGrant, { status: 'rejected', note: 'tổ chức khác', ageHours: 1 });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('lists only the calling grant\'s own proposals, newest first, in exactly the keys of the projection, and nothing of another grant, a person, another org or the payload', async () => {
    const ctx = await asEngage('owner');
    const other = await asEngage('owner');
    const long = `Chưa cần.${ZWSP}${BEL} ${'x'.repeat(600)}`;
    const pending = await proposal(orgA, grantOf(ctx), { ageHours: 1 });
    const approved = await proposal(orgA, grantOf(ctx), { status: 'executed', note: 'Gửi đi nhé', ageHours: 2 });
    const rejected = await proposal(orgA, grantOf(ctx), { status: 'rejected', note: long, ageHours: 3 });
    const expired = await proposal(orgA, grantOf(ctx), { status: 'expired', ageHours: 4 });
    const failed = await proposal(orgA, grantOf(ctx), { status: 'failed', ageHours: 5 });
    const othersOwn = await proposal(orgA, grantOf(other), { status: 'rejected', note: 'của app khác', ageHours: 1 });
    const people = await proposal(orgA, null, { status: 'rejected', note: 'đề xuất của người', ageHours: 1 });
    const got = await mine(ctx);
    expect(Object.keys(got).sort()).toEqual(RESPONSE_KEYS);
    expect(got.tainted).toBe(true);
    expect(got.proposals.map((p) => [p.id, p.state])).toEqual([[pending, 'pending'], [approved, 'approved'], [rejected, 'rejected'], [expired, 'expired'], [failed, 'failed']]);
    for (const p of got.proposals) {
      const keys = Object.keys(p).sort();
      expect([ITEM_KEYS, ITEM_KEYS_WITH_FEEDBACK]).toContainEqual(keys);
      if ('edited' in p) expect(typeof p.edited).toBe('boolean');
      if ('styleSignal' in p && p.styleSignal !== null && p.styleSignal !== undefined) {
        expect(Array.isArray(p.styleSignal)).toBe(true);
        expect(p.styleSignal.length).toBeLessThanOrEqual(5);
        for (const token of p.styleSignal) expect(token).toMatch(STYLE_SIGNAL_TOKEN);
      }
    }
    const byId = new Map(got.proposals.map((p) => [p.id, p]));
    expect(byId.get(pending)).toMatchObject({ decidedOn: null, note: null, command: 'kernel.conversation.reply' });
    expect(byId.get(pending)?.title).toBe('Ứng dụng AI “Test client” đề xuất: engage.twin');
    expect(byId.get(approved)).toMatchObject({ note: 'Gửi đi nhé' });
    expect(byId.get(approved)?.decidedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const note = byId.get(rejected)?.note as string;
    expect(note.length).toBeLessThanOrEqual(500);
    expect(note.startsWith('Chưa cần.')).toBe(true);
    const json = JSON.stringify(got);
    // The note is cut and plain: no control or invisible character, and the payload, the approvers and who decided never leave.
    expect(json).not.toMatch(HIDDEN);
    for (const id of [othersOwn, people, foreignProposal]) expect(json).not.toContain(id);
    for (const word of [CANARY, 'payload', 'decided_by', 'decidedBy', 'eligible', 'requested_by', 'org_id', 'result']) expect(json, word).not.toContain(word);
    // The other grant of the same org, and the same person's second grant, see their own rows only.
    expect((await mine(other)).proposals.map((p) => p.id)).toEqual([othersOwn]);
    expect((await mine(await asEngage('admin'))).proposals).toEqual([]);
  });

  it('filters by state (approved is what ran) and by limit, and takes no grant, org or other key', async () => {
    const ctx = await asEngage('admin');
    const a1 = await proposal(orgA, grantOf(ctx), { status: 'executed', ageHours: 1 });
    await proposal(orgA, grantOf(ctx), { status: 'rejected', ageHours: 2 });
    const a2 = await proposal(orgA, grantOf(ctx), { status: 'executed', ageHours: 3 });
    expect((await mine(ctx, { state: 'approved' })).proposals.map((p) => p.id)).toEqual([a1, a2]);
    expect((await mine(ctx, { state: 'rejected' })).proposals).toHaveLength(1);
    expect((await mine(ctx, { limit: 2 })).proposals).toHaveLength(2);
    for (const bad of [{ grantId: randomUUID() }, { orgId: orgB }, { state: 'executed' }, { limit: 0 }, { limit: 21 }, { limit: 'x' }]) expect((await refusal(mine(ctx, bad))).status, JSON.stringify(bad)).toBeLessThan(500);
  });

  it('stops at 20 proposals', async () => {
    const ctx = await asEngage('owner');
    for (let i = 0; i < 22; i += 1) await proposal(orgA, grantOf(ctx), { status: 'rejected', ageHours: 10 + i });
    expect((await mine(ctx)).proposals).toHaveLength(20);
  });

  it('is for an owner or an admin on a company grant that holds the Engage write scope: a member, a viewer, a read-only grant, a member-bound grant, a browser session and another org are refused', async () => {
    for (const who of ['member', 'viewer'] as const) expect([401, 403], `company grant of ${who}`).toContain((await refusal(mine(await asEngage(who)))).status);
    const readOnly = await refusal(mine(await asEngage('owner', 'company', orgA, ['ludy.read'])));
    expect([readOnly.code, readOnly.status]).toEqual(['FORBIDDEN', 403]);
    const adsOnly = await refusal(mine(await asEngage('owner', 'company', orgA, ['ludy.read', 'ludy.ads.draft'])));
    expect(adsOnly.status).toBe(403);
    for (const who of ['owner', 'admin'] as const) expect((await refusal(mine(await asEngage(who, 'member')))).code, `member-bound ${who}`).toBe('FORBIDDEN');
    expect((await refusal(runtime.query('kernel.mcp.my_proposals', {}, browser('owner')))).status).toBe(403);
    await refusal(runtime.query('kernel.mcp.my_proposals', {}, { actor: (await asEngage('owner')).actor, orgId: orgB }));
  });
});
