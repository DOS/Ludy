// SPDX-License-Identifier: AGPL-3.0-only
// Integration and security tests for per-rep writing style memory, MCP style read, and bundle feedback signals (#9314):
//   - Zero-config defaults on crm.rep_style.get; user-scoped crm.rep_style.set with cross-user & cross-org isolation
//   - Direct SQL RLS isolation: member cannot read/update/delete another member's profile; SQL CHECK refuses arbitrary PII in style_hints
//   - Bounded edit-delta capture on crm.dy_bundle.approve when rep edits reply draft (zero customer PII stored)
//   - External MCP ludy_rep_style_get (crm.mcp.rep_style_get): company ludy.engage.write only, tainted: true, refusals
//   - engage.proposal_decided outbox event (kernel.proposal.decided) on MCP bundle approve, dismiss, and expire (never builtin)
//   - PDPL personal_data.find / personal_data.erase on default_sign_off (with shortNumber guard) and org_purge cleanup
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROPOSAL_DECIDED_EVENT,
  type DyBundleApproveOutput,
  type PipelineStage,
  type RepStyleProfile,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('per-rep writing style memory, MCP style read, and bundle decision feedback (#9314)', () => {
  const dbName = `ludy_test_rep_style_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  async function createGrant(
    orgId: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[],
  ): Promise<UserActor> {
    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test Sales App', 'sales.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [orgId, grantId, userId, `client-${grantId}`, scopes, `oauth-${grantId}`, kind, kind === 'member' ? userId : null],
    );
    return {
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test Sales App', scopes, kind },
    };
  }

  async function expectRefusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('Expected DomainError refusal');
  }

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA1 = '';
  let memberA2 = '';
  let ownerB = '';
  let stageA = '';
  let partyA = '';
  let dealA = '';
  let convA = '';
  let msgA = '';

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

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = roleUrl('ludy_app', 'test-app-pw');
    const appPool = createPool({ connectionString: appUrl, max: 6 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const reg = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...crmQueries],
    };
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(reg);

    ownerA = await upsertIdentity(appDb, { issuer: 'rep-style', subject: 'ownerA', email: 'owner-a@rep.test', name: 'Owner A' });
    memberA1 = await upsertIdentity(appDb, { issuer: 'rep-style', subject: 'memberA1', email: 'rep1@rep.test', name: 'Rep One' });
    memberA2 = await upsertIdentity(appDb, { issuer: 'rep-style', subject: 'memberA2', email: 'rep2@rep.test', name: 'Rep Two' });
    ownerB = await upsertIdentity(appDb, { issuer: 'rep-style', subject: 'ownerB', email: 'owner-b@rep.test', name: 'Owner B' });

    orgA = (await createOrg(rt, asUser(ownerA), 'Org Style A')).orgId;
    orgB = (await createOrg(rt, asUser(ownerB), 'Org Style B')).orgId;
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgA, memberA1, memberA2],
    );
    await rows(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)`,
      [orgA, memberA1, ownerA],
    );
    await rows(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(ownerA), orgId: orgA });
    stageA = stages.find((s) => s.kind === 'open')!.id;

    partyA = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Khach Test', 'khach@example.com', '0901234567')`,
      [orgA, partyA],
    );

    const chanId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'email', 'sales@org-a.test', 'Sales Email', 'active', $3)`,
      [orgA, chanId, ownerA],
    );
    await rows(
      `INSERT INTO ludy_kernel.channel_access (org_id, channel_connection_id, user_id, created_by)
       VALUES ($1, $2, $3, $4)`,
      [orgA, chanId, memberA1, ownerA],
    );
    const identId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'email', 'khach@example.com', 'Khach Test', $3)`,
      [orgA, identId, partyA],
    );
    convA = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'email', 'thread-1', $4, $5, false, 'pending', 1, now(), now())`,
      [orgA, convA, chanId, identId, partyA],
    );
    msgA = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, sender_verified, tainted)
       VALUES ($1, $2, $3, $4, 'email', 1, 'in', now() - interval '5 minutes', now() - interval '5 minutes', 'contact', 'Chao shop, cho minh xin bao gia chi tiet nhe.', true, true)`,
      [orgA, msgA, convA, chanId],
    );
    dealA = randomUUID();
    await rows(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, owner_user_id, created_by, source_conversation_id)
       VALUES ($1, $2, $3, 'Goi dich vu A', $4, 'V', $5, $6, $7)`,
      [orgA, dealA, partyA, stageA, memberA1, ownerA, convA],
    );
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('returns zero-config defaults, saves user-scoped style preferences, and enforces cross-user & cross-org RLS isolation', async () => {
    const initial = await rt.query<RepStyleProfile>('crm.rep_style.get', {}, { actor: asUser(memberA1), orgId: orgA });
    expect(initial).toEqual({
      salutation: 'auto',
      lengthPref: 'balanced',
      defaultSignOff: null,
      styleHints: [],
      updatedAt: null,
    });

    const saved = await rt.execute<RepStyleProfile>(
      'crm.rep_style.set',
      { salutation: 'anh_chi', lengthPref: 'short', defaultSignOff: 'Trân trọng, Minh Sales' },
      { actor: asUser(memberA1), orgId: orgA },
    );
    expect(saved.salutation).toBe('anh_chi');
    expect(saved.lengthPref).toBe('short');
    expect(saved.defaultSignOff).toBe('Trân trọng, Minh Sales');
    expect(saved.styleHints).toEqual([]);
    expect(saved.updatedAt).not.toBeNull();

    // Another rep in the same org still sees their own defaults and cannot see memberA1 via direct SQL.
    const otherProfile = await rt.query<RepStyleProfile>('crm.rep_style.get', {}, { actor: asUser(memberA2), orgId: orgA });
    expect(otherProfile.salutation).toBe('auto');
    expect(otherProfile.defaultSignOff).toBeNull();

    const appClient = new pg.Client({ connectionString: appUrl });
    await appClient.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, memberA2, orgA);
      const seenByMember2 = await appClient.query(`SELECT user_id FROM ludy_crm.rep_style_profile`);
      expect(seenByMember2.rows).toEqual([]);
      const updatedByMember2 = await appClient.query(
        `UPDATE ludy_crm.rep_style_profile SET salutation = 'ban' WHERE org_id = $1::uuid AND user_id = $2::uuid`,
        [orgA, memberA1],
      );
      expect(updatedByMember2.rowCount).toBe(0);
      await expect(
        appClient.query(
          `INSERT INTO ludy_crm.rep_style_profile (org_id, user_id, salutation) VALUES ($1::uuid, $2::uuid, 'ban')`,
          [orgA, memberA1],
        ),
      ).rejects.toThrow();
      await appClient.query('ROLLBACK');

      // Org B cannot see or touch Org A rows.
      await appClient.query('BEGIN');
      await enterUser(appClient, ownerB, orgB);
      const seenByOrgB = await appClient.query(`SELECT user_id FROM ludy_crm.rep_style_profile`);
      expect(seenByOrgB.rows).toEqual([]);
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.end();
    }

    // SQL CHECK refuses raw customer text / PII inside style_hints.
    await expect(
      rows(`UPDATE ludy_crm.rep_style_profile SET style_hints = ARRAY['Nguyen Van A 0909123456']::text[] WHERE org_id = $1 AND user_id = $2`, [
        orgA,
        memberA1,
      ]),
    ).rejects.toThrow();
  });

  it('captures closed-vocabulary non-PII style hints on edited bundle approve, emits engage.proposal_decided, and exposes updated style via ludy_rep_style_get', async () => {
    const engageGrant = await createGrant(orgA, ownerA, 'company', ['ludy.read', 'ludy.engage.write']);
    const readOnlyGrant = await createGrant(orgA, ownerA, 'company', ['ludy.read']);
    const memberGrant = await createGrant(orgA, memberA1, 'member', ['ludy.read']);

    // 1. MCP ludy_rep_style_get reads memberA1's non-PII style profile under company ludy.engage.write, refuses weaker grants.
    const mcpStyle = await rt.query<{
      userId: string;
      salutation: string;
      lengthPref: string;
      defaultSignOff: string | null;
      styleHints: string[];
      tainted: true;
    }>('crm.mcp.rep_style_get', { userId: memberA1 }, { actor: engageGrant, orgId: orgA });
    expect(mcpStyle).toEqual({
      userId: memberA1,
      salutation: 'anh_chi',
      lengthPref: 'short',
      defaultSignOff: 'Trân trọng, Minh Sales',
      styleHints: [],
      tainted: true,
    });

    expect((await expectRefusal(rt.query('crm.mcp.rep_style_get', {}, { actor: readOnlyGrant, orgId: orgA }))).code).toBe('FORBIDDEN');
    expect((await expectRefusal(rt.query('crm.mcp.rep_style_get', {}, { actor: memberGrant, orgId: orgA }))).code).toBe('FORBIDDEN');
    expect((await expectRefusal(rt.query('crm.mcp.rep_style_get', {}, { actor: asUser(ownerA), orgId: orgA }))).code).toBe('FORBIDDEN');
    expect((await expectRefusal(rt.query('crm.mcp.rep_style_get', { userId: ownerB }, { actor: engageGrant, orgId: orgA }))).code).toBe('MEMBER_NOT_FOUND');

    // 2. Stage an MCP Dy Action Bundle via crm.mcp.dy_bundle_stage.
    const convCtx = await rt.query<{ sourceSnapshotToken: string }>(
      'kernel.mcp.conversation_context',
      { conversationId: convA },
      { actor: engageGrant, orgId: orgA },
    );
    const staged = await rt.execute<{ id: string; created: boolean }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealA,
        conversationId: convA,
        sourceKind: 'deal_inbound',
        sourceId: msgA,
        sourceSnapshotToken: convCtx.sourceSnapshotToken,
        idempotencyKey: `mcp-feedback-approve-${randomUUID()}`,
        replyDraft: {
          subject: null,
          body: 'Chào anh/chị,\n\nCảm ơn anh/chị đã quan tâm tới gói dịch vụ của bên mình. Bên mình xin gửi lại thông tin chi tiết để anh/chị tiện theo dõi và phản hồi nhé.\n\nTrân trọng.',
          conversationId: convA,
        },
      },
      { actor: engageGrant, orgId: orgA },
    );
    expect(staged.created).toBe(true);

    // 3. Rep edits reply draft (embedding customer PII) and approves -> closed-vocabulary hints captured, zero PII saved!
    const approved = await rt.execute<DyBundleApproveOutput>(
      'crm.dy_bundle.approve',
      {
        bundleId: staged.id,
        edits: {
          replyDraft: {
            subject: null,
            body: 'Cảm ơn bạn Trần Văn Khách (0912345678, bi-mat@example.com).\n- Báo giá gửi kèm\n- Hẹn gọi lại lúc 15h nhé?',
            conversationId: convA,
          },
        },
      },
      { actor: asUser(memberA1), orgId: orgA },
    );
    expect(approved.bundle.editedBeforeApprove).toBe(true);
    expect(approved.replyDraft?.body).toContain('Trần Văn Khách');

    const updatedStyle = await rt.query<RepStyleProfile>('crm.rep_style.get', {}, { actor: asUser(memberA1), orgId: orgA });
    expect(updatedStyle.styleHints.length).toBeGreaterThan(0);
    expect(updatedStyle.styleHints).toContain('prefer_salutation_ban');
    expect(updatedStyle.styleHints).toContain('prefer_bullet_points');
    expect(JSON.stringify(updatedStyle.styleHints)).not.toContain('0912345678');
    expect(JSON.stringify(updatedStyle.styleHints)).not.toContain('bi-mat@example.com');

    // 4. Outbox carries kernel.proposal.decided for the MCP grant with outcome='approved' (zero PII).
    const decidedEvents = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 AND payload ->> 'proposalId' = $3`,
      [orgA, PROPOSAL_DECIDED_EVENT, staged.id],
    );
    expect(decidedEvents).toHaveLength(1);
    expect(decidedEvents[0]!.payload).toMatchObject({
      proposalId: staged.id,
      grantId: engageGrant.mcp!.grantId,
      outcome: 'approved',
    });

    // 5. ludy_rep_style_get reflects the updated closed-vocabulary hints (zero customer PII).
    const mcpUpdatedStyle = await rt.query<{
      userId: string;
      styleHints: string[];
      tainted: true;
    }>('crm.mcp.rep_style_get', { userId: memberA1 }, { actor: engageGrant, orgId: orgA });
    expect(mcpUpdatedStyle.styleHints).toContain('prefer_salutation_ban');
    expect(mcpUpdatedStyle.styleHints).toContain('prefer_bullet_points');
    expect(JSON.stringify(mcpUpdatedStyle)).not.toContain('0912345678');
    expect(JSON.stringify(mcpUpdatedStyle)).not.toContain('bi-mat@example.com');

    // 6. Dismissing an MCP bundle emits kernel.proposal.decided with outcome='rejected'.
    const stagedDismiss = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealA,
        conversationId: convA,
        sourceKind: 'deal_inbound',
        sourceId: msgA,
        sourceSnapshotToken: convCtx.sourceSnapshotToken,
        idempotencyKey: `mcp-feedback-dismiss-${randomUUID()}`,
        dealNote: { summary: 'Ghi chu thu nghiem', nextStep: null, dueOn: null },
      },
      { actor: engageGrant, orgId: orgA },
    );
    await rt.execute('crm.dy_bundle.dismiss', { bundleId: stagedDismiss.id }, { actor: asUser(memberA1), orgId: orgA });
    const dismissEvents = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 AND payload ->> 'proposalId' = $3`,
      [orgA, PROPOSAL_DECIDED_EVENT, stagedDismiss.id],
    );
    expect(dismissEvents).toHaveLength(1);
    expect(dismissEvents[0]!.payload).toMatchObject({ outcome: 'rejected', grantId: engageGrant.mcp!.grantId });

    // 7. Expiring an MCP bundle emits kernel.proposal.decided with outcome='expired'.
    const stagedExpire = await rt.execute<{ id: string }>(
      'crm.mcp.dy_bundle_stage',
      {
        dealId: dealA,
        conversationId: convA,
        sourceKind: 'deal_inbound',
        sourceId: msgA,
        sourceSnapshotToken: convCtx.sourceSnapshotToken,
        idempotencyKey: `mcp-feedback-expire-${randomUUID()}`,
        dealNote: { summary: 'Ghi chu sap het han', nextStep: null, dueOn: null },
      },
      { actor: engageGrant, orgId: orgA },
    );
    await rows(`UPDATE ludy_crm.dy_action_bundle SET expires_at = now() - interval '1 hour' WHERE org_id = $1 AND id = $2`, [
      orgA,
      stagedExpire.id,
    ]);
    await worker.execute('crm.dy_bundle.expire', {}, { actor: { type: 'system', component: 'test.expire' }, orgId: orgA });
    const expireEvents = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 AND payload ->> 'proposalId' = $3`,
      [orgA, PROPOSAL_DECIDED_EVENT, stagedExpire.id],
    );
    expect(expireEvents).toHaveLength(1);
    expect(expireEvents[0]!.payload).toMatchObject({ outcome: 'expired', grantId: engageGrant.mcp!.grantId });
  });

  it('covers rep_style_profile.default_sign_off in PDPL personal_data.find/erase (with shortNumber guard) and org_purge', async () => {
    await rt.execute<RepStyleProfile>(
      'crm.rep_style.set',
      { salutation: 'auto', lengthPref: 'balanced', defaultSignOff: 'Minh Sales - 0987654321 - ext 123456' },
      { actor: asUser(memberA2), orgId: orgA },
    );

    // Short-number guard: erasing a short number (< 7 digits) must NOT wipe free-text default_sign_off.
    const shortErase = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '123456' },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(shortErase.erased.some((e) => e.column === 'ludy_crm.rep_style_profile.default_sign_off')).toBe(false);
    const afterShort = await rt.query<RepStyleProfile>('crm.rep_style.get', {}, { actor: asUser(memberA2), orgId: orgA });
    expect(afterShort.defaultSignOff).toBe('Minh Sales - 0987654321 - ext 123456');

    const found = await rt.execute<{ matches: Array<{ column: string }> }>(
      'kernel.personal_data.find',
      { value: '0987654321' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.rep_style_profile.default_sign_off')).toBe(true);

    const erased = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '0987654321' },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.rep_style_profile.default_sign_off' && e.rows >= 1)).toBe(true);

    const afterErase = await rt.query<RepStyleProfile>('crm.rep_style.get', {}, { actor: asUser(memberA2), orgId: orgA });
    expect(afterErase.defaultSignOff).toBeNull();

    // org_purge deletes ludy_crm.rep_style_profile cleanly.
    const purgeOrg = (await createOrg(rt, asUser(ownerB), 'Org Purge Style')).orgId;
    await rt.execute(
      'crm.rep_style.set',
      { salutation: 'ban', lengthPref: 'detailed', defaultSignOff: 'Team B' },
      { actor: asUser(ownerB), orgId: purgeOrg },
    );
    const dayMs = 86_400_000;
    const cAdmin = new pg.Client({ connectionString: adminUrl });
    await cAdmin.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrg]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          purgeOrg,
          new Date(Date.now() - 36 * dayMs),
          ownerB,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await cAdmin.query('COMMIT');
    } finally {
      await cAdmin.end();
    }
    const wc = new pg.Client({ connectionString: appUrl.replace('ludy_app:test-app-pw', 'ludy_worker:test-worker-pw') });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [purgeOrg]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      await wc.query('COMMIT');
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_crm.rep_style_profile']).toBe(1);
    } finally {
      await wc.end();
    }
  });
});
