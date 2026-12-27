// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for server-prepared MCP campaign launch proposals (Wave K3, issue #13208; ADR-0051 decision 10).
// Pinned here:
//   - AI/MCP callers cannot smuggle spend amounts, planHash, acceptFailedChecks, or raw payloads into `ads.campaign.launch`
//     or `kernel.mcp.propose` for a `prepared_proposal` command;
//   - Wrong scopes (`ludy.read`, `ludy.engage.write`), member-bound grants, and cross-org grants are refused (403, 0 proposals);
//   - Org write switch off (`writing_off`), `launches_blocked`, account write switch off (`account_not_enabled`), and over-cap
//     drafts (`daily_cap_exceeded`) are refused server-side (`ADS_DRAFT_INVALID`) during `ads.campaign.prepare_launch`;
//   - Direct SQL boundary on `ludy_ads.launch_commitments_except` allows `ludy.ads.draft` inside sealed `mcp_company_proposal`
//     context and refuses `ludy.engage.write` with `ADS_LAUNCH_FORBIDDEN`;
//   - Happy path locks server-computed `amount`, `planHash`, `legal_entity_id`, `tainted=true`, and `requested_by_grant` on one
//     pending R3 proposal with 0 launches created before human approval;
//   - MCP cannot approve or reject its own proposal (403); human without fresh MFA is refused (`STEP_UP_REQUIRED`); grantor owner
//     is refused by four-eyes when another eligible approver exists (403); only an independent human approver with fresh MFA queues
//     one `ad_launch`;
//   - Org kill switch and revoked grant are refused (401) on new proposals.
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignDraftView } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsQueries, todayIn } from '@ludy/mod-ads';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ZONE = 'Asia/Ho_Chi_Minh';

suite('MCP prepared_proposal security invariants for ads.campaign.launch (#13208, Wave K3)', () => {
  const dbName = `ludy_inv_mcp_ads_launch_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let app: Runtime;

  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', otherOwner: '' };
  type RoleKey = keyof typeof users;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (who: RoleKey): UserActor => ({ ...asUser(who), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

  async function insertGrant(
    org: string,
    who: RoleKey,
    scopes: string[],
    kind: 'company' | 'member' = 'company',
  ): Promise<{ grantId: string; actor: UserActor }> {
    const id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Vy Dispatch', 'vy.example.test', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, users[who], `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? users[who] : null],
    );
    return {
      grantId: id,
      actor: {
        type: 'user',
        userId: users[who],
        aal: 'aal1',
        mcp: { grantId: id, clientId: `client-${id}`, clientName: 'Vy Dispatch', scopes, kind },
      },
    };
  }

  async function seedChannel(org: string, ownerId: string, provider: string, name: string, externalId: string): Promise<string> {
    const id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
      [org, id, provider, externalId, name, ownerId],
    );
    return id;
  }

  async function seedAdAccount(opts: {
    org: string;
    ownerId: string;
    provider: 'meta_ads' | 'google_ads' | 'tiktok_ads' | 'sandbox_ads';
    name: string;
    currency: string;
    writeEnabled?: boolean;
  }): Promise<{ adAccountId: string; legalEntityId: string }> {
    const readConnId = await seedChannel(opts.org, opts.ownerId, opts.provider, `${opts.name} Read`, `ext-${randomUUID().slice(0, 8)}`);
    const adAccountId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER write_connection_guard');
        await c.query(
          `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone, write_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, '2025-10-01', $7, $8, $9)`,
          [opts.org, adAccountId, readConnId, opts.provider, `acc-${randomUUID().slice(0, 8)}`, opts.name, opts.currency, ZONE, opts.writeEnabled ?? true],
        );
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER write_connection_guard');
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const entity = await rows<{ legal_entity_id: string }>(
      `SELECT legal_entity_id FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2`,
      [opts.org, adAccountId],
    );
    return { adAccountId, legalEntityId: entity[0]!.legal_entity_id };
  }

  async function seedSocialFile(org: string, ownerId: string): Promise<string> {
    const id = randomUUID();
    const sha = randomBytes(32).toString('hex');
    await rows(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
       VALUES ($1, $2, $3, $4, $5, 'creative.png', 'image/png', 1024, 'social', $6)`,
      [org, id, sha, `org/${org}/${sha}`, `content:${sha}`, ownerId],
    );
    return id;
  }

  async function setOrgSwitch(org: string, writeEnabled: boolean, launchesBlocked = false) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
        await c.query(`UPDATE ludy_ads.ad_org_setting SET write_enabled = $2, launches_blocked = $3 WHERE org_id = $1`, [
          org,
          writeEnabled,
          launchesBlocked,
        ]);
        await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function setAccountWrite(org: string, adAccountId: string, writeEnabled: boolean) {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
        await c.query(`UPDATE ludy_ads.ad_account SET write_enabled = $3 WHERE org_id = $1 AND id = $2`, [
          org,
          adAccountId,
          writeEnabled,
        ]);
        await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'k3-inv-app-pw', ludy_worker: 'k3-inv-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'k3-inv-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    const appDb = createDb(appPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    });

    for (const key of ['owner', 'admin', 'member', 'viewer', 'otherOwner'] as const) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'ads-k3-inv-test',
        subject: key,
        email: `${key}@ads-k3-inv.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(app, asUser('owner'), 'Org Ads K3 Invariant A')).orgId;
    orgB = (await createOrg(app, asUser('otherOwner'), 'Org Ads K3 Invariant B')).orgId;
    await rows(`INSERT INTO ludy_ads.ad_org_setting (org_id) VALUES ($1), ($2) ON CONFLICT DO NOTHING`, [orgA, orgB]);
    await rows(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    // Sole-owner bootstrap for Ads write switch and org caps before adding a second admin (P10).
    const { proposalId: enableId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.write.enable', input: {} },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: enableId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    const { proposalId: dailyId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'daily', amount: '500000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: dailyId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    const { proposalId: monthlyId } = await app.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'monthly', amount: '10000000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await app.execute('kernel.proposal.approve', { id: monthlyId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA });

    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins server-prepared launch security boundaries: scope, cross-org, payload smuggling, switches/caps, SQL helper, MFA/four-eyes, kill switch, and revocation', async () => {
    const tiktok = await seedAdAccount({ org: orgA, ownerId: users.owner, provider: 'tiktok_ads', name: 'TikTok Inv Acc', currency: 'VND' });
    const socialFileId = await seedSocialFile(orgA, users.owner);
    const adsGrant = await insertGrant(orgA, 'owner', ['ludy.read', 'ludy.ads.draft'], 'company');
    const engageOnlyGrant = await insertGrant(orgA, 'owner', ['ludy.read', 'ludy.engage.write'], 'company');
    const readOnlyGrant = await insertGrant(orgA, 'owner', ['ludy.read'], 'company');
    const memberGrant = await insertGrant(orgA, 'member', ['ludy.member.read'], 'member');
    const otherOrgGrant = await insertGrant(orgB, 'otherOwner', ['ludy.read', 'ludy.ads.draft'], 'company');

    const startOn = addDays(todayIn(ZONE, new Date()), 2);
    const endOn = addDays(startOn, 3); // 4 days * 150000 = 600000 VND

    const mcpDraft = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        creativeAssetId: socialFileId,
        plan: {
          name: 'Invariant Launch Draft',
          objective: 'traffic',
          dailyBudget: '150000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/inv-landing',
          mediaFileId: null,
          targeting: { locations: [{ country: 'VN', region: 'TP.HCM' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Uu dai', primaryText: 'Dat hang truc tuyen ngay hom nay.', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );

    // 1. Client/AI cannot smuggle spend, planHash, acceptFailedChecks, or raw payload into ads.campaign.launch.
    for (const badInput of [
      { draftId: mcpDraft.id, amount: '1' },
      { draftId: mcpDraft.id, planHash: `sha256:${'0'.repeat(64)}` },
      { draftId: mcpDraft.id, acceptFailedChecks: true },
      { payload: { draftId: mcpDraft.id, amount: '1', currency: 'VND', planHash: `sha256:${'0'.repeat(64)}` } },
    ]) {
      const err = await refusal(app.execute('ads.campaign.launch', badInput, { actor: adsGrant.actor, orgId: orgA }));
      expect(err.status, JSON.stringify(badInput)).toBe(422);
    }

    // Direct call to kernel.mcp.propose with raw payload for a server-prepared command is refused.
    const rawProposeErr = await refusal(
      app.execute(
        'kernel.mcp.propose',
        { command: 'ads.campaign.launch', payload: { draftId: mcpDraft.id, amount: '1', currency: 'VND' } },
        { actor: adsGrant.actor, orgId: orgA },
      ),
    );
    expect(rawProposeErr.status).toBe(403);

    // 2. Wrong scopes, member-bound grants, and cross-org grants are refused (0 proposals created).
    for (const actor of [readOnlyGrant.actor, engageOnlyGrant.actor, memberGrant.actor, otherOrgGrant.actor]) {
      const err = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor, orgId: orgA }));
      expect([401, 403]).toContain(err.status);
    }

    // 3. Switches (org write_enabled, launches_blocked, account write_enabled) and spend caps are enforced server-side.
    await setOrgSwitch(orgA, false, false);
    const writeOffErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(writeOffErr.status).toBe(422);
    expect(writeOffErr.code).toBe('ADS_DRAFT_INVALID');
    expect(writeOffErr.message).toContain('writing_off');

    await setOrgSwitch(orgA, true, true);
    const blockedErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(blockedErr.status).toBe(422);
    expect(blockedErr.code).toBe('ADS_DRAFT_INVALID');
    expect(blockedErr.message).toContain('launches_blocked');
    await setOrgSwitch(orgA, true, false);

    await setAccountWrite(orgA, tiktok.adAccountId, false);
    const accOffErr = await refusal(app.execute('ads.campaign.launch', { draftId: mcpDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(accOffErr.status).toBe(422);
    expect(accOffErr.code).toBe('ADS_DRAFT_INVALID');
    expect(accOffErr.message).toContain('account_not_enabled');
    await setAccountWrite(orgA, tiktok.adAccountId, true);

    const overCapDraft = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        plan: {
          name: 'Over cap invariant draft',
          objective: 'traffic',
          dailyBudget: '900000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/over-cap-inv',
          targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Over cap', primaryText: 'Over cap body text', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );
    const capErr = await refusal(app.execute('ads.campaign.launch', { draftId: overCapDraft.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(capErr.status).toBe(422);
    expect(capErr.code).toBe('ADS_DRAFT_INVALID');
    expect(capErr.message).toContain('daily_cap_exceeded');

    // 4. Direct SQL boundary on ludy_ads.launch_commitments_except under sealed MCP proposal contexts.
    const adsClient = await appPool.connect();
    try {
      await adsClient.query('BEGIN');
      await adsClient.query(`SELECT ludy_kernel.enter_mcp_company_proposal_context($1::uuid, $2::uuid, 'ludy.ads.draft')`, [
        orgA,
        adsGrant.grantId,
      ]);
      const allowedRows = await adsClient.query(`SELECT * FROM ludy_ads.launch_commitments_except('VND', $1::date, $2::date, NULL::uuid)`, [
        startOn,
        endOn,
      ]);
      expect(Array.isArray(allowedRows.rows)).toBe(true);
      await adsClient.query('ROLLBACK');
    } finally {
      adsClient.release();
    }

    const engageClient = await appPool.connect();
    try {
      await engageClient.query('BEGIN');
      await engageClient.query(`SELECT ludy_kernel.enter_mcp_company_proposal_context($1::uuid, $2::uuid, 'ludy.engage.write')`, [
        orgA,
        engageOnlyGrant.grantId,
      ]);
      await expect(
        engageClient.query(`SELECT * FROM ludy_ads.launch_commitments_except('VND', $1::date, $2::date, NULL::uuid)`, [startOn, endOn]),
      ).rejects.toThrow(/ADS_LAUNCH_FORBIDDEN/);
      await engageClient.query('ROLLBACK');
    } finally {
      engageClient.release();
    }

    // Zero proposals created by any of the refused paths above.
    const proposalsBefore = await rows(`SELECT id FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'ads.campaign.launch'`, [orgA]);
    expect(proposalsBefore).toHaveLength(0);

    // 5. Happy path creates ONE pending tainted R3 proposal; zero launches until independent human MFA approval.
    const proposed = await app.execute<{ proposalId: string; status: string }>(
      'ads.campaign.launch',
      { draftId: mcpDraft.id },
      { actor: adsGrant.actor, orgId: orgA },
    );
    expect(proposed.status).toBe('pending');
    expect(await rows(`SELECT id FROM ludy_ads.ad_launch WHERE org_id = $1 AND draft_id = $2`, [orgA, mcpDraft.id])).toHaveLength(0);

    const propRows = await rows<{
      status: string;
      command: string;
      kind: string;
      tainted: boolean;
      requested_by_grant: string | null;
      legal_entity_id: string | null;
      payload: { draftId: string; amount: string; currency: string; planHash: string };
    }>(
      `SELECT status, command, kind, tainted, requested_by_grant, legal_entity_id, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
      [orgA, proposed.proposalId],
    );
    expect(propRows[0]).toMatchObject({
      status: 'pending',
      command: 'ads.campaign.launch',
      kind: 'ads.campaign_launch',
      tainted: true,
      requested_by_grant: adsGrant.grantId,
      legal_entity_id: tiktok.legalEntityId,
    });
    expect(propRows[0]!.payload.amount).toBe('600000');
    expect(propRows[0]!.payload.currency).toBe('VND');
    expect(propRows[0]!.payload.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // 6. MCP cannot self-approve or reject; human without fresh MFA is refused; four-eyes blocks grantor owner.
    expect(
      (await refusal(app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: adsGrant.actor, orgId: orgA })))
        .status,
    ).toBe(403);
    expect(
      (
        await refusal(
          app.execute('kernel.proposal.reject', { id: proposed.proposalId, revision: 1, reason: 'nope' }, { actor: adsGrant.actor, orgId: orgA }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await refusal(app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asUser('admin'), orgId: orgA })))
        .code,
    ).toBe('STEP_UP_REQUIRED');
    expect(
      (await refusal(app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asMfa('owner'), orgId: orgA })))
        .status,
    ).toBe(403);

    // Independent human admin with fresh MFA approves -> queues 1 launch.
    await app.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });
    const launchesAfter = await rows<{ state: string; amount: string; currency: string }>(
      `SELECT state, amount::text AS amount, currency FROM ludy_ads.ad_launch WHERE org_id = $1 AND draft_id = $2`,
      [orgA, mcpDraft.id],
    );
    expect(launchesAfter).toHaveLength(1);
    expect(launchesAfter[0]).toMatchObject({ state: 'queued', currency: 'VND' });
    expect(launchesAfter[0]!.amount.replace(/\.0+$/, '')).toBe('600000');

    // 7. Org kill switch and revoked grant are refused (401) on new proposals.
    const draft2 = await app.execute<AdsCampaignDraftView>(
      'ads.mcp.campaign_draft_save',
      {
        adAccountId: tiktok.adAccountId,
        plan: {
          name: 'Kill switch check draft',
          objective: 'traffic',
          dailyBudget: '100000',
          startOn,
          endOn,
          linkUrl: 'https://example.com/kill-switch-inv',
          targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [] },
          variants: [{ headline: 'Second', primaryText: 'Second campaign body copy', callToAction: 'learn_more' }],
        },
      },
      { actor: adsGrant.actor, orgId: orgA },
    );

    await rows(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1::uuid, 'org', '*', $2)`, [orgA, users.owner]);
    try {
      const killErr = await refusal(app.execute('ads.campaign.launch', { draftId: draft2.id }, { actor: adsGrant.actor, orgId: orgA }));
      expect(killErr.status).toBe(401);
    } finally {
      await rows(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [
        orgA,
        users.owner,
      ]);
    }

    await rows(`UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE org_id = $1 AND id = $2`, [orgA, adsGrant.grantId]);
    const revokedErr = await refusal(app.execute('ads.campaign.launch', { draftId: draft2.id }, { actor: adsGrant.actor, orgId: orgA }));
    expect(revokedErr.status).toBe(401);
  });
});
