// SPDX-License-Identifier: AGPL-3.0-only
// Projection, isolation, refusal, DB-constraint, and sealed-write invariants for `crm.wake.referrals`,
// `ludy_crm.deal.referred_by_party_id` / `referred_by_origin` / `referral_won_at`, and `engage.referral_won` (#8184; ADR-0051 decisions 2, 11, and 13):
// - a company grant reads only its own org's won referred deals (`{ dealId, referrerPartyId, wonOn }`), excluding erased referrers and another org's deals;
// - cross-org grant calls fail with 401 MCP_GRANT_INVALID; member-bound grants and browser user sessions fail with 403;
// - zero customer names, referrer names, deal titles, amounts, or emails leave `crm.wake.referrals`;
// - `ludy_crm.deal` refuses self-referral (`deal_referred_by_not_self_ck`), leaves `referred_by_origin` trigger-only (no `ludy_tenant` UPDATE privilege),
//   and keeps `referral_won_at` immutable once set (`mcp_deal_grant`);
// - in `mcp_engage_write` (`enter_mcp_company_write_context`), a grant can fill NULL `referred_by_party_id` on an open person's deal (setting `tainted = true`
//   and `referred_by_origin = 'mcp'` while keeping `actor_origin = 'ui'`), can edit/clear `referred_by_party_id` on its own open deal, and is refused when
//   overwriting a non-null referrer on another deal, editing a closed deal, forging `referral_won_at` on INSERT, or rewriting/clearing `referral_won_at` on UPDATE;
// - `mcp_wake_enqueue` accepts `engage.referral_won` only for a company grant holding `ludy.engage.write` and refuses read-only and member-bound grants (`MCP_WAKE_SCOPE`).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeCrmReferrals } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_CUSTOMER = 'Nguyen Van Referral Customer Canary 8184';
const CANARY_REFERRER = 'Tran Thi Referrer Canary 8184';
const CANARY_TITLE = 'CANARY-8184-SECRET-DEAL-TITLE';
const CANARY_EMAIL = 'referral-canary-8184@example.test';
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('referral tracking DB guards, crm.wake.referrals projection, and engage.referral_won scope (#8184)', () => {
  const dbName = `ludy_test_wake_referrals_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function inWrite<T>(orgId: string, grantId: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>): Promise<T> {
    const c = await asLogin('ludy_app', 'test-app-pw');
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, 'ludy.engage.write')`, [orgId, grantId]);
      let n = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sql) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  async function setupOrg(label: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@ref-inv.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@ref-inv.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    const stages = await rows<{ id: string; kind: string }>(`SELECT id, kind FROM ludy_crm.pipeline_stage WHERE org_id = $1`, [orgId]);
    const openStageId = stages.find((s) => s.kind === 'open')!.id;
    const wonStageId = stages.find((s) => s.kind === 'won')!.id;

    const customerId = randomUUID();
    const referrerId = randomUUID();
    const otherRefId = randomUUID();
    const erasedRefId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, erased_at) VALUES
         ($1, $2, 'person', $6, $9, NULL),
         ($1, $3, 'person', $7, $9, NULL),
         ($1, $4, 'person', $8, $9, NULL),
         ($1, $5, 'person', 'Erased Referrer', NULL, now())`,
      [orgId, customerId, referrerId, otherRefId, erasedRefId, `${CANARY_CUSTOMER} ${label}`, `${CANARY_REFERRER} ${label}`, `Other Ref ${label}`, CANARY_EMAIL],
    );

    const wonDealId = randomUUID();
    const erasedRefDealId = randomUUID();
    const expectedWonOn = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    await rows(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, referred_by_party_id, referral_won_at, title, amount, stage_id, sort_key, closed_at, created_by)
       VALUES
         ($1, $2, $4, $5, now(), $7, 50000000, $8, 'a0', now(), $9),
         ($1, $3, $4, $6, now(), 'Erased ref deal', 10000000, $8, 'a1', now(), $9)`,
      [orgId, wonDealId, erasedRefDealId, customerId, referrerId, erasedRefId, `${CANARY_TITLE} ${label}`, wonStageId, owner],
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

    return { orgId, owner, member, openStageId, wonStageId, customerId, referrerId, otherRefId, erasedRefId, wonDealId, erasedRefDealId, expectedWonOn, grant, actor };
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

  it('isolates orgs, excludes erased referrers, pins exact projection keys with zero canary leakage, and refuses cross-org/member/browser callers', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');
    const grantA = await a.grant(SCOPES);
    const asA = a.actor(grantA);

    const wakeRes = await worker.query<EngageWakeCrmReferrals>('crm.wake.referrals', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(wakeRes)).toEqual(['items']);
    expect(wakeRes.items).toHaveLength(1);
    expect(Object.keys(wakeRes.items[0]!).sort()).toEqual(['dealId', 'referrerPartyId', 'wonOn']);
    expect(wakeRes.items[0]).toEqual({
      dealId: a.wonDealId,
      referrerPartyId: a.referrerId,
      wonOn: a.expectedWonOn,
    });

    const wakeJson = JSON.stringify(wakeRes);
    for (const forbidden of [b.wonDealId, b.referrerId, a.erasedRefDealId, a.erasedRefId, CANARY_CUSTOMER, CANARY_REFERRER, CANARY_TITLE, CANARY_EMAIL, '50000000']) {
      expect(wakeJson, forbidden).not.toContain(forbidden);
    }

    // Cross-org refusal (401 MCP_GRANT_INVALID).
    await expect(worker.query('crm.wake.referrals', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Member-bound grant refusal (403).
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('crm.wake.referrals', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Browser sessions (owner and member) refused (403).
    await expect(rt.query('crm.wake.referrals', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.wake.referrals', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('enforces self-referral CHECK, trigger-only referred_by_origin, immutable referral_won_at, and narrow mcp_engage_write boundaries in SQL', async () => {
    const a = await setupOrg('SQL');
    const grantA = await a.grant(SCOPES);
    const grantB = await a.grant(SCOPES);

    // 1. Self-referral is refused at the table constraint level.
    await expect(
      rows(
        `INSERT INTO ludy_crm.deal (org_id, party_id, referred_by_party_id, title, amount, stage_id, sort_key, created_by)
         VALUES ($1, $2, $2, 'Self ref', 1000, $3, 'z0', $4)`,
        [a.orgId, a.customerId, a.openStageId, a.owner],
      ),
    ).rejects.toThrow(/deal_referred_by_not_self_ck/);

    // 2. `referred_by_origin` is NOT directly updatable by `ludy_tenant` (trigger-only).
    const priv = await rows<{ can_update_origin: boolean; can_update_ref: boolean; can_update_won: boolean }>(
      `SELECT
         has_column_privilege('ludy_tenant', 'ludy_crm.deal', 'referred_by_origin', 'UPDATE') AS can_update_origin,
         has_column_privilege('ludy_tenant', 'ludy_crm.deal', 'referred_by_party_id', 'UPDATE') AS can_update_ref,
         has_column_privilege('ludy_tenant', 'ludy_crm.deal', 'referral_won_at', 'UPDATE') AS can_update_won`,
    );
    expect(priv[0]).toEqual({ can_update_origin: false, can_update_ref: true, can_update_won: true });

    // Seed an open person deal (no referrer), an open person deal (with referrer), and a closed deal.
    const personOpenNoRef = randomUUID();
    const personOpenWithRef = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, referred_by_party_id, title, amount, stage_id, sort_key, created_by, actor_origin, tainted)
       VALUES
         ($1, $2, $4, NULL, 'Person Open No Ref', 1000, $6, 'p0', $7, 'ui', false),
         ($1, $3, $4, $5, 'Person Open With Ref', 2000, $6, 'p1', $7, 'ui', false)`,
      [a.orgId, personOpenNoRef, personOpenWithRef, a.customerId, a.referrerId, a.openStageId, a.owner],
    );

    await inWrite(a.orgId, grantA, async (attempt, c) => {
      // 3. Forging referral_won_at on INSERT in mcp_engage_write is refused.
      expect(
        await attempt(
          `INSERT INTO ludy_crm.deal (org_id, party_id, referred_by_party_id, referral_won_at, title, amount, stage_id, sort_key, created_by, updated_by)
           VALUES ($1, $2, $3, now(), 'Forged won', 1000, $4, 'm0', $5, $5)`,
          [a.orgId, a.customerId, a.referrerId, a.openStageId, a.owner],
        ),
      ).not.toBeNull();

      // 4. Own open MCP deal INSERT with referred_by_party_id succeeds and stamps referred_by_origin = 'mcp'.
      const ownDeal = randomUUID();
      expect(
        await attempt(
          `INSERT INTO ludy_crm.deal (org_id, id, party_id, referred_by_party_id, title, amount, stage_id, sort_key, created_by, updated_by)
           VALUES ($1, $2, $3, $4, 'Own MCP Deal', 3000, $5, 'm1', $6, $6)`,
          [a.orgId, ownDeal, a.customerId, a.referrerId, a.openStageId, a.owner],
        ),
      ).toBeNull();
      expect((await c.query(`SELECT actor_origin, referred_by_origin, tainted FROM ludy_crm.deal WHERE id = $1`, [ownDeal])).rows[0]).toEqual({
        actor_origin: 'mcp',
        referred_by_origin: 'mcp',
        tainted: true,
      });

      // 5. Own open MCP deal can change and clear referred_by_party_id.
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE org_id = $1 AND id = $2`,
          [a.orgId, ownDeal, a.otherRefId, a.owner],
        ),
      ).toBeNull();
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = NULL, version = version + 1, updated_at = now(), updated_by = $3 WHERE org_id = $1 AND id = $2`,
          [a.orgId, ownDeal, a.owner],
        ),
      ).toBeNull();

      // 6. Person's open deal with NULL referrer allows filling referred_by_party_id alone -> sets tainted=true, referred_by_origin='mcp', keeps actor_origin='ui'.
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE org_id = $1 AND id = $2`,
          [a.orgId, personOpenNoRef, a.referrerId, a.owner],
        ),
      ).toBeNull();
      expect((await c.query(`SELECT actor_origin, referred_by_origin, tainted FROM ludy_crm.deal WHERE id = $1`, [personOpenNoRef])).rows[0]).toEqual({
        actor_origin: 'ui',
        referred_by_origin: 'mcp',
        tainted: true,
      });

      // 7. Overwriting a non-null referrer on a person's deal (or editing title alongside referrer) is refused.
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE org_id = $1 AND id = $2`,
          [a.orgId, personOpenWithRef, a.otherRefId, a.owner],
        ),
      ).not.toBeNull();
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = NULL, version = version + 1, updated_at = now(), updated_by = $3 WHERE org_id = $1 AND id = $2`,
          [a.orgId, personOpenWithRef, a.owner],
        ),
      ).not.toBeNull();

      // 8. Closed deal: cannot change referrer and cannot clear or rewrite referral_won_at.
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE org_id = $1 AND id = $2`,
          [a.orgId, a.wonDealId, a.otherRefId, a.owner],
        ),
      ).not.toBeNull();
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referral_won_at = NULL, version = version + 1, updated_at = now(), updated_by = $3 WHERE org_id = $1 AND id = $2`,
          [a.orgId, a.wonDealId, a.owner],
        ),
      ).not.toBeNull();
    });

    // 9. Another grant cannot overwrite an existing referrer on a committed MCP deal created by grantA
    // (directly exercises `OLD.ai_grant_id IS DISTINCT FROM v_agent` in `mcp_deal_grant()`).
    const grantAMcpDeal = await rt.execute<{ id: string }>(
      'crm.mcp.deal_create',
      { partyId: a.customerId, referredByPartyId: a.referrerId, title: 'Grant A MCP Deal', amount: '4000', expectedClose: null },
      { actor: a.actor(grantA), orgId: a.orgId },
    );
    expect(
      (await rows(`SELECT actor_origin, ai_grant_id, referred_by_origin FROM ludy_crm.deal WHERE id = $1`, [grantAMcpDeal.id]))[0],
    ).toEqual({ actor_origin: 'mcp', ai_grant_id: grantA, referred_by_origin: 'mcp' });
    await inWrite(a.orgId, grantB, async (attempt) => {
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE org_id = $1 AND id = $2`,
          [a.orgId, grantAMcpDeal.id, a.otherRefId, a.owner],
        ),
      ).toMatch(/AGENT_FORBIDDEN/);
      expect(
        await attempt(
          `UPDATE ludy_crm.deal SET referred_by_party_id = NULL, version = version + 1, updated_at = now(), updated_by = $3 WHERE org_id = $1 AND id = $2`,
          [a.orgId, grantAMcpDeal.id, a.owner],
        ),
      ).toMatch(/AGENT_FORBIDDEN/);
    });

    // 10. `referral_won_at` stays immutable once stamped (cannot be cleared or rewritten even outside MCP).
    await expect(
      rows(`UPDATE ludy_crm.deal SET referral_won_at = NULL WHERE org_id = $1 AND id = $2`, [a.orgId, a.wonDealId]),
    ).rejects.toThrow(/REFERRAL_WON_IMMUTABLE/);
    await expect(
      rows(`UPDATE ludy_crm.deal SET referral_won_at = now() + interval '1 hour' WHERE org_id = $1 AND id = $2`, [a.orgId, a.wonDealId]),
    ).rejects.toThrow(/REFERRAL_WON_IMMUTABLE/);
  });

  it('enforces ludy.engage.write scope in mcp_wake_enqueue for engage.referral_won', async () => {
    const a = await setupOrg('WAKE');
    const engageGrant = await a.grant(SCOPES);
    const readOnlyGrant = await a.grant(['ludy.read']);
    const memberGrant = await a.grant(['ludy.read'], 'member');

    const tryEnqueue = async (grantId: string): Promise<string> => {
      const id = randomUUID();
      const body = wakeBody({
        id,
        type: 'engage.referral_won',
        created_at: new Date().toISOString(),
        org: a.orgId,
        grant: grantId,
        data: { deal_id: a.wonDealId, referrer_party_id: a.referrerId, won_on: a.expectedWonOn },
      });
      const c = await asLogin('ludy_worker', 'test-worker-pw');
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]);
        const res = await c.query<{ ok: boolean }>('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL) AS ok', [id, grantId, 'engage.referral_won', body]);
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
