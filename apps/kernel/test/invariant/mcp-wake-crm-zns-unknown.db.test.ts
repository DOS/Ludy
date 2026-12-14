// SPDX-License-Identifier: AGPL-3.0-only
// Projection, isolation, refusal, and scope invariants for `crm.wake.zns_unknown` and `engage.zns_send_unknown` (#8428; ADR-0051 decisions 2 and 13):
// - a company grant reads only its own org's recent `unknown` ZNS sends (`{ sendId, targetKind, targetId, on }`) for both booking reminders and order notices;
// - sends that are sent/failed/queued, or older than 7 days, or in another org are excluded;
// - cross-org grant calls fail with 401 MCP_GRANT_INVALID; member-bound grants and browser user sessions fail with 403;
// - zero phone numbers, customer names, template IDs, error codes, or provider IDs leave `crm.wake.zns_unknown`;
// - `mcp_wake_enqueue` accepts `engage.zns_send_unknown` only for a company grant holding `ludy.engage.write` and refuses read-only and member-bound grants (`MCP_WAKE_SCOPE`).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeCrmZnsUnknown } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_PHONE = '0901234567';
const CANARY_NAME = 'Nguyen Van ZNS Unknown Canary 8428';
const CANARY_ERROR = 'CANARY_ZNS_ERR_8428';
const CANARY_TEMPLATE = 'TPL-CANARY-8428';
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('crm.wake.zns_unknown projection, isolation, and engage.zns_send_unknown scope (#8428)', () => {
  const dbName = `ludy_test_wake_zns_unknown_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@zns-inv.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@zns-inv.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    const partyId = randomUUID();
    const stageId = randomUUID();
    const dealId = randomUUID();
    const entityId = randomUUID();
    const quoteId = randomUUID();
    const orderId = randomUUID();
    const eventTypeId = randomUUID();
    const calendarEventId = randomUUID();
    const bookingId = randomUUID();
    const channelConnectionId = randomUUID();

    await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone) VALUES ($1, $2, 'person', $3, $4)`, [orgId, partyId, `${CANARY_NAME} ${label}`, CANARY_PHONE]);
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, status)
       VALUES ($1, $2, 'zalo_oa', $3, 'Zalo OA ZNS', $4, 'active')`,
      [orgId, channelConnectionId, `zalo-${randomUUID().slice(0, 8)}`, owner],
    );
    await rows(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
    await rows(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, 'Deal ZNS', $4, 'a0', $5)`, [orgId, dealId, partyId, stageId, owner]);
    await rows(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Entity ZNS', 'branch', $3)`, [orgId, entityId, owner]);
    await rows(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-8428-0001', now(), 'link', $6, 100000, 0, 100000)`,
      [orgId, quoteId, dealId, partyId, owner, entityId],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-8428-0001', '2026-12-07', $7, 100000, 0, 100000, $8)`,
      [orgId, orderId, quoteId, dealId, partyId, entityId, `${CANARY_NAME} ${label}`, owner],
    );
    await rows(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
       VALUES ($1, $2, $3, 'Tu van ZNS', 30, $4, $4)`,
      [orgId, eventTypeId, `zns-${randomUUID().slice(0, 8)}`, owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by)
       VALUES ($1, $2, $3, now() + interval '1 day', now() + interval '1 day 30 minutes', 'Asia/Ho_Chi_Minh', 'booking', $3)`,
      [orgId, calendarEventId, owner],
    );
    await rows(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, party_id, status, starts_at, ends_at, visitor_name, email, phone, time_zone)
       VALUES ($1, $2, $3, $4, $5, 'confirmed', now() + interval '1 day', now() + interval '1 day 30 minutes', $6, 'guest@zns-inv.test', $7, 'Asia/Ho_Chi_Minh')`,
      [orgId, bookingId, eventTypeId, calendarEventId, partyId, `${CANARY_NAME} ${label}`, CANARY_PHONE],
    );

    const unknownBookingSendId = randomUUID();
    const unknownOrderSendId = randomUUID();
    const staleUnknownSendId = randomUUID();
    const sentSendId = randomUUID();
    // Pin a single timestamp for both recent unknown rows so midnight Asia/Ho_Chi_Minh never flakes expectedOn.
    const settledAt = new Date();
    const expectedOn = new Date(settledAt.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    const monthKey = expectedOn.slice(0, 7);
    const staleAt = new Date(settledAt.getTime() - 10 * 86_400_000);

    await rows(
      `INSERT INTO ludy_crm.booking_zns_send
         (org_id, id, booking_id, order_id, channel_connection_id, template_id, month_key, lead, notice_type, status, cost_vnd, error_code, provider_msg_id, settled_at, requested_by)
       VALUES
         ($1, $2, $6, NULL, $8, $9, $10, '24h', NULL, 'unknown', 300.00, $11, 'ZNS-EXT-BOOKING', $12, $14),
         ($1, $3, NULL, $7, $8, $9, $10, 'auto', 'order_confirmed', 'unknown', 300.00, $11, 'ZNS-EXT-ORDER', $12, $14),
         ($1, $4, $6, NULL, $8, $9, $10, '1h', NULL, 'unknown', 300.00, $11, 'ZNS-EXT-OLD', $13, $14),
         ($1, $5, $6, NULL, $8, $9, $10, 'one_off', NULL, 'sent', 300.00, NULL, 'ZNS-EXT-SENT', $12, $14)`,
      [orgId, unknownBookingSendId, unknownOrderSendId, staleUnknownSendId, sentSendId, bookingId, orderId, channelConnectionId, CANARY_TEMPLATE, monthKey, CANARY_ERROR, settledAt, staleAt, owner],
    );

    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };
    const actor = (grantId: string, kind?: 'member'): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: SCOPES, ...(kind ? { kind } : {}) },
    });

    return {
      orgId,
      owner,
      member,
      bookingId,
      orderId,
      unknownBookingSendId,
      unknownOrderSendId,
      staleUnknownSendId,
      sentSendId,
      expectedOn,
      grant,
      actor,
    };
  }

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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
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

  it('isolates orgs, pins exact projection keys for booking and order unknown sends with zero canary leakage, and refuses cross-org/member/browser callers', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');
    const grantA = await a.grant(SCOPES);
    const asA = a.actor(grantA);

    const wakeRes = await worker.query<EngageWakeCrmZnsUnknown>('crm.wake.zns_unknown', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(wakeRes)).toEqual(['items']);
    expect(wakeRes.items).toHaveLength(2);
    for (const row of wakeRes.items) {
      expect(Object.keys(row).sort()).toEqual(['on', 'sendId', 'targetId', 'targetKind']);
    }
    expect(wakeRes.items).toEqual(
      expect.arrayContaining([
        { sendId: a.unknownBookingSendId, targetKind: 'booking', targetId: a.bookingId, on: a.expectedOn },
        { sendId: a.unknownOrderSendId, targetKind: 'order', targetId: a.orderId, on: a.expectedOn },
      ]),
    );

    const wakeJson = JSON.stringify(wakeRes);
    for (const forbidden of [
      b.unknownBookingSendId,
      b.unknownOrderSendId,
      a.staleUnknownSendId,
      a.sentSendId,
      CANARY_PHONE,
      CANARY_NAME,
      CANARY_ERROR,
      CANARY_TEMPLATE,
      'ZNS-EXT',
    ]) {
      expect(wakeJson, forbidden).not.toContain(forbidden);
    }

    // Cross-org refusal (401 MCP_GRANT_INVALID).
    await expect(worker.query('crm.wake.zns_unknown', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Member-bound grant refusal (403).
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('crm.wake.zns_unknown', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Browser sessions (owner and member) refused (403).
    await expect(rt.query('crm.wake.zns_unknown', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.wake.zns_unknown', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('enforces ludy.engage.write scope in mcp_wake_enqueue for engage.zns_send_unknown', async () => {
    const a = await setupOrg('WAKE');
    const engageGrant = await a.grant(SCOPES);
    const readOnlyGrant = await a.grant(['ludy.read']);
    const memberGrant = await a.grant(['ludy.read'], 'member');

    const tryEnqueue = async (grantId: string): Promise<string> => {
      const id = randomUUID();
      const body = wakeBody({
        id,
        type: 'engage.zns_send_unknown',
        created_at: new Date().toISOString(),
        org: a.orgId,
        grant: grantId,
        data: { send_id: a.unknownBookingSendId, target_kind: 'booking', target_id: a.bookingId, on: a.expectedOn },
      });
      const c = await asLogin('ludy_worker', 'test-worker-pw');
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]);
        const res = await c.query<{ ok: boolean }>('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL) AS ok', [id, grantId, 'engage.zns_send_unknown', body]);
        return res.rows[0]?.ok ? 'stored' : 'not stored';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };

    expect(await tryEnqueue(engageGrant)).toBe('stored');
    expect(await tryEnqueue(readOnlyGrant)).toMatch(/MCP_WAKE_SCOPE/);
    expect(await tryEnqueue(memberGrant)).toMatch(/MCP_WAKE_SCOPE/);
  });
});
