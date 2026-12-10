// SPDX-License-Identifier: AGPL-3.0-only
// Projection, allowlist, filtering, bounds, canary exclusion, and access-gate invariants for `ads.mcp.drafts` (`ludy_ads_drafts_list`, #6708).
// Part of the invariant suite: its fixtures are its own, and it imports package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { addDays, adsCommands, adsManifest, adsQueries, todayIn, type McpAdsDraft } from '@ludy/mod-ads';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ZONE = 'Asia/Ho_Chi_Minh';
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ZWSP = '\u200b';
const RLO = '\u202e';
const BEL = '\u0007';

const CANARY_TARGETING = 'CANARY-TARGETING-6708';
const CANARY_HEADLINE = 'CANARY-HEADLINE-6708';
const CANARY_PRIMARY_TEXT = 'CANARY-PRIMARY-TEXT-6708';
const CANARY_LINK = 'https://canary-link-6708.example.test/landing';
const CANARY_REQUEST_BRIEF = 'CANARY-REQUEST-BRIEF-6708';
const CANARY_EXT_CONN = 'canary-ext-conn-6708';
const CANARY_EXT_ACCT = 'canary-ext-acct-6708';
const CANARY_FALLBACK_NUM = '999888777666';
const CANARY_FOREIGN_NAME = 'CANARY-ORG-B-DRAFT-6708';

const RESPONSE_KEYS = ['drafts', 'truncated'];
const DRAFT_KEYS = [
  'adAccountId',
  'adAccountName',
  'createdAt',
  'currency',
  'dailyBudget',
  'endOn',
  'hasProposal',
  'id',
  'issues',
  'maxSpend',
  'name',
  'objective',
  'origin',
  'pageConnectionId',
  'revision',
  'sourcePostId',
  'startOn',
  'status',
  'tainted',
  'updatedAt',
];
const ISSUE_KEYS = ['code', 'field', 'severity'];

interface DraftsResponse {
  drafts: McpAdsDraft[];
  truncated: boolean;
}

suite('the Ads campaign drafts MCP read: projection, privacy, filters, bounds and gates (#6708)', () => {
  const dbName = `ludy_test_mcp_ads_drafts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;

  const accounts = { main: '', second: '', fallback: '', orgB: '' };
  const pages = { active: '', revoked: '' };
  const drafts = {
    draftHuman: '',
    draftAi: '',
    draftOverCap: '',
    draftRevokedPage: '',
    waiting: '',
    approved: '',
    discarded: '',
    orgB: '',
  };
  const hiddenIds = {
    mediaFileId: '',
    pendingProposalId: '',
    approvedProposalId: '',
    sourcePostId: randomUUID(),
  };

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

  let grantCounter = 0;
  async function insertGrant(
    org: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[] = ['ludy.read'],
    dbScopes: readonly string[] = kind === 'member' || !scopes.includes('ludy.read') ? ['ludy.read'] : scopes,
  ): Promise<UserActor> {
    const id = randomUUID();
    grantCounter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP Client', 'mcp.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, `client-${grantCounter}-${id}`, dbScopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return { type: 'user', userId, aal: 'aal1', mcp: { grantId: id, clientId: `client-${grantCounter}`, clientName: 'Test MCP Client', scopes, kind } };
  }

  const asGrant = async (who: RoleKey, kind: 'company' | 'member' = 'company', org = orgA, scopes: readonly string[] = ['ludy.read']) => ({
    actor: await insertGrant(org, users[who], kind, scopes),
    orgId: org,
  });
  const asUser = (who: RoleKey): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (who: RoleKey): UserActor => ({ ...asUser(who), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

  const readDrafts = async (
    input: unknown = {},
    who: RoleKey = 'owner',
    kind: 'company' | 'member' = 'company',
    org = orgA,
    scopes: readonly string[] = ['ludy.read'],
  ): Promise<DraftsResponse> => runtime.query<DraftsResponse>('ads.mcp.drafts', input, await asGrant(who, kind, org, scopes));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function seedChannel(opts: {
    org: string;
    ownerId: string;
    provider: string;
    name: string;
    externalId: string;
    status?: 'active' | 'revoked' | undefined;
  }): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [opts.org, id, opts.provider, opts.externalId, opts.name, opts.status ?? 'active', opts.ownerId],
    );
    return id;
  }

  async function seedAdAccount(opts: {
    org: string;
    ownerId: string;
    name: string;
    currency: string | null;
    timeZone: string | null;
    externalId: string;
    writeEnabled?: boolean | undefined;
  }): Promise<string> {
    const connId = await seedChannel({
      org: opts.org,
      ownerId: opts.ownerId,
      provider: 'sandbox_ads',
      name: 'Ad connection',
      externalId: `${CANARY_EXT_CONN}-${randomUUID().slice(0, 6)}`,
    });
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, 'sandbox_ads', $4, $5, '2025-10-01', $6, $7)`,
      [opts.org, id, connId, opts.externalId, opts.name, opts.currency, opts.timeZone],
    );
    if (opts.writeEnabled !== false) {
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
          await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [opts.org, id]);
          await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      });
    }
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
    await setActiveRolePasswords(adminUrl, { [dbIds.role('app')]: 'mcp-ads-drafts-app-pw', [dbIds.role('worker')]: 'mcp-ads-drafts-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'mcp-ads-drafts-app-pw';
    const pool = createDbPool({ connectionString: appUrl.toString(), max: 5 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);

    runtime = new Runtime(db, { manifests: [...TEST_MANIFESTS, adsManifest.tables] }).register({
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    });

    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign'] as const) {
      users[key] = await upsertIdentity(db, {
        issuer: 'mcp-ads-drafts',
        subject: key,
        email: `${key}@mcp-ads-drafts.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(runtime, asUser('owner'), 'Org Ads A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org Ads B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    // Turn on Ads writing and set org caps in Org A via real proposals so drafts can submit and approve.
    const { proposalId: writePropId } = await runtime.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.write.enable', input: {} },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute('kernel.proposal.approve', { id: writePropId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });

    const { proposalId: dailyCapPropId } = await runtime.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'daily', amount: '500000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute('kernel.proposal.approve', { id: dailyCapPropId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });

    const { proposalId: monthlyCapPropId } = await runtime.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.cap.set', input: { scope: 'org', period: 'monthly', amount: '10000000', currency: 'VND' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    await runtime.execute('kernel.proposal.approve', { id: monthlyCapPropId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });

    accounts.main = await seedAdAccount({
      org: orgA,
      ownerId: users.owner,
      name: `Shop${ZWSP} Chinh\n${RLO}${BEL}`,
      currency: 'VND',
      timeZone: ZONE,
      externalId: `${CANARY_EXT_ACCT}-main`,
      writeEnabled: true,
    });
    accounts.second = await seedAdAccount({
      org: orgA,
      ownerId: users.owner,
      name: 'Shop USD',
      currency: 'USD',
      timeZone: 'UTC',
      externalId: `${CANARY_EXT_ACCT}-second`,
      writeEnabled: true,
    });
    accounts.fallback = await seedAdAccount({
      org: orgA,
      ownerId: users.owner,
      name: `Meta ad account ${CANARY_FALLBACK_NUM}`,
      currency: 'VND',
      timeZone: ZONE,
      externalId: `${CANARY_EXT_ACCT}-fallback`,
      writeEnabled: true,
    });
    accounts.orgB = await seedAdAccount({
      org: orgB,
      ownerId: users.foreign,
      name: 'Org B Account',
      currency: 'VND',
      timeZone: ZONE,
      externalId: `${CANARY_EXT_ACCT}-orgb`,
      writeEnabled: true,
    });

    pages.active = await seedChannel({
      org: orgA,
      ownerId: users.owner,
      provider: 'facebook_page',
      name: 'Active Shop Page',
      externalId: 'fb-page-active-6708',
      status: 'active',
    });
    pages.revoked = await seedChannel({
      org: orgA,
      ownerId: users.owner,
      provider: 'facebook_page',
      name: 'Revoked Shop Page',
      externalId: 'fb-page-revoked-6708',
      status: 'active',
    });

    // Plant a media file row and an ad_campaign_request row with prompt canaries.
    hiddenIds.mediaFileId = randomUUID();
    const fileSha = 'b'.repeat(64);
    await sqlAdmin(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
       VALUES ($1, $2, $3, $4, 'canary-file-6708.jpg', 'image/jpeg', 1024, 'social', $5)`,
      [orgA, hiddenIds.mediaFileId, fileSha, `org/${orgA}/${fileSha}`, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_campaign_request (org_id, ad_account_id, objective, brief, requested_by)
       VALUES ($1, $2, 'traffic', $3, $4)`,
      [orgA, accounts.main, CANARY_REQUEST_BRIEF, users.member],
    );

    const today = todayIn(ZONE, new Date());
    const startFuture = addDays(today, 2);
    const endFuture = addDays(today, 6);

    const completePlan = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      objective: 'traffic',
      dailyBudget: '200000',
      startOn: startFuture,
      endOn: endFuture,
      targeting: { locations: [{ country: 'VN' }], ageMin: 22, ageMax: 45, gender: 'all', interests: [CANARY_TARGETING] },
      linkUrl: CANARY_LINK,
      pageConnectionId: pages.active,
      sourcePostId: hiddenIds.sourcePostId,
      mediaFileId: hiddenIds.mediaFileId,
      variants: [{ headline: CANARY_HEADLINE, primaryText: CANARY_PRIMARY_TEXT, callToAction: 'learn_more' }],
      ...extra,
    });

    // 1. Approved draft (human)
    const approvedView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.main, plan: completePlan('Approved Campaign') },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.approved = approvedView.id;
    const { proposalId: approvePropId } = await runtime.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.campaign.launch', input: { draftId: drafts.approved } },
      { actor: asUser('owner'), orgId: orgA },
    );
    hiddenIds.approvedProposalId = approvePropId;
    await runtime.execute('kernel.proposal.approve', { id: approvePropId, revision: 1 }, { actor: asMfa('admin'), orgId: orgA });

    // 2. Waiting draft (human, pending approval)
    const waitingView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.main, plan: completePlan('Waiting Campaign') },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.waiting = waitingView.id;
    const { proposalId: waitPropId } = await runtime.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.campaign.launch', input: { draftId: drafts.waiting } },
      { actor: asUser('owner'), orgId: orgA },
    );
    hiddenIds.pendingProposalId = waitPropId;

    // 3. Human draft with revoked page (triggers page_not_found) + scrubbed control chars in name
    const revokedPageView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.main, plan: completePlan(`Draft${ZWSP} Revoked\n${RLO}`, { pageConnectionId: pages.revoked }) },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.draftRevokedPage = revokedPageView.id;
    await sqlAdmin(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgA, pages.revoked]);

    // 4. Draft over daily cap + on fallback ad account
    const overCapView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.fallback, plan: completePlan('Over Cap Campaign', { dailyBudget: '600000' }) },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.draftOverCap = overCapView.id;

    // 5. Incomplete draft on second (USD) ad account (triggers missing_field + cap_currency)
    const incompleteView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.second, plan: { name: 'Incomplete USD Draft', objective: 'engagement', dailyBudget: '50.5' } },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.draftHuman = incompleteView.id;

    // 6. AI-origin draft saved via ads.mcp.campaign_draft_save
    const aiGrant = await insertGrant(orgA, users.owner, 'company', ['ludy.read', 'ludy.ads.draft']);
    const aiView = await runtime.execute<{ id: string }>(
      'ads.mcp.campaign_draft_save',
      { adAccountId: accounts.main, plan: completePlan('AI Draft Campaign') },
      { actor: aiGrant, orgId: orgA },
    );
    drafts.draftAi = aiView.id;

    // 7. Discarded draft (must never appear)
    const discardedView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.main, plan: completePlan('Discarded Draft') },
      { actor: asUser('owner'), orgId: orgA },
    );
    drafts.discarded = discardedView.id;
    await runtime.execute('ads.campaign.draft_discard', { draftId: drafts.discarded }, { actor: asUser('owner'), orgId: orgA });

    // 8. Org B draft (must never appear for Org A)
    const orgBView = await runtime.execute<{ id: string }>(
      'ads.campaign.draft_save',
      { adAccountId: accounts.orgB, plan: { name: CANARY_FOREIGN_NAME, objective: 'traffic', dailyBudget: '100000' } },
      { actor: asUser('foreign'), orgId: orgB },
    );
    drafts.orgB = orgBView.id;
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists non-discarded drafts with exact allowlisted keys, decimal money strings, structured issues, plain names, tainted: true, and zero canaries', async () => {
    const ownerRes = await readDrafts({}, 'owner');
    const adminRes = await readDrafts({}, 'admin');
    expect(adminRes).toEqual(ownerRes);

    expect(Object.keys(ownerRes).sort()).toEqual(RESPONSE_KEYS);
    expect(ownerRes.truncated).toBe(false);
    expect(ownerRes.drafts.map((d) => d.id).sort()).toEqual(
      [drafts.approved, drafts.waiting, drafts.draftRevokedPage, drafts.draftOverCap, drafts.draftHuman, drafts.draftAi].sort(),
    );
    expect(ownerRes.drafts.map((d) => d.id)).not.toContain(drafts.discarded);
    expect(ownerRes.drafts.map((d) => d.id)).not.toContain(drafts.orgB);

    for (const d of ownerRes.drafts) {
      expect(Object.keys(d).sort(), d.id).toEqual(DRAFT_KEYS);
      expect(d.tainted, d.id).toBe(true);
      expect(d.name, d.id).not.toMatch(HIDDEN);
      expect(d.adAccountName, d.id).not.toMatch(HIDDEN);
      for (const issue of d.issues) expect(Object.keys(issue).sort(), `${d.id}:${issue.code}`).toEqual(ISSUE_KEYS);
    }

    const approved = ownerRes.drafts.find((d) => d.id === drafts.approved)!;
    expect(approved).toMatchObject({
      status: 'approved',
      origin: 'human',
      currency: 'VND',
      dailyBudget: '200000',
      maxSpend: '1000000',
      hasProposal: true,
      issues: [],
      sourcePostId: hiddenIds.sourcePostId,
      pageConnectionId: pages.active,
      tainted: true,
    });
    expect(typeof approved.dailyBudget).toBe('string');
    expect(typeof approved.maxSpend).toBe('string');

    const waiting = ownerRes.drafts.find((d) => d.id === drafts.waiting)!;
    expect(waiting).toMatchObject({
      status: 'waiting',
      origin: 'human',
      currency: 'VND',
      dailyBudget: '200000',
      maxSpend: '1000000',
      hasProposal: true,
      tainted: true,
    });

    const ai = ownerRes.drafts.find((d) => d.id === drafts.draftAi)!;
    expect(ai).toMatchObject({
      status: 'draft',
      origin: 'ai',
      adAccountName: 'Shop Chinh',
      hasProposal: false,
      tainted: true,
    });

    const revokedPage = ownerRes.drafts.find((d) => d.id === drafts.draftRevokedPage)!;
    expect(revokedPage.name).toBe('Draft Revoked');
    expect(revokedPage.issues.some((i) => i.code === 'page_not_found' && i.severity === 'error' && i.field === 'pageConnectionId')).toBe(true);

    const overCap = ownerRes.drafts.find((d) => d.id === drafts.draftOverCap)!;
    expect(overCap.adAccountName).toBe('Meta ad account');
    expect(overCap.issues.some((i) => i.code === 'daily_cap_exceeded' && i.severity === 'error' && i.field === 'dailyBudget')).toBe(true);

    const incomplete = ownerRes.drafts.find((d) => d.id === drafts.draftHuman)!;
    expect(incomplete.currency).toBe('USD');
    expect(incomplete.dailyBudget).toBe('50.5');
    expect(incomplete.maxSpend).toBeNull();
    expect(incomplete.issues.some((i) => i.code === 'missing_field' && i.field === 'pageConnectionId')).toBe(true);
    expect(incomplete.issues.some((i) => i.code === 'cap_currency')).toBe(true);

    // Every canary and forbidden secret/field must be completely absent from serialized JSON.
    const json = JSON.stringify(ownerRes);
    expect(json).not.toMatch(HIDDEN);
    for (const secret of [
      CANARY_TARGETING,
      CANARY_HEADLINE,
      CANARY_PRIMARY_TEXT,
      CANARY_LINK,
      CANARY_REQUEST_BRIEF,
      CANARY_EXT_CONN,
      CANARY_EXT_ACCT,
      CANARY_FALLBACK_NUM,
      CANARY_FOREIGN_NAME,
      hiddenIds.mediaFileId,
      hiddenIds.pendingProposalId,
      hiddenIds.approvedProposalId,
      users.owner,
      users.admin,
      users.member,
      drafts.discarded,
      drafts.orgB,
    ]) {
      expect(json, secret).not.toContain(secret);
    }
    expect(json).not.toMatch(/createdBy|created_by|link_url|mediaFileId|media_file_id|proposalId|proposal_id|externalAccountId|external_account_id/i);
  });

  it('filters by adAccountId and status, and enforces limit and truncated cleanly', async () => {
    const byAccount = await readDrafts({ adAccountId: accounts.second.toUpperCase() });
    expect(byAccount.drafts.map((d) => d.id)).toEqual([drafts.draftHuman]);
    expect(byAccount.truncated).toBe(false);

    const onlyWaiting = await readDrafts({ status: 'waiting' });
    expect(onlyWaiting.drafts.map((d) => d.id)).toEqual([drafts.waiting]);
    expect(onlyWaiting.drafts[0]?.hasProposal).toBe(true);
    expect(onlyWaiting.truncated).toBe(false);

    const onlyApproved = await readDrafts({ status: 'approved' });
    expect(onlyApproved.drafts.map((d) => d.id)).toEqual([drafts.approved]);
    expect(onlyApproved.drafts[0]?.hasProposal).toBe(true);
    expect(onlyApproved.truncated).toBe(false);

    const onlyDraft = await readDrafts({ status: 'draft' });
    expect(onlyDraft.drafts.map((d) => d.id).sort()).toEqual([drafts.draftAi, drafts.draftHuman, drafts.draftOverCap, drafts.draftRevokedPage].sort());
    for (const d of onlyDraft.drafts) {
      expect(d.status).toBe('draft');
      expect(d.hasProposal).toBe(false);
    }

    const page1 = await readDrafts({ limit: 2 });
    expect(page1.drafts).toHaveLength(2);
    expect(page1.truncated).toBe(true);

    const pageDraft = await readDrafts({ status: 'draft', limit: 2 });
    expect(pageDraft.drafts).toHaveLength(2);
    expect(pageDraft.truncated).toBe(true);

    const emptyOtherOrg = await readDrafts({}, 'foreign', 'company', orgB);
    expect(emptyOtherOrg.drafts.map((d) => d.id)).toEqual([drafts.orgB]);
  });

  it('refuses invalid input, member-bound grants, non-owner/admin roles, non-MCP callers, missing scope, and cross-org grants', async () => {
    for (const bad of [{ limit: 0 }, { limit: 51 }, { status: 'discarded' }, { adAccountId: 'not-a-uuid' }, { extra: true }]) {
      expect((await refusal(readDrafts(bad))).status, JSON.stringify(bad)).toBeLessThan(500);
    }

    // Member-bound grants are refused for every role.
    for (const who of ['owner', 'admin', 'member', 'viewer'] as const) {
      const err = await refusal(readDrafts({}, who, 'member'));
      expect(err.code, `member-bound ${who}`).toBe('FORBIDDEN');
      expect(err.status, `member-bound ${who}`).toBe(403);
    }

    // Non-owner/admin roles cannot use a company grant.
    for (const who of ['member', 'viewer'] as const) {
      const err = await refusal(readDrafts({}, who, 'company'));
      expect([401, 403], `company ${who}`).toContain(err.status);
    }

    // Non-MCP browser callers are refused with 403.
    const browserErr = await refusal(runtime.query('ads.mcp.drafts', {}, { actor: asUser('owner'), orgId: orgA }));
    expect(browserErr.status).toBe(403);
    expect(browserErr.code).toBe('FORBIDDEN');

    // Grant missing ludy.read is refused with mcp_scope.
    const noScopeErr = await refusal(readDrafts({}, 'owner', 'company', orgA, []));
    expect(noScopeErr.status).toBe(403);
    expect(noScopeErr.details).toMatchObject({ rule: 'mcp_scope' });

    // Org A grant targeting Org B is refused.
    const crossOrgActor = await insertGrant(orgA, users.owner, 'company', ['ludy.read']);
    const crossErr = await refusal(runtime.query('ads.mcp.drafts', {}, { actor: crossOrgActor, orgId: orgB }));
    expect(crossErr.status).toBe(401);
    expect(crossErr.code).toBe('MCP_GRANT_INVALID');
  });
});
