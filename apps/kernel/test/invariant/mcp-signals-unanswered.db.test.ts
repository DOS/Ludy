// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for `kernel.mcp.signals_unanswered` and `ludy_signals` rule 4 over a company MCP grant (#7235, owner decision 2026-12-14 Option B):
// - Runs only for a whole-org company grant of an owner or admin holding `ludy.read`; refuses member-bound grants (even of an owner), browser sessions, and grants without `ludy.read`.
// - Keeps `kernel.conversation.signals_unanswered` completely closed to MCP grants (`mcp_scope`), preserving the `kernel.conversation.` prefix ban.
// - Enforces `SIGNAL_PARTIAL_VIEW` (403) when `ctx_le_scope()` does not include `'*'`, so a narrower scope never reads as "all clear".
// - Zero-PII strict projection: returns only `{ partyId, conversationId, since }` with no message body, party name, channel name, or deal title.
// - Enforces strict cross-org isolation under RLS.
// Part of the invariant suite; imports package code under test and ./fixtures/ only.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  MCP_CONVERSATION_UNANSWERED_SIGNALS_READ,
  createOrg,
  kernelCommands,
  kernelQueries,
  mcpConversationUnansweredSignals,
  upsertIdentity,
} from '@ludy/kernel';
import {
  CONVERSATION_UNANSWERED_SIGNALS_READ,
  SIGNAL_PARTIAL_VIEW_CODE,
  type Deal,
  type PipelineStage,
  type TodayItem,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type QueryContext, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_PARTY = 'CongTyBiMatCanary7235';
const CANARY_BODY_IN = 'KhachHoiGiaMatCanary7235';
const CANARY_BODY_OUT = 'TraLoiNoiBoCanary7235';
const CANARY_DEAL = 'HopDongBiMatCanary7235';
const CANARY_CHANNEL = 'KenhBiMatCanary7235';

suite('kernel.mcp.signals_unanswered & ludy_signals rule 4 (#7235)', () => {
  const dbName = `ludy_test_mcp_signals_unanswered_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgA = '';
  let orgB = '';
  let branchA = '';
  let channelA = '';
  let channelB = '';
  let waitingPartyA = '';
  let waitingThreadA = '';
  let recentPartyA = '';
  let answeredPartyA = '';
  let resolvedPartyA = '';
  let noDealPartyA = '';
  let waitingPartyB = '';
  const users = { ownerA: '', adminA: '', memberA: '', branchMemberA: '', ownerB: '' };

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcpActor = (userId: string, grantId: string, kind: 'company' | 'member', scopes: readonly string[] = ['ludy.read']): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test client', scopes, kind },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function insertGrant(orgId: string, userId: string, kind: 'company' | 'member'): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, $6, ${kind === 'member' ? '$3' : 'NULL'})`,
        [orgId, id, userId, `client-${id}`, `oauth-${id}`, kind],
      ),
    );
    return id;
  }

  async function seedThread(
    orgId: string,
    channelId: string,
    partyId: string,
    messages: Array<['in' | 'out', number]>,
    status?: 'new' | 'pending' | 'resolved',
  ): Promise<string> {
    const id = randomUUID();
    const last = messages.at(-1)?.[0];
    const finalStatus = status ?? (last === 'in' ? 'new' : 'pending');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, status, last_seq, resolved_at, last_inbound_at, last_message_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, $6, $7, ${finalStatus === 'resolved' ? 'now()' : 'NULL'}, now(), now())`,
        [orgId, id, channelId, `ext-${id}`, partyId, finalStatus, messages.length],
      );
      for (const [i, [dir, hours]] of messages.entries()) {
        const at = `now() - make_interval(secs => ${Math.round(hours * 3600)})`;
        await c.query(
          `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, body, send_state)
           VALUES ($1, $2, $3, 'direct', $4, $5, ${at}, ${at}, $6, NULL, $7, $8)`,
          [orgId, id, channelId, i + 1, dir, dir === 'in' ? 'contact' : 'system', dir === 'in' ? CANARY_BODY_IN : CANARY_BODY_OUT, dir === 'in' ? null : 'sent'],
        );
      }
      await c.query('COMMIT');
    });
    return id;
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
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
    pool = createDbPool({ connectionString: url.toString(), max: 6 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = (await upsertIdentity(db, { issuer: 'mcp-sig-unans', subject: key, email: `${key}@mcp-sig-unans.test`, name: null })) as string;
    }
    orgA = (await createOrg(rt, browser(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(rt, browser(users.ownerB), 'Org B')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgA, users.adminA, users.memberA, users.branchMemberA],
      );
      await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
      branchA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh A', 'branch', $2) RETURNING id`,
          [orgA, users.ownerA],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, users.branchMemberA, branchA, users.ownerA],
      );
      channelA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by)
           VALUES ($1, 'sandbox', 'acct-a', $2, $3) RETURNING id`,
          [orgA, CANARY_CHANNEL, users.ownerA],
        )
      ).rows[0]?.id as string;
      channelB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by)
           VALUES ($1, 'sandbox', 'acct-b', 'Kenh B', $2) RETURNING id`,
          [orgB, users.ownerB],
        )
      ).rows[0]?.id as string;
    });

    const mkParty = (orgId: string, name: string) =>
      admin(async (c) => (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id`, [orgId, name])).rows[0]?.id as string);

    waitingPartyA = await mkParty(orgA, CANARY_PARTY);
    recentPartyA = await mkParty(orgA, 'Recent A');
    answeredPartyA = await mkParty(orgA, 'Answered A');
    resolvedPartyA = await mkParty(orgA, 'Resolved A');
    noDealPartyA = await mkParty(orgA, 'NoDeal A');
    waitingPartyB = await mkParty(orgB, 'Waiting B');

    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: browser(users.ownerA), orgId: orgA });
    for (const p of [waitingPartyA, recentPartyA, answeredPartyA, resolvedPartyA]) {
      await rt.execute<Deal>('crm.deal.create', { partyId: p, title: CANARY_DEAL, amount: '5000000', expectedClose: null }, { actor: browser(users.ownerA), orgId: orgA });
    }
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: browser(users.ownerB), orgId: orgB });
    await rt.execute<Deal>('crm.deal.create', { partyId: waitingPartyB, title: 'Deal B', amount: '5000000', expectedClose: null }, { actor: browser(users.ownerB), orgId: orgB });

    waitingThreadA = await seedThread(orgA, channelA, waitingPartyA, [['in', 26]]);
    await seedThread(orgA, channelA, recentPartyA, [['in', 20]]);
    await seedThread(orgA, channelA, answeredPartyA, [['in', 30], ['out', 25]]);
    await seedThread(orgA, channelA, resolvedPartyA, [['in', 30]], 'resolved');
    await seedThread(orgA, channelA, noDealPartyA, [['in', 30]]);
    await seedThread(orgB, channelB, waitingPartyB, [['in', 30]]);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('answers owner and admin company grants with zero-PII projection and fires rule 4 in ludy_signals without near misses', async () => {
    for (const userId of [users.ownerA, users.adminA]) {
      const grantId = await insertGrant(orgA, userId, 'company');
      const actor = mcpActor(userId, grantId, 'company');
      const rows = await rt.query<Array<{ partyId: string; conversationId: string; since: string }>>(
        MCP_CONVERSATION_UNANSWERED_SIGNALS_READ,
        { partyIds: [waitingPartyA, recentPartyA, answeredPartyA, resolvedPartyA] },
        { actor, orgId: orgA },
      );
      expect(rows.map((r) => r.partyId).sort()).toEqual([waitingPartyA, recentPartyA].sort());
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(['conversationId', 'partyId', 'since']);
      }
      const rawRows = JSON.stringify(rows);
      for (const canary of [CANARY_PARTY, CANARY_BODY_IN, CANARY_BODY_OUT, CANARY_DEAL, CANARY_CHANNEL]) {
        expect(rawRows).not.toContain(canary);
      }

      const signals = await rt.query<{ items: TodayItem[]; checked: string[]; unchecked: Array<{ rule: string; reason: string }> }>(
        'kernel.mcp.signals',
        {},
        { actor, orgId: orgA },
      );
      expect(signals.checked).toContain('conversation_unanswered');
      const rule4Items = signals.items.filter((i) => i.id.startsWith('signal:conversation-unanswered:'));
      expect(rule4Items).toHaveLength(1);
      expect(rule4Items[0]).toMatchObject({
        kind: 'flag',
        app: 'conversations',
        id: `signal:conversation-unanswered:${waitingPartyA}`,
        severity: 'warn',
        title: { key: 'signals.conversationUnanswered', params: { hours: 26 } },
        href: `/social/inbox?c=${waitingThreadA}`,
      });
      const rawSignals = JSON.stringify(signals);
      for (const canary of [CANARY_PARTY, CANARY_BODY_IN, CANARY_BODY_OUT, CANARY_DEAL, CANARY_CHANNEL]) {
        expect(rawSignals).not.toContain(canary);
      }
    }
  });

  it('refuses member-bound grants, browser sessions, grants without ludy.read, and keeps kernel.conversation.signals_unanswered closed to MCP grants', async () => {
    const companyGrant = await insertGrant(orgA, users.ownerA, 'company');
    const ownerMemberGrant = await insertGrant(orgA, users.ownerA, 'member');
    const memberGrant = await insertGrant(orgA, users.memberA, 'member');

    const ownerMemberActor = mcpActor(users.ownerA, ownerMemberGrant, 'member');
    const plainMemberActor = mcpActor(users.memberA, memberGrant, 'member');
    const noScopeCompany = mcpActor(users.ownerA, companyGrant, 'company', []);
    const companyActor = mcpActor(users.ownerA, companyGrant, 'company');

    expect((await refusal(rt.query(MCP_CONVERSATION_UNANSWERED_SIGNALS_READ, { partyIds: [waitingPartyA] }, { actor: ownerMemberActor, orgId: orgA }))).status).toBe(403);
    expect((await refusal(rt.query(MCP_CONVERSATION_UNANSWERED_SIGNALS_READ, { partyIds: [waitingPartyA] }, { actor: plainMemberActor, orgId: orgA }))).status).toBe(403);
    expect((await refusal(rt.query(MCP_CONVERSATION_UNANSWERED_SIGNALS_READ, { partyIds: [waitingPartyA] }, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);

    const noScopeErr = await refusal(rt.query(MCP_CONVERSATION_UNANSWERED_SIGNALS_READ, { partyIds: [waitingPartyA] }, { actor: noScopeCompany, orgId: orgA }));
    expect(noScopeErr.code).toBe('FORBIDDEN');
    expect(noScopeErr.details).toMatchObject({ rule: 'mcp_scope' });

    // Prefix ban intact: kernel.conversation.signals_unanswered never accepts any MCP grant.
    const prefixBanErr = await refusal(rt.query(CONVERSATION_UNANSWERED_SIGNALS_READ, { partyIds: [waitingPartyA] }, { actor: companyActor, orgId: orgA }));
    expect(prefixBanErr.code).toBe('FORBIDDEN');
    expect(prefixBanErr.details).toMatchObject({ rule: 'mcp_scope' });

    // Member-bound grant sees conversation_unanswered as not_available in ludy_signals.
    const memberSignals = await rt.query<{ checked: string[]; unchecked: Array<{ rule: string; reason: string }> }>(
      'kernel.mcp.signals',
      {},
      { actor: ownerMemberActor, orgId: orgA },
    );
    expect(memberSignals.checked).not.toContain('conversation_unanswered');
    expect(memberSignals.unchecked).toContainEqual({ rule: 'conversation_unanswered', reason: 'not_available' });
  });

  it('enforces cross-org isolation under RLS', async () => {
    const grantA = await insertGrant(orgA, users.ownerA, 'company');
    const actorA = mcpActor(users.ownerA, grantA, 'company');
    const crossOrg = await rt.query<unknown[]>(
      MCP_CONVERSATION_UNANSWERED_SIGNALS_READ,
      { partyIds: [waitingPartyB] },
      { actor: actorA, orgId: orgA },
    );
    expect(crossOrg).toEqual([]);
  });

  it('refuses with SIGNAL_PARTIAL_VIEW (403) when ctx_le_scope() does not include whole-org wildcard', async () => {
    const companyGrant = await insertGrant(orgA, users.ownerA, 'company');
    const branchMemberGrant = await insertGrant(orgA, users.branchMemberA, 'member');
    const actor = mcpActor(users.ownerA, companyGrant, 'company');
    await db.transaction().setAccessMode('read only').execute(async (trx) => {
      // Seal a real branch-limited context via ludy_app's own entry so PostgreSQL's ludy_kernel.ctx_le_scope() returns [branchA] instead of ['*'].
      await sql`SELECT ludy_kernel.enter_mcp_member_context(${orgA}::uuid, ${branchMemberGrant}::uuid)`.execute(trx);
      const fakeCtx = { actor, orgId: orgA, trx } as unknown as QueryContext;
      const err = await refusal(mcpConversationUnansweredSignals.handler(fakeCtx, { partyIds: [waitingPartyA] }));
      expect(err.code).toBe(SIGNAL_PARTIAL_VIEW_CODE);
      expect(err.status).toBe(403);
    });
  });
});
