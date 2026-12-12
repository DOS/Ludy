// SPDX-License-Identifier: AGPL-3.0-only
// Projection, isolation, and refusal invariants for `crm.wake.review_asks` and `kernel.mcp.review_links` (#8180; ADR-0051 decisions 10 and 13):
// - a company grant of an org reads only its own org's due review asks and active Google Business Profile review links, and never another org's;
// - the same grant asked in another org is refused (401 MCP_GRANT_INVALID);
// - member-bound grants and browser user sessions (owner and member) are refused (403);
// - `crm.wake.review_asks` answers only ids, closed source enum (`order` | `booking`), and Vietnam calendar day (zero names, review links, messages, ratings, sentiment, or tokens);
// - `kernel.mcp.review_links` answers only `locations: [{ connectionId, displayName, reviewUrl }]` and `tainted: true` (zero external_account_id, tokens, credentials, inactive locations, or customer PII);
// - `ludy_kernel.channel_connection.place_id` CHECK constraint refuses non-GBP providers and malformed Place IDs.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeCrmReviewAsks, McpReviewLinks } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_NAME = 'Nguyen Van Review Canary 8180';
const CANARY_MSG = 'CANARY-8180-UNHAPPY-1-STAR-MESSAGE';
const CANARY_TOKEN = 'gbp-canary-secret-token-8180';
const PLACE_ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frA1';
const PLACE_ID_B = 'ChIJN1t_tDeuEmsRUsoyG83frB2';
const PLACE_ID_INACTIVE = 'ChIJN1t_tDeuEmsRUsoyG83frX9';
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('who reaches crm.wake.review_asks and kernel.mcp.review_links, and what they give back (#8180)', () => {
  const dbName = `ludy_test_wake_review_ask_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(label: string, placeId: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@rev-wake.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${randomUUID().slice(0, 8)}@rev-wake.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    // Active GBP location with place_id + sealed credential, plus an expired GBP location that must never appear.
    const gbpConn = randomUUID();
    const gbpExpired = randomUUID();
    const sealed = vault.seal(CANARY_TOKEN, { orgId, provider: 'google_business', externalAccountId: `accounts/100/locations/200${label}` });
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, place_id)
       VALUES
         ($1, $2, 'google_business', $4, $5, 'active', $7, $8),
         ($1, $3, 'google_business', $6, 'Revoked Shop', 'expired', $7, $9)`,
      [orgId, gbpConn, gbpExpired, `accounts/100/locations/200${label}`, `Shop ${label}\u200b\nLine`, `accounts/100/locations/299${label}`, owner, placeId, PLACE_ID_INACTIVE],
    );
    await rows(`INSERT INTO ludy_kernel.credential (org_id, connection_id, key_id, envelope) VALUES ($1, $2, $3, $4)`, [orgId, gbpConn, sealed.keyId, sealed.envelope]);

    const emailConn = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'email', 'inbox', 'Email', 'active', $3)`,
      [orgId, emailConn, owner],
    );

    const partyId = randomUUID();
    const stageId = randomUUID();
    const dealId = randomUUID();
    const entityId = randomUUID();
    const quoteId = randomUUID();
    const orderId = randomUUID();
    const identId = randomUUID();
    const convId = randomUUID();
    await rows(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, email) VALUES ($1, $2, 'person', $3, $4)`, [orgId, partyId, CANARY_NAME, `party-${label}@rev-wake.test`]);
    await rows(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgId, stageId]);
    await rows(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, $4, $5, 'A', $6)`, [orgId, dealId, partyId, `Deal ${CANARY_NAME}`, stageId, owner]);
    await rows(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Entity A', 'branch', $3)`, [orgId, entityId, owner]);
    await rows(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'accepted', 'BG-8180-0001', now() - interval '6 days', 'link', $6, 500000, 0, 500000)`,
      [orgId, quoteId, dealId, partyId, owner, entityId],
    );
    const deliveredOn = new Date(Date.now() - 4 * 86_400_000 + 7 * 3_600_000).toISOString().slice(0, 10);
    await rows(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, order_date, buyer_name, subtotal, vat_amount, total, created_by, confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-8180-0001', $7::date, $8, 500000, 0, 500000, $9, now() - interval '5 days')`,
      [orgId, orderId, quoteId, dealId, partyId, entityId, deliveredOn, CANARY_NAME, owner],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_line (org_id, id, order_id, line_no, kind, description, quantity, unit_price, vat_rate, amount, vat_amount)
       VALUES ($1, $2, $3, 1, 'item', $4, 1, 500000, '0%', 500000, 0)`,
      [orgId, randomUUID(), orderId, CANARY_NAME],
    );
    await rows(
      `INSERT INTO ludy_crm.sales_order_delivery (org_id, id, order_id, line_no, kind, delivered_on, created_by)
       VALUES ($1, $2, $3, 1, 'delivery', $4::date, $5)`,
      [orgId, randomUUID(), orderId, deliveredOn, owner],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', $3, $4, $5)`,
      [orgId, identId, `party-${label}@rev-wake.test`, CANARY_NAME, partyId],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status, resolved_at, last_seq, last_inbound_at, last_message_at, opened_at, subject)
       VALUES ($1, $2, $3, 'email', $4, $5, $6, 'resolved', now() - interval '2 days', 1, now() - interval '2 days', now() - interval '2 days', now() - interval '5 days', $7)`,
      [orgId, convId, emailConn, `email-thread-${convId}`, identId, partyId, CANARY_MSG],
    );
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted)
       VALUES ($1, $2, $3, 'email', 1, 'in', now() - interval '2 days', now() - interval '2 days', 'contact', $4, true)`,
      [orgId, convId, emailConn, CANARY_MSG],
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

    return { orgId, owner, member, gbpConn, gbpExpired, partyId, orderId, convId, deliveredOn, grant, actor };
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

  it('isolates orgs, pins exact projection keys with zero canary leakage, and refuses cross-org, member-bound, and browser callers', async () => {
    const a = await setupOrg('A', PLACE_ID_A);
    const b = await setupOrg('B', PLACE_ID_B);
    const grantA = await a.grant(SCOPES);
    const asA = a.actor(grantA);

    const wakeRes = await worker.query<EngageWakeCrmReviewAsks>('crm.wake.review_asks', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(wakeRes)).toEqual(['items']);
    expect(wakeRes.items).toHaveLength(1);
    expect(Object.keys(wakeRes.items[0]!).sort()).toEqual(['conversationId', 'on', 'partyId', 'source', 'sourceId']);
    expect(wakeRes.items[0]).toEqual({
      partyId: a.partyId,
      conversationId: a.convId,
      source: 'order',
      sourceId: a.orderId,
      on: a.deliveredOn,
    });

    const wakeJson = JSON.stringify(wakeRes);
    for (const forbidden of [b.partyId, b.orderId, b.convId, CANARY_NAME, CANARY_MSG, CANARY_TOKEN, PLACE_ID_A, PLACE_ID_B, 'writereview', 'accounts/100']) {
      expect(wakeJson, forbidden).not.toContain(forbidden);
    }

    const linksRes = await rt.query<McpReviewLinks>('kernel.mcp.review_links', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(linksRes).sort()).toEqual(['locations', 'tainted']);
    expect(linksRes.tainted).toBe(true);
    expect(linksRes.locations).toHaveLength(1);
    expect(Object.keys(linksRes.locations[0]!).sort()).toEqual(['connectionId', 'displayName', 'reviewUrl']);
    expect(linksRes.locations[0]).toEqual({
      connectionId: a.gbpConn,
      displayName: 'Shop A Line',
      reviewUrl: `https://search.google.com/local/writereview?placeid=${PLACE_ID_A}`,
    });

    const linksJson = JSON.stringify(linksRes);
    for (const forbidden of [a.gbpExpired, b.gbpConn, PLACE_ID_B, PLACE_ID_INACTIVE, CANARY_NAME, CANARY_MSG, CANARY_TOKEN, 'accounts/100', 'Revoked Shop']) {
      expect(linksJson, forbidden).not.toContain(forbidden);
    }

    // Cross-org refusal (401 MCP_GRANT_INVALID).
    await expect(worker.query('crm.wake.review_asks', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
    await expect(rt.query('kernel.mcp.review_links', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Member-bound grant refusal (403).
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('crm.wake.review_asks', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.mcp.review_links', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Browser sessions (owner and member) refused (403) on both MCP reads.
    await expect(rt.query('crm.wake.review_asks', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.wake.review_asks', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.mcp.review_links', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.mcp.review_links', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Database CHECK constraint refuses malformed place_id and non-GBP providers.
    await expect(
      rows(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, place_id)
         VALUES ($1, $2, 'google_business', 'accounts/100/locations/999', 'Bad Place', 'active', $3, 'bad?query=1')`,
        [a.orgId, randomUUID(), a.owner],
      ),
    ).rejects.toThrow(/channel_connection_place_id_check/);
    await expect(
      rows(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, place_id)
         VALUES ($1, $2, 'facebook_page', 'fb-bad-place', 'Bad Provider', 'active', $3, $4)`,
        [a.orgId, randomUUID(), a.owner, PLACE_ID_A],
      ),
    ).rejects.toThrow(/channel_connection_place_id_check/);
  });
});
