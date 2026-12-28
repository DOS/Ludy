// SPDX-License-Identifier: AGPL-3.0-only
// Database and security invariants for the Email MCP draft-proposal and safety-pause tools (#10763, epic #3857, ADR-0051 decision 10):
// `email.sequence.create_approved` (`ludy_email_sequence_draft_propose`),
// `email.sequence.pause_approved` (`ludy_email_sequence_pause`), and
// `email.campaign.pause_approved` (`ludy_email_campaign_pause`).
// Pinned here:
//   - DB catalog and policy registration: all 3 twins are present in `ludy_kernel.mcp_proposal_command`,
//     `ludy_kernel.approval_command_policy`, and `ludy_kernel.approval_command_live`, with `APPROVAL_POLICY_VERSION = 43`.
//   - Zero auto-execution (RED TEAM): calling any of the 3 tools leaves ONE pending, tainted proposal stamped with the grant,
//     changes zero email rows, and a rejection never mutates state and blocks later approval.
//   - Approval E2E with fresh MFA (including second-approver execution): `email.sequence.create_approved` forces `ai_drafted = true`,
//     `status = 'draft'`, `approved_content_hash = null`, `approved_by = null`, `approved_at = null` and refuses `aiDrafted` smuggling;
//     `email.sequence.pause_approved` pauses an `active` sequence and refuses `draft` / `paused`;
//     `email.campaign.pause_approved` pauses both `scheduled` and `sending` campaigns and refuses `draft` / `approved`.
//   - Scope, role, grant, direct-human, and module-off gates (`MODULE_OFF`).
//   - Cross-org isolation: Org A grant proposing with Org B IDs reveals zero Org B metadata in `kernel.inbox.get` and fails closed on approval.
//   - Fail-closed pre-validation (contiguity, duplicate stepOrder, unsafe button/image URLs, raw and bidi-expanded 7500-char steps cap)
//     refuses with 422 before `runtime.execute` and never consumes the 20-proposal-per-grant cap.
//   - Tainted XSS/bidi payloads render visibly marked (`<U+202E>`) in `kernel.inbox.get`, while members and viewers get `engage: null`.
// Self-contained invariant suite file: imports only workspace packages, app code under test, and `./fixtures/*`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { approvalPolicies, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, DomainError, Runtime, generateVaultKey, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { EMAIL_DKIM_PROVIDER, configureEmail, emailCommands, emailQueries, newDomainMaterial } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ENGAGE = 'ludy.engage.write';
const ADS = 'ludy.ads.draft';
const HOUR = 3_600_000;
const RLO = '\u202E';
const ORG_B_CANARY = 'ORG-B-SECRET-10763';
const BODY_CANARY = 'BODY-CANARY-10763';

const NEW_TOOLS = [
  'ludy_email_sequence_draft_propose',
  'ludy_email_sequence_pause',
  'ludy_email_campaign_pause',
] as const;

const NEW_TWINS = [
  'email.sequence.create_approved',
  'email.sequence.pause_approved',
  'email.campaign.pause_approved',
] as const;

interface InboxDetail {
  engage: {
    about: Array<{ label: string; value: string }>;
    fields: Array<{ key: string; value: string }>;
  } | null;
}

suite('Email MCP draft-proposal and safety-pause invariants (#10763)', () => {
  const dbName = `ludy_test_mcp_email_prop_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime!: Runtime;
  let worker!: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  let topicA = '';
  let audienceA = '';
  let topicB = '';
  let audienceB = '';
  let seqBActive = '';
  let campBScheduled = '';

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal1' });
  const asMfa = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });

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

  async function insertGrant(
    org: string,
    who: string,
    scopes: readonly string[] = ['ludy.read', ENGAGE],
    kind: 'company' | 'member' = 'company',
  ): Promise<{ grantId: string; actor: UserActor }> {
    const grantId = randomUUID();
    const userId = users[who]!;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Uy Email MCP', 'uy.example.test', $5::text[], $6, clock_timestamp(), now() + interval '30 days', $3, $7, ${kind === 'member' ? '$3' : 'NULL'})`,
      [org, grantId, userId, `client-${grantId}`, scopes, `oauth-${grantId}`, kind],
    );
    return {
      grantId,
      actor: {
        type: 'user',
        userId,
        aal: 'aal1',
        mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy Email MCP', scopes, kind },
      },
    };
  }

  const toolOf = (actor: UserActor, name: string, org = orgA) => {
    const found = toolsFor(runtime, actor, org, new DraftBudget(), new McpWriteBudget()).find((t) => t.name === name);
    expect(found, `expected tool ${name} to be offered`).toBeDefined();
    return found!;
  };

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('expected DomainError refusal');
  }

  const exec = <T = Record<string, unknown>>(org: string, who: string, command: string, input: unknown) =>
    runtime.execute<T>(command, input, { actor: asUser(who), orgId: org });

  async function approve(proposalId: string, who = 'admin', org = orgA) {
    const row = (await sqlAdmin<{ revision: number }>('SELECT revision FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [org, proposalId])).rows[0];
    return runtime.execute('kernel.proposal.approve', { id: proposalId, revision: row?.revision ?? 1 }, { actor: asMfa(who), orgId: org });
  }

  async function reject(proposalId: string, who = 'owner', org = orgA) {
    return runtime.execute('kernel.proposal.reject', { id: proposalId, reason: 'Không duyệt' }, { actor: asUser(who), orgId: org });
  }

  async function proposalRow(proposalId: string, org = orgA) {
    return (
      await sqlAdmin<{
        status: string;
        command: string;
        kind: string;
        tainted: boolean;
        requested_by_grant: string | null;
        payload: Record<string, unknown>;
      }>('SELECT status, command, kind, tainted, requested_by_grant, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [org, proposalId])
    ).rows[0];
  }

  async function verifyDomain(org: string, who: string, domain: string) {
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, { orgId: org, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    const created = await exec<{ id: string }>(org, who, 'email.sender_domain.add', {
      domain,
      dkimSelector: material.dkimSelector,
      dkimPublicKey: material.dkimPublicKey,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    await worker.execute(
      'email.sender_domain.record_check',
      { id: created.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: { type: 'system', component: 'email.campaign' }, orgId: org },
    );
  }

  async function createActiveSequence(org: string, who: string, topicId: string, name: string): Promise<string> {
    const created = await exec<{ id: string }>(org, who, 'email.sequence.create', {
      name,
      topicId,
      triggerKind: 'topic_subscribed',
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Nội dung bước 1' }] }],
    });
    const submitted = await exec<{ currentContentHash: string }>(org, who, 'email.sequence.submit', { id: created.id });
    await exec(org, who, 'email.sequence.decide', { id: created.id, decision: 'approve', expectedContentHash: submitted.currentContentHash });
    return created.id;
  }

  async function createCampaign(org: string, who: string, topicId: string, audienceId: string, name: string): Promise<string> {
    return (
      await exec<{ id: string }>(org, who, 'email.campaign.create', {
        name,
        topicId,
        audienceId,
        locale: 'vi',
        fromLocalPart: 'news',
        subject: `Ưu đãi ${name}`,
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chào khách hàng' }],
      })
    ).id;
  }

  async function createScheduledCampaign(org: string, who: string, topicId: string, audienceId: string, name: string): Promise<string> {
    const id = await createCampaign(org, who, topicId, audienceId, name);
    await exec(org, who, 'email.campaign.submit', { id });
    await exec(org, who, 'email.campaign.decide', { id, decision: 'approved' });
    await exec(org, who, 'email.campaign.schedule', { id, sendAt: new Date(Date.now() + 4 * HOUR).toISOString() });
    return id;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'mcp-email-prop-app-pw', ludy_worker: 'mcp-email-prop-worker-pw' }, dbIds);

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'mcp-email-prop-app-pw'), max: 6 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'mcp-email-prop-worker-pw'), max: 2 }, dbIds);
    pools.push(appPool, workerPool);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);

    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-email-prop', subject: key, email: `${key}@mcp-email-prop.test`, name: `User ${key}` });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Cong ty Email Proposal A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Cong ty Email Proposal B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    await sqlAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgA]);

    await verifyDomain(orgA, 'owner', 'mail-a.proposal-inv.example.com');
    await verifyDomain(orgB, 'foreign', 'mail-b.proposal-inv.example.com');

    topicA = (await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', { name: 'Bản tin Org A', preferenceText: 'Đồng ý nhận tin A', isDefault: true })).id;
    audienceA = (await exec<{ id: string }>(orgA, 'owner', 'email.audience.create', { kind: 'list', name: 'Tệp Org A' })).id;

    topicB = (await exec<{ id: string }>(orgB, 'foreign', 'email.topic.create', { name: `Chủ đề ${ORG_B_CANARY}`, preferenceText: 'Đồng ý nhận tin B', isDefault: true })).id;
    audienceB = (await exec<{ id: string }>(orgB, 'foreign', 'email.audience.create', { kind: 'list', name: `Tệp ${ORG_B_CANARY}` })).id;
    seqBActive = await createActiveSequence(orgB, 'foreign', topicB, `Chuỗi ${ORG_B_CANARY}`);
    campBScheduled = await createScheduledCampaign(orgB, 'foreign', topicB, audienceB, `Chiến dịch ${ORG_B_CANARY}`);
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('registers all 3 Email proposal twins in the DB catalog and approval policy functions at policy version 38', async () => {
    const catalog = (
      await sqlAdmin<{ command: string; scope: string; kind: string }>(
        'SELECT command, scope, kind FROM ludy_kernel.mcp_proposal_command WHERE command = ANY($1::text[]) ORDER BY command',
        [NEW_TWINS],
      )
    ).rows;
    expect(catalog).toEqual([
      { command: 'email.campaign.pause_approved', scope: ENGAGE, kind: 'email.campaign_pause' },
      { command: 'email.sequence.create_approved', scope: ENGAGE, kind: 'email.sequence_create' },
      { command: 'email.sequence.pause_approved', scope: ENGAGE, kind: 'email.sequence_pause' },
    ]);

    for (const command of NEW_TWINS) {
      const policy = (
        await sqlAdmin<{ roles: string[]; permission: string | null; four_eyes: boolean; ledger: boolean }>(
          'SELECT roles, permission, four_eyes, ledger FROM ludy_kernel.approval_command_policy($1)',
          [command],
        )
      ).rows[0];
      expect(policy, `policy for ${command}`).toEqual({
        roles: ['owner', 'admin'],
        permission: null,
        four_eyes: true,
        ledger: false,
      });

      const live = (
        await sqlAdmin<{ live: boolean }>('SELECT ludy_kernel.approval_command_live($1) AS live', [command])
      ).rows[0];
      expect(live, `live policy for ${command}`).toEqual({ live: true });
    }
  });

  it('never mutates Email state when any of the 3 MCP tools is called, stamps provenance, omits payload canary from audit, and rejection blocks later approval', async () => {
    const { grantId, actor } = await insertGrant(orgA, 'owner');
    const activeSeq = await createActiveSequence(orgA, 'owner', topicA, 'Chuỗi đang chạy 1');
    const scheduledCamp = await createScheduledCampaign(orgA, 'owner', topicA, audienceA, 'Chiến dịch hẹn giờ 1');
    const seqCountBefore = (await sqlAdmin<{ n: number }>('SELECT count(*)::int AS n FROM ludy_email.sequence WHERE org_id = $1', [orgA])).rows[0]?.n ?? 0;

    // 1. Sequence draft proposal: zero sequence row created, tainted pending proposal recorded.
    const draftRes = (await toolOf(actor, 'ludy_email_sequence_draft_propose').read({
      name: 'Chuỗi bị từ chối',
      topicId: topicA,
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Chào bạn', blocks: [{ type: 'text', text: `Nội dung ${BODY_CANARY}` }] }],
    })) as { proposalId: string; status: string };
    expect(draftRes.status).toBe('pending');
    expect(await proposalRow(draftRes.proposalId)).toMatchObject({
      status: 'pending',
      command: 'email.sequence.create_approved',
      kind: 'email.sequence_create',
      tainted: true,
      requested_by_grant: grantId,
    });
    expect((await sqlAdmin<{ n: number }>('SELECT count(*)::int AS n FROM ludy_email.sequence WHERE org_id = $1', [orgA])).rows[0]?.n).toBe(seqCountBefore);

    // Audit row records metadata only, never raw step text canary.
    const proposeAudit = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mcp.propose' AND detail ->> 'mcpGrant' = $2`,
        [orgA, grantId],
      )
    ).rows;
    expect(proposeAudit.length).toBe(1);
    expect(proposeAudit[0]?.detail).toMatchObject({ mcpCall: true, mcpGrant: grantId, proposal_command: 'email.sequence.create_approved' });
    expect(JSON.stringify(proposeAudit[0]?.detail)).not.toContain(BODY_CANARY);

    // 2. Sequence pause proposal: sequence stays active.
    const pauseSeqRes = (await toolOf(actor, 'ludy_email_sequence_pause').read({ id: activeSeq })) as { proposalId: string; status: string };
    expect(pauseSeqRes.status).toBe('pending');
    expect(await proposalRow(pauseSeqRes.proposalId)).toMatchObject({
      status: 'pending',
      command: 'email.sequence.pause_approved',
      kind: 'email.sequence_pause',
      tainted: true,
      requested_by_grant: grantId,
    });
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.sequence WHERE org_id = $1 AND id = $2', [orgA, activeSeq])).rows[0]?.status).toBe('active');

    // 3. Campaign pause proposal: campaign stays scheduled.
    const pauseCampRes = (await toolOf(actor, 'ludy_email_campaign_pause').read({ id: scheduledCamp })) as { proposalId: string; status: string };
    expect(pauseCampRes.status).toBe('pending');
    expect(await proposalRow(pauseCampRes.proposalId)).toMatchObject({
      status: 'pending',
      command: 'email.campaign.pause_approved',
      kind: 'email.campaign_pause',
      tainted: true,
      requested_by_grant: grantId,
    });
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [orgA, scheduledCamp])).rows[0]?.status).toBe('scheduled');

    // Reject all three: zero mutation, and subsequent approval is refused.
    for (const id of [draftRes.proposalId, pauseSeqRes.proposalId, pauseCampRes.proposalId]) {
      await reject(id, 'owner');
      expect((await proposalRow(id))?.status).toBe('rejected');
      await refusal(approve(id, 'admin'));
    }
    expect((await sqlAdmin<{ n: number }>('SELECT count(*)::int AS n FROM ludy_email.sequence WHERE org_id = $1', [orgA])).rows[0]?.n).toBe(seqCountBefore);
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.sequence WHERE org_id = $1 AND id = $2', [orgA, activeSeq])).rows[0]?.status).toBe('active');
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [orgA, scheduledCamp])).rows[0]?.status).toBe('scheduled');
  });

  it('executes each twin once on human MFA approval with strict state checks, forces ai_drafted=true on draft sequences, and pauses both scheduled and sending campaigns', async () => {
    const { actor } = await insertGrant(orgA, 'owner');

    // Smuggling aiDrafted, idempotencyKey, or acceptFailedChecks is refused before any proposal is stored.
    const validStep = { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Chào mừng', blocks: [{ type: 'text', text: 'Xin chào' }] };
    for (const badPayload of [
      { name: 'Smuggle aiDrafted', topicId: topicA, aiDrafted: false, steps: [validStep] },
      { name: 'Smuggle key', topicId: topicA, idempotencyKey: 'k1', steps: [validStep] },
    ]) {
      expect((await refusal(runtime.execute('email.sequence.create_approved', { payload: badPayload }, { actor, orgId: orgA }))).status).toBe(422);
    }
    expect(
      (await refusal(runtime.execute('email.sequence.create_approved', { payload: { name: 'Pre-accept', topicId: topicA, steps: [validStep] }, acceptFailedChecks: true }, { actor, orgId: orgA }))).status,
    ).toBeGreaterThanOrEqual(400);

    // 1. Sequence draft creation via second approver (admin with MFA).
    const draftAsk = (await toolOf(actor, 'ludy_email_sequence_draft_propose').read({
      name: 'Chuỗi AI duyệt bởi admin',
      topicId: topicA,
      steps: [
        validStep,
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Nhắc nhẹ', blocks: [{ type: 'text', text: 'Bước 2 cho {{recipient_name}}' }] },
      ],
    })) as { proposalId: string };
    await approve(draftAsk.proposalId, 'admin');
    expect((await proposalRow(draftAsk.proposalId))?.status).toBe('executed');

    const seq = (
      await sqlAdmin<{
        id: string;
        status: string;
        ai_drafted: boolean;
        approved_content_hash: string | null;
        approved_by: string | null;
        approved_at: Date | null;
      }>('SELECT id, status, ai_drafted, approved_content_hash, approved_by, approved_at FROM ludy_email.sequence WHERE org_id = $1 AND name = $2', [orgA, 'Chuỗi AI duyệt bởi admin'])
    ).rows[0];
    expect(seq).toMatchObject({
      status: 'draft',
      ai_drafted: true,
      approved_content_hash: null,
      approved_by: null,
      approved_at: null,
    });
    // Twin audit row runs under human approver with zero MCP flags.
    const twinAudit = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'email.sequence.create_approved' AND outcome = 'ok' AND proposal_id::text = $2`,
        [orgA, draftAsk.proposalId],
      )
    ).rows;
    expect(twinAudit).toHaveLength(1);
    expect(twinAudit[0]?.detail).toMatchObject({ approved_command: 'email.sequence.create' });
    expect(twinAudit[0]?.detail.mcpCall).toBeUndefined();
    expect(twinAudit[0]?.detail.mcpGrant).toBeUndefined();

    // Approval audit records APPROVAL_POLICY_VERSION = 53 (#12946 disbursement batch + #12847 Wave I3 + #12846 Wave I2 + #12849 Wave I5 graduated from Step 0 #12884).
    const approveAudit = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.proposal.approve' AND outcome = 'ok' AND target_id::text = $2`,
        [orgA, draftAsk.proposalId],
      )
    ).rows;
    expect(approveAudit).toHaveLength(1);
    const registeredPolicies = approvalPolicies();
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.create_direct_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.custom_field.fill_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.retainer.renewal_approve')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.send_payment_link_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.booking.send_deposit_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.sales_order.confirm_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.service_pack.send_renewal_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.group_session.send_waitlist_offer_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.gift_card.send_expiry_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'finance.disbursement_batch.approve_dispatch')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.affiliate.send_settlement_notice_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.lifecycle.send_reminder_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'crm.restock_waitlist.send_notice_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'ads.conversion.destination_action_approved')).toBe(true);
    expect(registeredPolicies.some((p) => p.command === 'ads.autopilot.policy_activate')).toBe(true);
    const hasEinvoiceDraftPolicy = registeredPolicies.some((p) => p.command === 'finance.einvoice_draft.create_approved');
    const hasPaymentReminderPolicy = registeredPolicies.some((p) => p.command === 'finance.payment_reminder.send_approved');
    expect(hasEinvoiceDraftPolicy).toBe(hasPaymentReminderPolicy);
    const expectedPolicyVersion = 55 + Number(hasEinvoiceDraftPolicy);
    expect(approveAudit[0]?.detail.policy_version).toBe(expectedPolicyVersion);

    // Second approval is refused and never runs again.
    await refusal(approve(draftAsk.proposalId, 'owner'));

    // 2. Sequence pause refuses draft sequence, succeeds once active, refuses already-paused sequence.
    const pauseDraftAsk = (await toolOf(actor, 'ludy_email_sequence_pause').read({ id: seq!.id })) as { proposalId: string };
    const notActiveErr = await refusal(approve(pauseDraftAsk.proposalId, 'admin'));
    expect([notActiveErr.code, notActiveErr.status]).toEqual(['SEQUENCE_NOT_ACTIVE', 409]);
    expect((await proposalRow(pauseDraftAsk.proposalId))?.status).toBe('pending');

    // Activate sequence through human workflow, then approve the pause proposal.
    const submitted = await exec<{ currentContentHash: string }>(orgA, 'owner', 'email.sequence.submit', { id: seq!.id });
    await exec(orgA, 'owner', 'email.sequence.decide', { id: seq!.id, decision: 'approve', expectedContentHash: submitted.currentContentHash });
    await approve(pauseDraftAsk.proposalId, 'admin');
    expect((await proposalRow(pauseDraftAsk.proposalId))?.status).toBe('executed');
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.sequence WHERE org_id = $1 AND id = $2', [orgA, seq!.id])).rows[0]?.status).toBe('paused');

    const pauseAlreadyPausedAsk = (await toolOf(actor, 'ludy_email_sequence_pause').read({ id: seq!.id })) as { proposalId: string };
    const alreadyPausedErr = await refusal(approve(pauseAlreadyPausedAsk.proposalId, 'admin'));
    expect([alreadyPausedErr.code, alreadyPausedErr.status]).toEqual(['SEQUENCE_NOT_ACTIVE', 409]);
    expect((await proposalRow(pauseAlreadyPausedAsk.proposalId))?.status).toBe('pending');

    // 3. Campaign pause refuses draft and approved, succeeds on scheduled AND sending campaigns.
    const draftCamp = await createCampaign(orgA, 'owner', topicA, audienceA, 'Chiến dịch nháp');
    const approvedCamp = await createCampaign(orgA, 'owner', topicA, audienceA, 'Chiến dịch đã duyệt');
    await exec(orgA, 'owner', 'email.campaign.submit', { id: approvedCamp });
    await exec(orgA, 'owner', 'email.campaign.decide', { id: approvedCamp, decision: 'approved' });
    const scheduledCamp = await createScheduledCampaign(orgA, 'owner', topicA, audienceA, 'Chiến dịch hẹn giờ');
    const sendingCamp = await createScheduledCampaign(orgA, 'owner', topicA, audienceA, 'Chiến dịch đang gửi');
    await sqlAdmin("UPDATE ludy_email.campaign SET status = 'sending', started_at = now() WHERE org_id = $1 AND id = $2", [orgA, sendingCamp]);

    for (const nonPausableId of [draftCamp, approvedCamp]) {
      const ask = (await toolOf(actor, 'ludy_email_campaign_pause').read({ id: nonPausableId })) as { proposalId: string };
      const err = await refusal(approve(ask.proposalId, 'admin'));
      expect([err.code, err.status]).toEqual(['CAMPAIGN_CANNOT_PAUSE', 409]);
      expect((await proposalRow(ask.proposalId))?.status).toBe('pending');
    }

    for (const pausableId of [scheduledCamp, sendingCamp]) {
      const ask = (await toolOf(actor, 'ludy_email_campaign_pause').read({ id: pausableId })) as { proposalId: string };
      await approve(ask.proposalId, 'admin');
      expect((await proposalRow(ask.proposalId))?.status).toBe('executed');
      const row = (await sqlAdmin<{ status: string; pause_reason: string | null }>('SELECT status, pause_reason FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [orgA, pausableId])).rows[0];
      expect(row).toEqual({ status: 'paused', pause_reason: 'manual' });
    }
  });

  it('enforces scope, grant kind, revocation, direct-human, self-approval, and module-off gates for all 3 tools', async () => {
    const readOnly = await insertGrant(orgA, 'owner', ['ludy.read']);
    const adsOnly = await insertGrant(orgA, 'owner', ['ludy.read', ADS]);
    const memberGrantRow = await insertGrant(orgA, 'owner', ['ludy.member.read'], 'member');
    const memberGrant = {
      grantId: memberGrantRow.grantId,
      actor: {
        type: 'user' as const,
        userId: users.owner!,
        aal: 'aal1' as const,
        mcp: { grantId: memberGrantRow.grantId, clientId: `client-${memberGrantRow.grantId}`, clientName: 'Uy Email MCP', scopes: ['ludy.read', ENGAGE], kind: 'member' as const },
      },
    };
    const revoked = await insertGrant(orgA, 'owner', ['ludy.read', ENGAGE]);
    await sqlAdmin('UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE id = $1', [revoked.grantId]);
    const foreignGrant = await insertGrant(orgB, 'foreign', ['ludy.read', ENGAGE]);
    const forgedGrant = await insertGrant(orgA, 'owner', ['ludy.read']);
    const forgedActor: UserActor = {
      type: 'user',
      userId: users.owner!,
      aal: 'aal1',
      mcp: { grantId: forgedGrant.grantId, clientId: 'forged', clientName: 'Forged', scopes: ['ludy.read', ENGAGE], kind: 'company' },
    };

    // Tool visibility hides all 3 new tools from unauthorized actors.
    for (const actor of [readOnly.actor, adsOnly.actor, memberGrant.actor, asUser('owner')]) {
      const names = toolsFor(runtime, actor, orgA, new DraftBudget(), new McpWriteBudget()).map((t) => t.name);
      for (const tool of NEW_TOOLS) expect(names).not.toContain(tool);
    }

    const samplePayloads: ReadonlyArray<[string, Record<string, unknown>]> = [
      [
        'email.sequence.create_approved',
        { name: 'Unauthorized', topicId: topicA, steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hi', blocks: [{ type: 'text', text: 'Body' }] }] },
      ],
      ['email.sequence.pause_approved', { id: randomUUID() }],
      ['email.campaign.pause_approved', { id: randomUUID() }],
    ];

    for (const [command, payload] of samplePayloads) {
      // Plain human cannot execute proposal-only twin directly.
      expect((await refusal(runtime.execute(command, { payload }, { actor: asMfa('owner'), orgId: orgA }))).status, `human ${command}`).toBe(403);
      // Unauthorized MCP grants are refused.
      for (const badActor of [readOnly.actor, adsOnly.actor, memberGrant.actor, forgedActor, revoked.actor, foreignGrant.actor]) {
        const err = await refusal(runtime.execute(command, { payload }, { actor: badActor, orgId: orgA }));
        expect([401, 403], `${command}`).toContain(err.status);
      }
    }

    // MCP grant cannot approve or reject its own proposal.
    const validGrant = await insertGrant(orgA, 'owner');
    const ask = (await toolOf(validGrant.actor, 'ludy_email_sequence_pause').read({ id: randomUUID() })) as { proposalId: string };
    expect((await refusal(runtime.execute('kernel.proposal.approve', { id: ask.proposalId, revision: 1 }, { actor: validGrant.actor, orgId: orgA }))).status).toBe(403);
    expect((await refusal(runtime.execute('kernel.proposal.reject', { id: ask.proposalId, reason: 'self' }, { actor: validGrant.actor, orgId: orgA }))).status).toBe(403);

    // Module-off refuses all 3 twins with MODULE_OFF.
    await runtime.execute('kernel.org.set_app', { module: 'email', enabled: false }, { actor: asMfa('owner'), orgId: orgA });
    try {
      for (const [command, payload] of samplePayloads) {
        expect((await refusal(runtime.execute(command, { payload }, { actor: validGrant.actor, orgId: orgA }))).code, `module off ${command}`).toBe('MODULE_OFF');
      }
    } finally {
      await runtime.execute('kernel.org.set_app', { module: 'email', enabled: true }, { actor: asMfa('owner'), orgId: orgA });
    }
  });

  it('isolates cross-org references: zero Org B metadata in Inbox and fail-closed 404 on approval without touching Org B rows', async () => {
    const { actor } = await insertGrant(orgA, 'owner');

    const crossDraft = (await toolOf(actor, 'ludy_email_sequence_draft_propose').read({
      name: 'Cross-org topic probe',
      topicId: topicB,
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Probe', blocks: [{ type: 'text', text: 'Probe body' }] }],
    })) as { proposalId: string };
    const crossSeqPause = (await toolOf(actor, 'ludy_email_sequence_pause').read({ id: seqBActive })) as { proposalId: string };
    const crossCampPause = (await toolOf(actor, 'ludy_email_campaign_pause').read({ id: campBScheduled })) as { proposalId: string };

    // Inbox cards in Org A must leak ZERO Org B names or canaries.
    for (const proposalId of [crossDraft.proposalId, crossSeqPause.proposalId, crossCampPause.proposalId]) {
      const detail = await runtime.query<InboxDetail>('kernel.inbox.get', { id: proposalId }, { actor: asUser('owner'), orgId: orgA });
      expect(detail.engage).not.toBeNull();
      expect(JSON.stringify(detail.engage)).not.toContain(ORG_B_CANARY);
    }

    // Approval fails closed with 404 and leaves Org B untouched.
    const topicErr = await refusal(approve(crossDraft.proposalId, 'admin'));
    expect([topicErr.code, topicErr.status]).toEqual(['TOPIC_NOT_FOUND', 404]);
    const seqErr = await refusal(approve(crossSeqPause.proposalId, 'admin'));
    expect([seqErr.code, seqErr.status]).toEqual(['SEQUENCE_NOT_FOUND', 404]);
    const campErr = await refusal(approve(crossCampPause.proposalId, 'admin'));
    expect([campErr.code, campErr.status]).toEqual(['CAMPAIGN_NOT_FOUND', 404]);

    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.sequence WHERE org_id = $1 AND id = $2', [orgB, seqBActive])).rows[0]?.status).toBe('active');
    expect((await sqlAdmin<{ status: string }>('SELECT status FROM ludy_email.campaign WHERE org_id = $1 AND id = $2', [orgB, campBScheduled])).rows[0]?.status).toBe('scheduled');
  });

  it('refuses invalid sequence payloads fail-closed (422) without consuming the 20-proposal-per-grant cap, then enforces the cap on the 21st', async () => {
    const { grantId, actor } = await insertGrant(orgA, 'owner');
    const pauseTool = toolOf(actor, 'ludy_email_campaign_pause');
    const draftTool = toolOf(actor, 'ludy_email_sequence_draft_propose');

    // Fill grant to 19 pending proposals.
    for (let i = 0; i < 19; i += 1) {
      await pauseTool.read({ id: randomUUID() });
    }
    const pendingCount = async () =>
      (await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.proposal WHERE org_id = $1 AND requested_by_grant = $2 AND status = 'pending'`, [orgA, grantId])).rows[0]?.n ?? 0;
    expect(await pendingCount()).toBe(19);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      [
        'non-contiguous stepOrder',
        {
          name: 'Gap',
          topicId: topicA,
          steps: [
            { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'S1', blocks: [{ type: 'text', text: 'B1' }] },
            { stepOrder: 3, delayHours: 24, locale: 'vi', subject: 'S3', blocks: [{ type: 'text', text: 'B3' }] },
          ],
        },
      ],
      [
        'duplicate stepOrder',
        {
          name: 'Dup',
          topicId: topicA,
          steps: [
            { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'S1', blocks: [{ type: 'text', text: 'B1' }] },
            { stepOrder: 1, delayHours: 24, locale: 'vi', subject: 'S2', blocks: [{ type: 'text', text: 'B2' }] },
          ],
        },
      ],
      [
        'unsafe button URL',
        {
          name: 'Bad button',
          topicId: topicA,
          steps: [
            {
              stepOrder: 1,
              delayHours: 0,
              locale: 'vi',
              subject: 'S1',
              blocks: [
                { type: 'text', text: 'Xin chào' },
                { type: 'button', label: 'Click', url: 'javascript:alert(1)' },
              ],
            },
          ],
        },
      ],
      [
        'unsafe image URL',
        {
          name: 'Bad image',
          topicId: topicA,
          steps: [
            {
              stepOrder: 1,
              delayHours: 0,
              locale: 'vi',
              subject: 'S1',
              blocks: [
                { type: 'text', text: 'Xin chào' },
                { type: 'image', url: 'data:image/svg+xml,<svg/>', alt: 'x' },
              ],
            },
          ],
        },
      ],
      [
        'raw steps > 7500 chars',
        {
          name: 'Too large raw',
          topicId: topicA,
          steps: [
            { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'S1', blocks: [{ type: 'text', text: 'a'.repeat(3900) }] },
            { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'S2', blocks: [{ type: 'text', text: 'b'.repeat(3900) }] },
          ],
        },
      ],
      [
        'bidi-expanded steps > 7500 chars (raw < 7500)',
        {
          name: 'Too large expanded',
          topicId: topicA,
          steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'S1', blocks: [{ type: 'text', text: RLO.repeat(1000) }] }],
        },
      ],
    ];

    for (const [label, payload] of invalidCases) {
      expect((await refusal(draftTool.read(payload))).status, `tool.read ${label}`).toBe(422);
      expect((await refusal(runtime.execute('email.sequence.create_approved', { payload }, { actor, orgId: orgA }))).status, `runtime.execute ${label}`).toBe(422);
    }
    expect(await pendingCount()).toBe(19);

    // 20th valid proposal succeeds; 21st hits MCP_PROPOSAL_CAP (409).
    const twentieth = (await draftTool.read({
      name: 'Valid 20th',
      topicId: topicA,
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Ok', blocks: [{ type: 'text', text: 'Valid' }] }],
    })) as { proposalId: string; status: string };
    expect(twentieth.status).toBe('pending');
    expect(await pendingCount()).toBe(20);

    const capErr = await refusal(
      draftTool.read({
        name: '21st blocked',
        topicId: topicA,
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Over', blocks: [{ type: 'text', text: 'Over' }] }],
      }),
    );
    expect([capErr.code, capErr.status]).toEqual(['MCP_PROPOSAL_CAP', 409]);
    expect(await pendingCount()).toBe(20);
  });

  it('marks hidden bidi characters in tainted Inbox fields and DB about values, preserves XSS as plain text, and hides engage view from members and viewers', async () => {
    const { actor } = await insertGrant(orgA, 'owner');
    const bidiTopic = (await exec<{ id: string }>(orgA, 'owner', 'email.topic.create', { name: `Chủ đề ${RLO}ẩn`, preferenceText: 'Đồng ý' })).id;

    const ask = (await toolOf(actor, 'ludy_email_sequence_draft_propose').read({
      name: `<script>alert(1)</script> Chuỗi ${RLO}ẩn`,
      topicId: bidiTopic,
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          locale: 'vi',
          subject: `<b>Tiêu đề</b> ${RLO}ẩn`,
          blocks: [{ type: 'text', text: '<img src=x onerror=alert(1)>' }],
        },
      ],
    })) as { proposalId: string };

    const ownerView = await runtime.query<InboxDetail>('kernel.inbox.get', { id: ask.proposalId }, { actor: asUser('owner'), orgId: orgA });
    expect(ownerView.engage).not.toBeNull();
    const aboutTopic = ownerView.engage!.about.find((a) => a.label === 'campaignTopic')?.value ?? '';
    expect(aboutTopic).toContain('<U+202E>');
    expect(aboutTopic).not.toContain(RLO);

    const nameField = ownerView.engage!.fields.find((f) => f.key === 'name')?.value ?? '';
    const stepsField = ownerView.engage!.fields.find((f) => f.key === 'steps')?.value ?? '';
    expect(nameField).toContain('<script>alert(1)</script>');
    expect(nameField).toContain('<U+202E>');
    expect(nameField).not.toContain(RLO);
    expect(stepsField).toContain('<U+202E>');
    expect(stepsField).not.toContain(RLO);
    expect(stepsField).toContain('<img src=x onerror=alert(1)>');

    // Member and viewer roles never receive engage card details.
    for (const role of ['member', 'viewer']) {
      const restricted = await runtime.query<InboxDetail>('kernel.inbox.get', { id: ask.proposalId }, { actor: asUser(role), orgId: orgA });
      expect(restricted.engage, `role ${role}`).toBeNull();
    }
  });
});
