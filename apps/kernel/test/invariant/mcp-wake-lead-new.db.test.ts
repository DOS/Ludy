// SPDX-License-Identifier: AGPL-3.0-only
// Meta Lead Ads Dy wake (`kernel.wake.leads` / `engage.lead_new`) and `kernel.mcp.conversation_set_intent` invariants (#8175 PR 2; ADR-0051 decisions 10, 11, and 13):
// - `kernel.wake.leads`: a company grant reads its own org's open `kind = 'lead'` threads opened within 24h and none of another org's; cross-org grant, member-bound grant, and browser sessions are refused;
//   the answer carries `{ id, since }` only, never customer name, phone, email, form answers, form/ad names, or Page credentials;
// - `engage.lead_new`: wake feed emits strictly `{ conversation_id, since }` (Vietnam calendar date), accepted by `wakeBody` and `mcp_wake_enqueue` for `ludy.engage.write` grants only;
// - `kernel.mcp.conversation_set_intent` & `ludy_kernel.conversation_intent_guard()`: company grant with `ludy.engage.write` sets/clears closed-enum intent with `intent_set_by = grantor`,
//   while read-only grants, member-bound grants, cross-org threads, invalid intents, and `system` actors are refused.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeLeads } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_NAME = 'Nguyen Thi Lead Canary 8175';
const CANARY_PHONE = '0900000111';
const CANARY_EMAIL = 'lead-canary-8175@example.test';
const CANARY_FORM = 'Form Canary 8175 Bao Gia';
const CANARY_AD = 'Ad Canary 8175 Campaign';
const CANARY_ANSWER = 'Khach can tu van goi VIP canary-secret-8175';
const CANARY_TOKEN = 'fb-page-canary-secret-token-8175';
const ENGAGE_SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('Meta Lead Ads wake (kernel.wake.leads / engage.lead_new) and conversation_set_intent (#8175 PR 2)', () => {
  const dbName = `ludy_test_wake_lead_new_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };
  const asLogin = async (login: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(login) : login;
    u.password = password;
    const c = createDbClient({ connectionString: u.toString() }, dbIds);
    await c.connect();
    return c;
  };

  async function setupOrg(label: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@lead-wake.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${randomUUID().slice(0, 8)}@lead-wake.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    const connId = randomUUID();
    const externalAccountId = `page-${connId.slice(0, 8)}`;
    const sealed = vault.seal(CANARY_TOKEN, { orgId, provider: 'facebook_page', externalAccountId });
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, $4, 'active', $5)`,
      [orgId, connId, externalAccountId, `Page ${CANARY_NAME}`, owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope)
       VALUES ($1, $2, $3, $4)`,
      [orgId, connId, sealed.keyId, sealed.envelope],
    );

    const seedThread = async (opts: { kind: 'lead' | 'direct'; status?: 'new' | 'pending' | 'resolved'; ageHours: number }) => {
      const convId = randomUUID();
      const identId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
         VALUES ($1, $2, 'facebook_page', $3, $4)`,
        [orgId, identId, `${opts.kind}:${convId.slice(0, 8)}`, CANARY_NAME],
      );
      const status = opts.status ?? 'new';
      await rows(
        `INSERT INTO ludy_kernel.conversation
           (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, status, resolved_at, last_seq, last_inbound_at, last_message_at, opened_at, sender_unverified, lead_form_name, lead_ad_name, lead_form_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, now() - ($9 || ' hours')::interval, now() - ($9 || ' hours')::interval, now() - ($9 || ' hours')::interval, $10, $11, $12, $13)`,
        [
          orgId,
          convId,
          connId,
          opts.kind,
          `${opts.kind}:${convId.slice(0, 8)}`,
          identId,
          status,
          status === 'resolved' ? new Date() : null,
          String(opts.ageHours),
          opts.kind === 'lead',
          opts.kind === 'lead' ? CANARY_FORM : null,
          opts.kind === 'lead' ? CANARY_AD : null,
          opts.kind === 'lead' ? '55008175' : null,
        ],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted, author_identity_id)
         VALUES ($1, $2, $3, $4, 1, 'in', now() - ($5 || ' hours')::interval, now() - ($5 || ' hours')::interval, 'contact', $6, true, $7)`,
        [orgId, convId, connId, opts.kind, String(opts.ageHours), `${CANARY_NAME} ${CANARY_PHONE} ${CANARY_EMAIL} ${CANARY_ANSWER}`, identId],
      );
      return convId;
    };

    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      }
      return grantId;
    };

    const mcpActor = (grantId: string, scopes: string[] = ENGAGE_SCOPES, kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, member, seedThread, grant, mcpActor };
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
    const loginUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('isolates kernel.wake.leads per org, refuses member grants and browsers, projects strictly { id, since } with zero PII, and emits valid engage.lead_new wake bodies', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');

    const freshLeadA = await a.seedThread({ kind: 'lead', status: 'new', ageHours: 2 });
    const staleLeadA = await a.seedThread({ kind: 'lead', status: 'new', ageHours: 30 });
    const resolvedLeadA = await a.seedThread({ kind: 'lead', status: 'resolved', ageHours: 1 });
    const directA = await a.seedThread({ kind: 'direct', status: 'new', ageHours: 1 });
    const freshLeadB = await b.seedThread({ kind: 'lead', status: 'new', ageHours: 1 });

    const grantA = await a.grant(ENGAGE_SCOPES, 'company');
    const readOnlyA = await a.grant(['ludy.read'], 'company');
    const memberGrantA = await a.grant(['ludy.read'], 'member');

    // Company grant reads only its own org's open lead threads opened in the last 24h.
    const read = await worker.query<EngageWakeLeads>('kernel.wake.leads', {}, { actor: a.mcpActor(grantA), orgId: a.orgId });
    expect(read.leads.map((l) => l.id)).toEqual([freshLeadA]);
    expect(read.leads).not.toContainEqual(expect.objectContaining({ id: staleLeadA }));
    expect(read.leads).not.toContainEqual(expect.objectContaining({ id: resolvedLeadA }));
    expect(read.leads).not.toContainEqual(expect.objectContaining({ id: directA }));
    expect(Object.keys(read)).toEqual(['leads']);
    expect(Object.keys(read.leads[0]!).sort()).toEqual(['id', 'since']);

    // Zero PII, form/ad names, or credential canary leakage.
    const serialized = JSON.stringify(read);
    for (const secret of [CANARY_NAME, CANARY_PHONE, CANARY_EMAIL, CANARY_FORM, CANARY_AD, CANARY_ANSWER, CANARY_TOKEN, freshLeadB]) {
      expect(serialized).not.toContain(secret);
    }

    // Cross-org, member-bound grant, and browser sessions are all refused.
    await expect(worker.query('kernel.wake.leads', {}, { actor: a.mcpActor(grantA), orgId: b.orgId })).rejects.toBeTruthy();
    await expect(rt.query('kernel.wake.leads', {}, { actor: a.mcpActor(memberGrantA, ['ludy.read'], 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.wake.leads', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.wake.leads', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Wake feed emits `engage.lead_new` with ids + Vietnam day only, accepted by wakeBody and DB catalog CHECK (`mcp_wake_enqueue`).
    const feed = engageWakeFeed(worker);
    expect(feed.types).toContain('engage.lead_new');
    const items = await feed.read(
      { orgId: a.orgId, grantId: grantA, userId: a.owner },
      { kind: 'company', scopes: ENGAGE_SCOPES, appsOff: [], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 },
    );
    const leadEvents = items.filter((i) => i.type === 'engage.lead_new');
    expect(leadEvents).toHaveLength(1);
    expect(leadEvents[0]!.data.conversation_id).toBe(freshLeadA);
    expect(Object.keys(leadEvents[0]!.data).sort()).toEqual(['conversation_id', 'since']);

    const eventId = randomUUID();
    const body = wakeBody({ id: eventId, type: 'engage.lead_new', created_at: new Date().toISOString(), org: a.orgId, grant: grantA, data: leadEvents[0]!.data });
    const wClient = await asLogin('ludy_worker', 'test-worker-pw');
    try {
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]);
      const ok = await wClient.query<{ ok: boolean }>('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL) AS ok', [eventId, grantA, 'engage.lead_new', body]);
      expect(ok.rows[0]?.ok).toBe(true);
      // Read-only grant without `ludy.engage.write` is refused at DB layer (`MCP_WAKE_SCOPE`).
      await wClient.query('SAVEPOINT sp_ro');
      const roEventId = randomUUID();
      const roBody = wakeBody({ id: roEventId, type: 'engage.lead_new', created_at: new Date().toISOString(), org: a.orgId, grant: readOnlyA, data: leadEvents[0]!.data });
      await expect(
        wClient.query('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL)', [roEventId, readOnlyA, 'engage.lead_new', roBody]),
      ).rejects.toThrow(/MCP_WAKE_SCOPE/);
      await wClient.query('ROLLBACK TO SAVEPOINT sp_ro');
      await wClient.query('ROLLBACK');
    } finally {
      await wClient.end();
    }
  });

  it('lets an engage company grant set and clear closed-enum intent in the grantor name, and refuses wrong scope, member grant, cross-org, and system actors', async () => {
    const a = await setupOrg('SetIntentA');
    const b = await setupOrg('SetIntentB');
    const leadA = await a.seedThread({ kind: 'lead', status: 'new', ageHours: 1 });
    const leadB = await b.seedThread({ kind: 'lead', status: 'new', ageHours: 1 });

    const grantA = await a.grant(ENGAGE_SCOPES, 'company');
    const readOnlyA = await a.grant(['ludy.read'], 'company');
    const memberGrantA = await a.grant(['ludy.read'], 'member');

    // Positive: set intent -> stamps intent_set_by = grantor (owner) and intent_set_at.
    const setRes = await rt.execute<{ conversationId: string; intent: string | null }>(
      'kernel.mcp.conversation_set_intent',
      { conversationId: leadA, intent: 'order_or_price' },
      { actor: a.mcpActor(grantA), orgId: a.orgId },
    );
    expect(setRes).toEqual({ conversationId: leadA, intent: 'order_or_price' });
    const afterSet = (await rows<{ intent: string | null; intent_set_by: string | null; intent_set_at: Date | null }>(
      'SELECT intent, intent_set_by, intent_set_at FROM ludy_kernel.conversation WHERE id = $1',
      [leadA],
    ))[0];
    expect(afterSet?.intent).toBe('order_or_price');
    expect(afterSet?.intent_set_by).toBe(a.owner);
    expect(afterSet?.intent_set_at).toBeInstanceOf(Date);

    // Positive: clear intent -> clears intent, intent_set_by, intent_set_at.
    const clearRes = await rt.execute<{ conversationId: string; intent: string | null }>(
      'kernel.mcp.conversation_set_intent',
      { conversationId: leadA, intent: null },
      { actor: a.mcpActor(grantA), orgId: a.orgId },
    );
    expect(clearRes).toEqual({ conversationId: leadA, intent: null });
    const afterClear = (await rows<{ intent: string | null; intent_set_by: string | null; intent_set_at: Date | null }>(
      'SELECT intent, intent_set_by, intent_set_at FROM ludy_kernel.conversation WHERE id = $1',
      [leadA],
    ))[0];
    expect(afterClear).toEqual({ intent: null, intent_set_by: null, intent_set_at: null });

    // Negative: read-only grant refused (`mcp_scope`), member-bound grant refused, cross-org thread refused, invalid intent refused.
    const roErr = await rt
      .execute('kernel.mcp.conversation_set_intent', { conversationId: leadA, intent: 'spam' }, { actor: a.mcpActor(readOnlyA, ['ludy.read']), orgId: a.orgId })
      .catch((e: unknown) => e);
    expect(roErr).toBeInstanceOf(DomainError);
    expect(roErr).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'mcp_scope' } });

    await expect(
      rt.execute('kernel.mcp.conversation_set_intent', { conversationId: leadA, intent: 'spam' }, { actor: a.mcpActor(memberGrantA, ['ludy.read'], 'member'), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      rt.execute('kernel.mcp.conversation_set_intent', { conversationId: leadB, intent: 'spam' }, { actor: a.mcpActor(grantA), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND', status: 404 });

    await expect(
      rt.execute('kernel.mcp.conversation_set_intent', { conversationId: leadB, intent: 'spam' }, { actor: a.mcpActor(grantA), orgId: b.orgId }),
    ).rejects.toBeTruthy();

    await expect(
      rt.execute('kernel.mcp.conversation_set_intent', { conversationId: leadA, intent: 'not_an_intent' }, { actor: a.mcpActor(grantA), orgId: a.orgId }),
    ).rejects.toBeTruthy();

    // Negative: `system` actor is still refused by `ludy_kernel.conversation_intent_guard()` with `INTENT_FORBIDDEN`.
    const wClient = await asLogin('ludy_worker', 'test-worker-pw');
    try {
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]);
      await expect(
        wClient.query(
          `UPDATE ludy_kernel.conversation SET intent = 'question', intent_set_by = $2, intent_set_at = now() WHERE org_id = $3 AND id = $1`,
          [leadA, a.owner, a.orgId],
        ),
      ).rejects.toThrow(/INTENT_FORBIDDEN/);
      await wClient.query('ROLLBACK');
    } finally {
      await wClient.end();
    }
  });
});
