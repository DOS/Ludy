// SPDX-License-Identifier: AGPL-3.0-only
// The Email drafts of a connected marketing coworker (#6441, epic #3857, ADR-0051): `email.mcp.campaign_draft_save` and `email.mcp.template_draft_save` as the runtime runs them for a company grant that holds `ludy.engage.write`.
// It pins what the command does: one NEW campaign row, a draft at revision 1, marked `ai_drafted`, by the person who connected the app, with the audit row naming the
// grant (the database's own bounds on that row are in test/invariant/mcp-email-draft.db.test.ts); no campaign of a person edited, nothing submitted, approved or scheduled, no other table written, and every refusal (a grant without the scope, a member-bound grant, another org's topic).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';
const COMMAND = 'email.mcp.campaign_draft_save';
const TEMPLATE = 'email.mcp.template_draft_save';

suite('the Email campaign draft over MCP (#6441)', () => {
  const dbName = `ludy_test_email_mcp_draft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let dbHandle: ReturnType<typeof createDb>;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  let topicA = '';
  let audienceA = '';
  let topicB = '';
  let humanCampaign = '';

  const browser = (who: string): UserActor => ({ type: 'user', userId: users[who] as string, aal: 'aal1' });
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const one = async <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => (await sqlAdmin<R>(text, params)).rows[0] as R;
  let counter = 0;
  async function grantFor(who: string, org: string, scopes: string[], kind: 'company' | 'member' = 'company') {
    const id = randomUUID();
    counter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Uy test client', 'client.example.com', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, users[who], `client-${counter}-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? users[who] : null],
    );
    const actor: UserActor = { type: 'user', userId: users[who] as string, aal: 'aal1', mcp: { grantId: id, clientId: `client-${counter}-${id}`, clientName: 'Uy test client', scopes, kind } };
    return { actor, orgId: org, grantId: id };
  }
  const exec = <T>(org: string, who: string, command: string, input: unknown) => runtime.execute<T>(command, input, { actor: browser(who), orgId: org });
  const uy = (who = 'owner', org = orgA) => grantFor(who, org, ['ludy.read', ENGAGE]);
  const run = async <T = unknown>(name: string, input: unknown, g?: { actor: UserActor; orgId: string }) => runtime.execute<T>(name, input, g ?? (await uy()));
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }
  const draft = (over: Record<string, unknown> = {}) => ({
    name: 'Khuyến mãi tháng 12',
    topicId: topicA,
    audienceId: audienceA,
    locale: 'vi',
    fromLocalPart: 'news',
    subject: 'Ưu đãi cuối năm',
    preheader: 'Giảm giá đến hết tháng',
    blocks: [{ type: 'text', text: 'Chào bạn, đây là bản nháp do trợ lý viết.' }],
    ...over,
  });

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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    const db = createDb(pool);
    dbHandle = db;
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    });
    for (const key of ['owner', 'admin', 'member', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'email-mcp-draft', subject: key, email: `${key}@email-mcp-draft.test`, name: key });
    }
    orgA = (await createOrg(runtime, browser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser('foreign'), 'Org B')).orgId;
    for (const [who, role] of [['admin', 'admin'], ['member', 'member']] as const) {
      await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [orgA, users[who], role]);
    }
    topicA = (await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', { name: 'Tin khuyến mãi', preferenceText: 'Nhận tin khuyến mãi', isDefault: true })).id;
    audienceA = (await exec<{ id: string }>(orgA, 'owner', 'email.audience.create', { kind: 'list', name: 'Khách quen', description: 'Danh sách thử' })).id;
    topicB = (await exec<{ id: string }>(orgB, 'foreign', 'email.topic.create', { name: 'Tin của org B', preferenceText: 'Nhận tin', isDefault: true })).id;
    humanCampaign = (await exec<{ id: string }>(orgA, 'owner', 'email.campaign.create', draft({ name: 'Bản của người', subject: 'Bản người viết' }))).id;
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves a new draft marked as the AI\'s, by the person who connected the app, and nothing else moves', async () => {
    const g = await uy();
    const before = await one<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_email.campaign WHERE org_id = $1`, [orgA]);
    const view = await run<{ id: string; status: string; revision: number; aiDrafted: boolean; createdBy: string }>(COMMAND, draft(), g);
    expect(view).toMatchObject({ status: 'draft', revision: 1, aiDrafted: true, createdBy: users.owner });
    const row = await one<Record<string, unknown>>(`SELECT * FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, view.id]);
    expect(row).toMatchObject({ status: 'draft', revision: 1, ai_drafted: true, created_by: users.owner, updated_by: null, scheduled_at: null, started_at: null, sent_at: null, total_recipients: 0 });
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_email.campaign WHERE org_id = $1`, [orgA])).n).toBe(before.n + 1);
    // No approval, recipient or link row came with it.
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.campaign_approval WHERE org_id = $1 AND campaign_id = $2`, [orgA, view.id])).toMatchObject({ n: 0 });
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.campaign_recipient WHERE org_id = $1 AND campaign_id = $2`, [orgA, view.id])).toMatchObject({ n: 0 });
    // The audit row names the grant and the app, and carries ids and the mark, never the subject.
    const audit = await one<{ detail: Record<string, unknown>; actor_id: string }>(
      `SELECT detail, actor_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [orgA, COMMAND],
    );
    expect(audit.actor_id).toBe(users.owner);
    expect(audit.detail).toMatchObject({ mcpGrant: g.grantId });
    expect(JSON.stringify(audit.detail)).not.toContain('Ưu đãi cuối năm');
  });

  it('works for an admin grantor and writes a new draft each time without touching a person\'s', async () => {
    const g = await uy('admin');
    const person = await one<{ subject: string }>(`SELECT subject FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, humanCampaign]);
    const a = await run<{ id: string }>(COMMAND, draft({ name: 'Bản nháp 1' }), g);
    const b = await run<{ id: string }>(COMMAND, draft({ name: 'Bản nháp 2' }), g);
    expect(a.id).not.toBe(b.id);
    expect(await one(`SELECT created_by, ai_drafted FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, a.id])).toMatchObject({ created_by: users.admin, ai_drafted: true });
    expect(await one(`SELECT ai_drafted, revision, subject FROM ludy_email.campaign WHERE org_id = $1 AND id = $2`, [orgA, humanCampaign])).toMatchObject({ ai_drafted: false, revision: 1, subject: person.subject });
  });

  it('previews an AI draft with its remote images blocked, and a person\'s own draft as before (#6451 review N7)', async () => {
    const g = await uy();
    const ai = await run<{ id: string }>(COMMAND, draft({ name: 'Bản của trợ lý để xem trước' }), g);
    const preview = (campaignId: string) =>
      runtime.query<{ html: string; blockRemoteImages?: boolean }>('email.template.preview_html', { target: { source: 'campaign', campaignId } }, { actor: browser('owner'), orgId: orgA });
    expect((await preview(ai.id)).blockRemoteImages).toBe(true);
    expect((await preview(humanCampaign)).blockRemoteImages).toBeUndefined();
  });

  it('refuses what is not the draft of a campaign: a person\'s command, a member-bound grant, a member, another org\'s topic, a smuggled field', async () => {
    const g = await uy();
    // The grant has no twin of the person's commands: create and submit (decide, edit and schedule are the same kind of refusal).
    for (const [name, input] of [
      ['email.campaign.create', draft()],
      ['email.campaign.submit', { id: humanCampaign }],
    ] as const) {
      expect((await refusal(run(name, input, g))).details, name).toMatchObject({ rule: 'mcp_scope' });
    }
    // A grant without the scope, a member-bound grant (it cannot hold the scope, and a claim of it is refused) and a member are refused before anything is written.
    expect((await refusal(run(COMMAND, draft(), await grantFor('owner', orgA, ['ludy.read'])))).code).toBe('FORBIDDEN');
    const memberGrant = await grantFor('owner', orgA, ['ludy.member.read'], 'member');
    const claimed: UserActor = { ...memberGrant.actor, mcp: { ...(memberGrant.actor as { mcp: object }).mcp, scopes: [ENGAGE] } as never };
    expect((await refusal(run(COMMAND, draft(), { actor: claimed, orgId: orgA }))).status).toBe(403);
    // A plain member's company grant is no longer valid (the grant needs an owner or admin seat), so it is answered 401 as the rest of the endpoint answers a grant that has lapsed, as in engage-mcp-write.db.test.ts.
    const lapsed = await refusal(run(COMMAND, draft(), await uy('member')));
    expect([lapsed.status, lapsed.code]).toEqual([401, 'MCP_GRANT_INVALID']);
    // A topic of another org is not found, and an unknown key is refused by the strict input.
    expect((await refusal(run(COMMAND, draft({ topicId: topicB }), g))).code).toBe('TOPIC_NOT_FOUND');
    expect((await refusal(run(COMMAND, draft({ status: 'approved' }), g))).status).toBe(422);
    expect((await refusal(run(COMMAND, draft({ aiDrafted: false }), g))).status).toBe(422);
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.campaign WHERE org_id = $1 AND status <> 'draft'`, [orgA])).toMatchObject({ n: 0 });
  });

  const template = (over: Record<string, unknown> = {}) => ({
    name: 'Mẫu khuyến mãi',
    subject: 'Ưu đãi cuối năm',
    preheader: 'Giảm giá đến hết tháng',
    blocks: [{ type: 'text', text: 'Chào bạn, đây là mẫu do trợ lý viết.' }],
    ...over,
  });

  it('saves a new marketing template, unpublished and marked as the AI\'s, by the person who connected the app, and nothing else moves', async () => {
    const g = await uy();
    const before = await one<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_email.template WHERE org_id = $1`, [orgA]);
    const view = await run<{ id: string; kind: string; slot: string | null; publishedVersion: number | null; archivedAt: string | null; aiDrafted: boolean }>(TEMPLATE, template(), g);
    expect(view).toMatchObject({ kind: 'campaign', slot: null, publishedVersion: null, archivedAt: null, aiDrafted: true });
    const row = await one<Record<string, unknown>>(`SELECT * FROM ludy_email.template WHERE org_id = $1 AND id = $2`, [orgA, view.id]);
    expect(row).toMatchObject({ kind: 'campaign', slot: null, ai_drafted: true, created_by: users.owner, published_version: null, archived_at: null });
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_email.template WHERE org_id = $1`, [orgA])).n).toBe(before.n + 1);
    // No version row came with it: nothing is published.
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.template_version WHERE org_id = $1 AND template_id = $2`, [orgA, view.id])).toMatchObject({ n: 0 });
    // The audit row names the grant and the app and carries ids and the mark, never the name or the text.
    const audit = await one<{ detail: Record<string, unknown>; actor_id: string }>(
      `SELECT detail, actor_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [orgA, TEMPLATE],
    );
    expect(audit.actor_id).toBe(users.owner);
    expect(audit.detail).toMatchObject({ mcpGrant: g.grantId, aiDrafted: true });
    expect(JSON.stringify(audit.detail)).not.toContain('Ưu đãi cuối năm');
  });

  it('makes a template a person can publish, and leaves a person\'s own template as it was marked', async () => {
    const g = await uy('admin');
    const a = await run<{ id: string }>(TEMPLATE, template({ name: 'Mẫu AI 1' }), g);
    const b = await run<{ id: string }>(TEMPLATE, template({ name: 'Mẫu AI 2' }), g);
    expect(a.id).not.toBe(b.id);
    expect(await one(`SELECT created_by, ai_drafted FROM ludy_email.template WHERE org_id = $1 AND id = $2`, [orgA, a.id])).toMatchObject({ created_by: users.admin, ai_drafted: true });
    // A person's own create is still not marked, and publishing the AI's is the person's command: it keeps the mark and gets a version.
    const mine = await exec<{ id: string; aiDrafted: boolean }>(orgA, 'owner', 'email.template.create', { kind: 'campaign', name: 'Mẫu của người', subject: 'Chủ đề', blocks: [{ type: 'text', text: 'x' }] });
    expect(mine.aiDrafted).toBe(false);
    const published = await exec<{ template: { aiDrafted: boolean; publishedVersion: number | null } }>(orgA, 'owner', 'email.template.publish', { id: a.id });
    expect(published.template).toMatchObject({ aiDrafted: true, publishedVersion: 1 });
  });

  it('refuses what is not a marketing template draft: a transactional slot, a smuggled field, a grant without the scope, a member', async () => {
    const g = await uy();
    // The grant has no twin of the person's other template commands.
    for (const [name, input] of [
      ['email.template.create', { kind: 'campaign', ...template() }],
      ['email.template.publish', { id: randomUUID() }],
      ['email.template.update', { id: randomUUID(), ...template() }],
      ['email.template.archive', { id: randomUUID() }],
    ] as const) {
      expect((await refusal(run(name, input, g))).details, name).toMatchObject({ rule: 'mcp_scope' });
    }
    // The strict input refuses a kind, a slot, the AI mark and a state, so a system mail can never be overridden.
    for (const extra of [{ kind: 'transactional', slot: 'kernel.member.invite' }, { slot: 'kernel.member.invite' }, { kind: 'campaign' }, { aiDrafted: false }, { publishedVersion: 1 }]) {
      expect((await refusal(run(TEMPLATE, template(extra), g))).status, JSON.stringify(extra)).toBe(422);
    }
    expect((await refusal(run(TEMPLATE, template(), await grantFor('owner', orgA, ['ludy.read'])))).code).toBe('FORBIDDEN');
    const lapsed = await refusal(run(TEMPLATE, template(), await uy('member')));
    expect([lapsed.status, lapsed.code]).toEqual([401, 'MCP_GRANT_INVALID']);
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.template WHERE org_id = $1 AND kind = 'transactional'`, [orgA])).toMatchObject({ n: 0 });
  });

  it('stops at 50 drafts an AI app made that no person has dealt with, and a person submitting or cancelling one makes room (#6454)', async () => {
    // Its own org: the other tests count the drafts of org A.
    users.capper = await upsertIdentity(dbHandle, { issuer: 'email-mcp-draft', subject: 'capper', email: 'capper@email-mcp-draft.test', name: 'capper' });
    const orgC = (await createOrg(runtime, browser('capper'), 'Org C')).orgId;
    const exec = <T>(command: string, input: unknown) => runtime.execute<T>(command, input, { actor: browser('capper'), orgId: orgC });
    const topicC = (await exec<{ id: string }>('email.topic.create', { name: 'Tin C', preferenceText: 'Nhận tin', isDefault: true })).id;
    const audienceC = (await exec<{ id: string }>('email.audience.create', { kind: 'list', name: 'Khách C', description: 'Danh sách thử' })).id;
    const g = await grantFor('capper', orgC, ['ludy.read', ENGAGE]);
    const mine = (n: number) => draft({ name: `Nháp ${n}`, topicId: topicC, audienceId: audienceC });
    const ids: string[] = [];
    for (let i = 0; i < 50; i += 1) ids.push((await run<{ id: string }>(COMMAND, mine(i), g)).id);
    const over = await refusal(run(COMMAND, mine(50), g));
    expect([over.status, over.code]).toEqual([409, 'CAMPAIGN_AI_DRAFT_LIMIT']);
    expect(await one(`SELECT count(*)::int AS n FROM ludy_email.campaign WHERE org_id = $1`, [orgC])).toMatchObject({ n: 50 });
    // A person's own draft is not counted against the AI's 50, and a person submitting an AI draft frees one place.
    await exec('email.campaign.create', mine(51));
    await exec('email.campaign.submit', { id: ids[0] });
    expect((await run<{ id: string }>(COMMAND, mine(52), g)).id).toBeTruthy();
    expect((await refusal(run(COMMAND, mine(53), g))).code).toBe('CAMPAIGN_AI_DRAFT_LIMIT');
    // Cancelling one frees a place the same way.
    await exec('email.campaign.cancel', { id: ids[1] });
    expect((await run<{ id: string }>(COMMAND, mine(54), g)).id).toBeTruthy();
    expect((await refusal(run(COMMAND, mine(55), g))).code).toBe('CAMPAIGN_AI_DRAFT_LIMIT');
  });
});
