// SPDX-License-Identifier: AGPL-3.0-only
// Who can reach crm.wake.shipments, and what it gives back (#8176, ADR-0051 decision 13):
// - a company grant of an org reads its own org's rows and none of another org's, and the same grant asked in another org is refused (401 MCP_GRANT_INVALID);
// - a member-bound grant and a person's own session (owner or member) are refused (403);
// - the answer carries ids, a closed tracking status word, and Vietnam calendar days with exact keys, and never a tracking code, customer name, phone, address, deal title, or GHN token.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeCrmShipments } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_NAME = 'Nguyen Van Shipment Canary 8176';
const CANARY_PHONE = '0901234567';
const CANARY_ADDRESS = '8176 Canary Street, District 1';
const CANARY_TRACK = 'GHN-CANARY-TRACK-8176';
const CANARY_TOKEN = 'ghn-canary-secret-token-8176';
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('who reaches crm.wake.shipments, and what it gives back (#8176)', () => {
  const dbName = `ludy_test_wake_crm_ship_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(label: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@ship-wake.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${randomUUID().slice(0, 8)}@ship-wake.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    const sealed = vault.seal(CANARY_TOKEN, { orgId, provider: 'shipping_ghn', externalAccountId: '817600' });
    const connId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'shipping_ghn', '817600', $3, 'active', $4)`,
      [orgId, connId, `GHN ${CANARY_NAME}`, owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.credential (org_id, id, owner_type, owner_id, key_id, envelope)
       VALUES ($1, $2, 'channel_connection', $3, $4, $5)`,
      [orgId, randomUUID(), connId, sealed.keyId, sealed.envelope],
    );
    await rows(
      `INSERT INTO ludy_crm.shipping_carrier_config (org_id, carrier, channel_connection_id, shop_id, enabled, updated_by)
       VALUES ($1, 'ghn', $2, '817600', true, $3)`,
      [orgId, connId, owner],
    );

    const partyId = randomUUID();
    const stageId = randomUUID();
    const dealId = randomUUID();
    const entityId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', $3)`, [orgId, partyId, CANARY_NAME]);
    await rows(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
    await rows(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, 'A', $6)`, [orgId, dealId, partyId, `Deal ${CANARY_NAME}`, stageId, owner]);
    await rows(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Entity A', 'branch', $3)`, [orgId, entityId, owner]);

    // Order 1: has a tracked GHN shipment in delivery_failed state.
    const quote1 = randomUUID();
    const order1 = randomUUID();
    const shipment1 = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-2026-0001', now(), 'link', $6, 500000, 0, 500000)`,
      [orgId, quote1, dealId, partyId, owner, entityId],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-0001', '2026-12-10', $7, 500000, 0, 500000, $8, now() - interval '2 hours')`,
      [orgId, order1, quote1, dealId, partyId, entityId, CANARY_NAME, owner],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
       VALUES ($1, $2, $3, 1, 'item', $4, 1, 500000, '0%', 500000, 0)`,
      [orgId, randomUUID(), order1, CANARY_NAME],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_shipment (
         org_id, id, order_id, channel_connection_id, carrier, status, status_at,
         quoted_fee_vnd, actual_fee_vnd, cod_amount_vnd, cod_collected_vnd, weight_grams,
         recipient_name, recipient_phone, recipient_address, to_district_id, to_ward_code,
         tracking_code, created_by
       ) VALUES ($1, $2, $3, $4, 'ghn', 'delivery_failed', now() - interval '1 hour', 30000, 32500, 500000, 0, 500, $5, $6, $7, 1450, '20804', $8, $9)`,
      [orgId, shipment1, order1, connId, CANARY_NAME, CANARY_PHONE, CANARY_ADDRESS, CANARY_TRACK, owner],
    );

    // Order 2: confirmed > 24 hours ago, no shipment yet.
    const quote2 = randomUUID();
    const order2 = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-2026-0002', now(), 'link', $6, 300000, 0, 300000)`,
      [orgId, quote2, dealId, partyId, owner, entityId],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-0002', '2026-12-09', $7, 300000, 0, 300000, $8, now() - interval '36 hours')`,
      [orgId, order2, quote2, dealId, partyId, entityId, CANARY_NAME, owner],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
       VALUES ($1, $2, $3, 1, 'item', $4, 1, 300000, '0%', 300000, 0)`,
      [orgId, randomUUID(), order2, CANARY_NAME],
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

    return { orgId, owner, member, order1, shipment1, order2, grant, actor };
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

  it('isolates orgs, refuses cross-org/member-bound/browser callers, and pins exact keys with zero canary leakage', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');
    const grantA = await a.grant(SCOPES);
    const asA = a.actor(grantA);

    const res = await worker.query<EngageWakeCrmShipments>('crm.wake.shipments', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(res).sort()).toEqual(['ordersUnshipped', 'shipmentUpdates']);
    expect(res.shipmentUpdates).toHaveLength(1);
    expect(res.ordersUnshipped).toHaveLength(1);
    expect(Object.keys(res.shipmentUpdates[0]!).sort()).toEqual(['on', 'orderId', 'shipmentId', 'status']);
    expect(Object.keys(res.ordersUnshipped[0]!).sort()).toEqual(['confirmedOn', 'orderId']);
    expect(res.shipmentUpdates[0]).toMatchObject({ orderId: a.order1, shipmentId: a.shipment1, status: 'delivery_failed' });
    expect(res.ordersUnshipped[0]).toMatchObject({ orderId: a.order2 });

    const serialized = JSON.stringify(res);
    for (const forbidden of [b.order1, b.shipment1, b.order2, CANARY_NAME, CANARY_PHONE, CANARY_ADDRESS, CANARY_TRACK, CANARY_TOKEN, '32500', '500000']) {
      expect(serialized).not.toContain(forbidden);
    }

    // Cross-org refusal.
    await expect(worker.query('crm.wake.shipments', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
    // Member-bound grant refusal.
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('crm.wake.shipments', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    // Browser user sessions (owner and member) refused.
    await expect(rt.query('crm.wake.shipments', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.wake.shipments', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
  });
});
