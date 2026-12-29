// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Vy Workspace v2 Slice 4 (#13588, Refs #13271):
// topic channels CRUD, thread assignment, vy.activity.list channelId filtering, and vy.outputs.list
// (attachments + proposal drafts, AI-off support, zero cross-member leakage).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerThreadView,
} from '@ludy/kernel';
import type {
  VyActivityListResult,
  VyChannelAssignThreadResult,
  VyChannelListResult,
  VyChannelView,
  VyOutputsListResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Vy Workspace v2 Slice 4 channels, activity channelId filter, and Outputs/Files tab (#13588)', () => {
  const dbName = `ludy_test_vy_ch_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;

  let orgId = '';
  let ownerId = '';
  let peerId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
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

    dbIds = await admin((c) => resolveDbIdentifiers(c));
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';

    const pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'test-iss',
      subject: randomUUID(),
      email: 'owner@vy-ch-flow.test',
      name: 'Owner',
    });
    peerId = await upsertIdentity(db, {
      issuer: 'test-iss',
      subject: randomUUID(),
      email: 'peer@vy-ch-flow.test',
      name: 'Peer',
    });

    orgId = (await createOrg(rt, asUser(ownerId), 'Vy Channel Flow Org')).orgId;
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, peerId]),
    );
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('creates, renames, assigns threads, lists with thread counts, and archives a channel without auditing channel name', async () => {
    const secretChannelName = 'Chốt sổ T12 bí mật';
    const created = await rt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: secretChannelName, scopeApp: 'finance' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(created.name).toBe(secretChannelName);
    expect(created.scopeApp).toBe('finance');
    expect(created.threadCount).toBe(0);
    expect(created.archivedAt).toBeNull();

    const thread1 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-${randomUUID()}`,
        title: 'Hỏi về thuế GTGT',
        channelId: created.id,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(thread1.channelId).toBe(created.id);

    const thread2 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-${randomUUID()}`,
        title: 'Luồng chung',
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(thread2.channelId).toBeNull();

    const assigned = await rt.execute<VyChannelAssignThreadResult>(
      'kernel.vy.channel.assign_thread',
      { threadId: thread2.id, channelId: created.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(assigned).toEqual({ threadId: thread2.id, channelId: created.id });

    // Filter threads by channelId.
    const listedThreads = await rt.query<{ threads: CoworkerThreadView[] }>(
      'kernel.coworker.thread.list',
      { coworkerKey: 'gm', channelId: created.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(listedThreads.threads.map((t) => t.id).sort()).toEqual([thread1.id, thread2.id].sort());

    // Rename channel & verify threadCount.
    const renamed = await rt.execute<VyChannelView>(
      'kernel.vy.channel.update',
      { channelId: created.id, name: 'Chốt sổ Q4' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(renamed.name).toBe('Chốt sổ Q4');
    expect(renamed.threadCount).toBe(2);

    // Privacy check: audit_event must never contain the channel name.
    const audits = await admin((c) =>
      c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command LIKE 'kernel.vy.channel.%'`,
        [orgId],
      ),
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(3);
    for (const row of audits.rows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain(secretChannelName);
      expect(serialized).not.toContain('Chốt sổ Q4');
    }

    // Archive hides channel from default list, but includeArchived shows it.
    const archived = await rt.execute<VyChannelView>(
      'kernel.vy.channel.archive',
      { channelId: created.id },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    expect(archived.archivedAt).not.toBeNull();

    const activeList = await rt.query<VyChannelListResult>('kernel.vy.channel.list', {}, { actor: asUser(ownerId), orgId });
    expect(activeList.channels.some((c) => c.id === created.id)).toBe(false);

    const allList = await rt.query<VyChannelListResult>(
      'kernel.vy.channel.list',
      { includeArchived: true },
      { actor: asUser(ownerId), orgId },
    );
    expect(allList.channels.some((c) => c.id === created.id)).toBe(true);
  });

  it('filters vy.activity.list by channelId and lists attachments and non-AI drafts in vy.outputs.list with zero cross-member leakage', async () => {
    const finChannel = await rt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Kế toán tháng này', scopeApp: 'finance' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const crmChannel = await rt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Bán hàng', scopeApp: 'crm' },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    const taskInFin = (
      await rt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Kiểm tra công nợ nhà cung cấp', assigneePositionId: null },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).taskId;

    const taskOutside = (
      await rt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Việc ngoài kênh tài chính', assigneePositionId: null },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).taskId;

    const finThread = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-fin-${randomUUID()}`,
        title: 'Luồng công nợ',
        taskId: taskInFin,
        channelId: finChannel.id,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    // Peer creates their own thread + attachment to verify zero cross-member leakage in Outputs.
    const peerThread = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-peer-${randomUUID()}`,
        title: 'Luồng riêng của Peer',
      },
      { actor: asUser(peerId), orgId, idempotencyKey: randomUUID() },
    );

    const shaOwner = 'a'.repeat(64);
    const shaPeer = 'b'.repeat(64);
    await rt.execute(
      'kernel.coworker.attachment.create',
      {
        threadId: finThread.id,
        storageKey: `coworker/${orgId}/${shaOwner}`,
        generation: '1',
        sha256: shaOwner,
        filename: 'hoa-don-thang-12.pdf',
        contentType: 'application/pdf',
        sizeBytes: 2048,
        extractionKind: 'pdf_text',
        extractionStatus: 'ready',
        extractedText: 'Hóa đơn GTGT tháng 12',
        extractedMeta: { originalCharCount: 20, truncated: false },
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.coworker.attachment.create',
      {
        threadId: peerThread.id,
        storageKey: `coworker/${orgId}/${shaPeer}`,
        generation: '1',
        sha256: shaPeer,
        filename: 'peer-secret-file.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        extractionKind: 'pdf_text',
        extractionStatus: 'ready',
        extractedText: 'Peer private text',
        extractedMeta: { originalCharCount: 17, truncated: false },
      },
      { actor: asUser(peerId), orgId, idempotencyKey: randomUUID() },
    );

    // Seed two proposals: one non-AI tainted finance proposal (tainted=true, no AI actor) and one AI-authored CRM proposal
    // (linked to a real seeded agent + ai_run + source_task_id per proposal_agent_chain, plus an emoji-heavy >300 UTF-16 unit title).
    let finProposalId = '';
    let crmProposalId = '';
    const aiAgentId = randomUUID();
    const aiRunId = randomUUID();
    const emojiTitle = `Báo giá khách hàng XYZ ${'🚀'.repeat(180)}`;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, created_by)
         VALUES ($1, $2, 'crm.sales_lead', 'Dy', 'org_chart', $3)`,
        [orgId, aiAgentId, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'crm', 'crm.quote', 'running', true, now(), now() + interval '30 minutes')`,
        [orgId, aiRunId, aiAgentId],
      );
      await c.query('COMMIT');
      finProposalId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, tainted)
           VALUES ($1, 'finance.purchase', 'finance.purchase.post', 'Hóa đơn đầu vào ABC', '{}', ARRAY[$2::uuid], '[]', true)
           RETURNING id`,
          [orgId, ownerId],
        )
      ).rows[0]!.id;
      crmProposalId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (
             org_id, kind, command, title, payload, eligible_approvers, authors, tainted,
             requested_by_agent, requested_by_run, source_task_id
           )
           VALUES ($1, 'crm.quote', 'crm.quote.send', $3, '{}', ARRAY[$2::uuid], '[]', true, $4, $5, $6)
           RETURNING id`,
          [orgId, ownerId, emojiTitle, aiAgentId, aiRunId, taskOutside],
        )
      ).rows[0]!.id;
    });

    // 1. vy.activity.list with finChannel filters to taskInFin + finProposalId, excluding taskOutside and crmProposalId.
    const finActivity = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { channelId: finChannel.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(finActivity.items.some((i) => i.taskId === taskInFin)).toBe(true);
    expect(finActivity.items.some((i) => i.proposalId === finProposalId)).toBe(true);
    expect(finActivity.items.some((i) => i.taskId === taskOutside)).toBe(false);
    expect(finActivity.items.some((i) => i.proposalId === crmProposalId)).toBe(false);

    // Reset (no channelId) shows both tasks and both proposals.
    const allActivity = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(allActivity.items.some((i) => i.taskId === taskInFin)).toBe(true);
    expect(allActivity.items.some((i) => i.taskId === taskOutside)).toBe(true);
    expect(allActivity.items.some((i) => i.proposalId === finProposalId)).toBe(true);
    expect(allActivity.items.some((i) => i.proposalId === crmProposalId)).toBe(true);

    // 2. vy.outputs.list scoped to finChannel returns owner's attachment + non-AI finance proposal,
    //    never peer's attachment and never the CRM proposal.
    const finOutputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { channelId: finChannel.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(finOutputs.counts.attachment).toBe(1);
    expect(finOutputs.counts.proposal_draft).toBe(1);
    expect(finOutputs.items.some((i) => i.kind === 'attachment' && i.title === 'hoa-don-thang-12.pdf' && i.aiGenerated === false)).toBe(true);
    expect(finOutputs.items.some((i) => i.kind === 'proposal_draft' && i.proposalId === finProposalId && i.aiGenerated === false)).toBe(true);
    expect(finOutputs.items.some((i) => i.title === 'peer-secret-file.pdf')).toBe(false);
    expect(finOutputs.items.some((i) => i.proposalId === crmProposalId)).toBe(false);

    // 3. vy.outputs.list scoped to crmChannel returns only the CRM proposal (aiGenerated=true, UTF-16 title <= 300),
    //    and linking the same proposal to a newer thread in finChannel never hijacks crmChannel's threadId/channelId.
    const crmPropThread = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-crm-prop-${randomUUID()}`,
        title: 'Luồng CRM cho đề xuất',
        proposalId: crmProposalId,
        channelId: crmChannel.id,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-1',
        externalSessionId: `sess-fin-prop-newer-${randomUUID()}`,
        title: 'Luồng khác mới hơn cho cùng đề xuất',
        proposalId: crmProposalId,
        channelId: finChannel.id,
      },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    const crmOutputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { channelId: crmChannel.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(crmOutputs.counts.attachment).toBe(0);
    expect(crmOutputs.counts.proposal_draft).toBe(1);
    expect(crmOutputs.items[0]?.proposalId).toBe(crmProposalId);
    expect(crmOutputs.items[0]?.aiGenerated).toBe(true);
    expect((crmOutputs.items[0]?.title.length ?? 0)).toBeLessThanOrEqual(300);
    expect(crmOutputs.items[0]?.threadId).toBe(crmPropThread.id);
    expect(crmOutputs.items[0]?.channelId).toBe(crmChannel.id);

    // 4. Unfiltered vy.outputs.list for owner NEVER leaks peer's attachment!
    const allOwnerOutputs = await rt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(allOwnerOutputs.items.some((i) => i.title === 'hoa-don-thang-12.pdf')).toBe(true);
    expect(allOwnerOutputs.items.some((i) => i.title === 'peer-secret-file.pdf')).toBe(false);
  });
});
