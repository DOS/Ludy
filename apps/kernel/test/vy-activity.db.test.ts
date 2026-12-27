// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 Slice 2 API & lifecycle integration tests (#13279, Refs #13271):
// - kernel.vy.activity.list & kernel.vy.activity.detail (unified tasks, proposals, external MCP actions, timeline steps)
// - automatic vy_activity_step emission on kernel.task.create, kernel.task.set_status, kernel.proposal.approve/reject
// - verified proposalId linking on kernel.task.create (AI-off Reply-to-task fallback + taint inheritance)
// - viewer exclusion on external_mcp_action in both list & detail (404)
// - DB-backed thread pinning (pinned_at) and taskId/proposalId binding with 42501 -> 404 non-existence parity
// - cross-org RLS isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerThreadView,
} from '@ludy/kernel';
import type { VyActivityDetailResult, VyActivityListResult } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Vy Workspace v2 Slice 2 activity API, step emissions, and thread binding (#13279)', () => {
  const dbName = `ludy_test_vy_act_api_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let viewerA = '';
  let ownerB = '';
  let entityA = '';
  let entityB = '';
  let extMcpActionA = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function expectDomainError(
    promise: Promise<unknown>,
    expectedCode: string,
    expectedStatus: number,
  ): Promise<void> {
    try {
      await promise;
      expect.unreachable(`Expected DomainError ${expectedCode} (${expectedStatus})`);
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe(expectedCode);
      expect((err as DomainError).status).toBe(expectedStatus);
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

    const appPass = `p_${randomUUID().replace(/-/g, '')}`;
    const workerPass = `w_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminUrl, { ludy_app: appPass, ludy_worker: workerPass });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPass;
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(appPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    ownerA = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Owner A',
    });
    adminA = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `admin-a-${randomUUID()}`,
      email: `admin-a-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Admin A',
    });
    viewerA = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `viewer-a-${randomUUID()}`,
      email: `viewer-a-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Owner B',
    });

    const createdA = await createOrg(rt, asUser(ownerA), 'Vy Org A', randomUUID());
    orgA = createdA.orgId;
    const createdB = await createOrg(rt, asUser(ownerB), 'Vy Org B', randomUUID());
    orgB = createdB.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'admin'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgA, adminA, viewerA],
      );
      const leA = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default = true LIMIT 1`,
        [orgA],
      );
      const leB = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default = true LIMIT 1`,
        [orgB],
      );
      entityA = leA.rows[0]!.id;
      entityB = leB.rows[0]!.id;

      const serverId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_server (org_id, name, server_url, auth_mode, created_by, updated_by)
           VALUES ($1::uuid, 'Test MCP', 'https://mcp.example.test', 'none', $2::uuid, $2::uuid) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      extMcpActionA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_action_proposal (org_id, server_id, tool_name, arguments, summary, proposed_by)
           VALUES ($1::uuid, $2::uuid, 'crm.sync', '{"contact":"acme"}'::jsonb, 'Sync lead to external CRM', $3::uuid) RETURNING id`,
          [orgA, serverId, ownerA],
        )
      ).rows[0]!.id;
    });
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('emits monotonic vy_activity_step rows across task create/status changes and enforces cross-org + viewer isolation', async () => {
    const created = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Kiem tra doi chieu cong no thang 12',
        assigneePositionId: null,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const listActive = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { filter: 'active', limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const taskItem = listActive.items.find((i) => i.subjectType === 'task' && i.subjectId === created.taskId);
    expect(taskItem).toBeDefined();
    expect(taskItem?.group).toBe('active');
    expect(taskItem?.lifecycleStatus).toBe('started');
    expect(taskItem?.inspectable).toBe(true);
    // Owner sees external_mcp_action in list & detail, while viewer is excluded from both (404 on detail).
    expect(listActive.items.some((i) => i.subjectType === 'external_mcp_action' && i.subjectId === extMcpActionA)).toBe(true);
    const viewerList = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { filter: 'all', limit: 50 },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerList.items.some((i) => i.subjectType === 'external_mcp_action')).toBe(false);
    await expectDomainError(
      rt.query(
        'kernel.vy.activity.detail',
        { subjectType: 'external_mcp_action', subjectId: extMcpActionA },
        { actor: asUser(viewerA), orgId: orgA },
      ),
      'NOT_FOUND',
      404,
    );

    // Move task through in_progress -> done and verify step_order ordering + isCurrentUser attribution.
    await rt.execute(
      'kernel.task.set_status',
      { id: created.taskId, status: 'in_progress' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.task.set_status',
      { id: created.taskId, status: 'done' },
      { actor: asUser(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const detail = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'task', subjectId: created.taskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.lifecycleStatus).toBe('completed');
    expect(detail.taskStatus).toBe('done');
    expect(detail.steps.some((s) => s.source === 'task' && s.kind === 'started')).toBe(true);
    const explicitSteps = detail.steps.filter((s) => s.source === 'step');
    expect(explicitSteps.map((s) => s.stepOrder)).toEqual([1, 2]);
    expect(explicitSteps.map((s) => s.kind)).toEqual(['checkpoint', 'completed']);
    expect(explicitSteps[0]?.isCurrentUser).toBe(true);
    expect(explicitSteps[1]?.isCurrentUser).toBe(false);

    const listCompleted = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { filter: 'completed', limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(listCompleted.items.some((i) => i.subjectId === created.taskId && i.group === 'completed')).toBe(true);

    // Cross-org isolation: orgB sees neither the list row nor the detail.
    const listB = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { filter: 'all', limit: 50 },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(listB.items.some((i) => i.subjectId === created.taskId)).toBe(false);
    await expectDomainError(
      rt.query(
        'kernel.vy.activity.detail',
        { subjectType: 'task', subjectId: created.taskId },
        { actor: asUser(ownerB), orgId: orgB },
      ),
      'NOT_FOUND',
      404,
    );
  });

  it('persists DB-backed thread pinning, binds taskId/proposalId cleanly, and maps 42501 to 404 with zero UUID oracle', async () => {
    const taskA = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Task gan luong Vy',
        assigneePositionId: null,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const taskB = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Task cua Org B',
        assigneePositionId: null,
      },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );

    // Create two threads; bind second one to taskA.
    const t1 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: `sess-${randomUUID()}`,
        title: 'Thread 1',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const t2 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: `sess-${randomUUID()}`,
        title: 'Thread 2 (linked)',
        taskId: taskA.taskId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(t2.taskId).toBe(taskA.taskId);
    expect(t2.pinnedAt).toBeNull();

    // Detail surfaces linkedThreadId for taskA.
    const detailA = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'task', subjectId: taskA.taskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detailA.linkedThreadId).toBe(t2.id);

    // Pin t1 -> moves ahead of t2 in kernel.coworker.thread.list without bumping updatedAt.
    const pinnedT1 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.update',
      { threadId: t1.id, coworkerKey: 'gm', pinned: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pinnedT1.pinnedAt).not.toBeNull();
    expect(pinnedT1.updatedAt).toBe(t1.updatedAt);

    const { threads: listed } = await rt.query<{ threads: CoworkerThreadView[] }>(
      'kernel.coworker.thread.list',
      { coworkerKey: 'gm' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(listed[0]?.id).toBe(t1.id);

    // Unpin t1 -> clears pinnedAt.
    const unpinnedT1 = await rt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.update',
      { threadId: t1.id, coworkerKey: 'gm', pinned: false },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(unpinnedT1.pinnedAt).toBeNull();

    // Filter threads by taskId returns only t2.
    const { threads: byTask } = await rt.query<{ threads: CoworkerThreadView[] }>(
      'kernel.coworker.thread.list',
      { coworkerKey: 'gm', taskId: taskA.taskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(byTask.map((th) => th.id)).toEqual([t2.id]);

    // Cross-org taskId fails closed with 404 NOT_FOUND (zero UUID oracle).
    await expectDomainError(
      rt.execute(
        'kernel.coworker.thread.create',
        {
          coworkerKey: 'gm',
          externalAgentId: 'ext-gm',
          externalSessionId: `sess-${randomUUID()}`,
          title: 'Bad cross-org link',
          taskId: taskB.taskId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
      'NOT_FOUND',
      404,
    );

    // Setting both taskId and proposalId is rejected with VALIDATION (422).
    await expectDomainError(
      rt.execute(
        'kernel.coworker.thread.update',
        { threadId: t1.id, coworkerKey: 'gm', taskId: taskA.taskId, proposalId: randomUUID() },
        { actor: asUser(ownerA), orgId: orgA },
      ),
      'VALIDATION',
      422,
    );
  });

  it('links proposal review tasks under RLS, preserves pending proposals when a review task closes, and emits human_decision step on reject', async () => {
    const requestedA = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2026-12-20',
          cashAccount: '1111',
          partyId: null,
          description: 'Chi phi van phong pham',
          lines: [{ account: '6421', amount: '1500000' }],
          legalEntityId: entityA,
        },
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const requestedB = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2026-12-20',
          cashAccount: '1111',
          partyId: null,
          description: 'Org B voucher',
          lines: [{ account: '6421', amount: '500000' }],
          legalEntityId: entityB,
        },
      },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );

    // Proposal appears in vy.activity.detail with embeddedProposal + four-eyes for author.
    const propDetailAuthor = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'proposal', subjectId: requestedA.proposalId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(propDetailAuthor.embeddedProposal?.id).toBe(requestedA.proposalId);
    expect(propDetailAuthor.embeddedProposal?.approveReason).toBe('four_eyes');

    // Another eligible approver (adminA) sees canApprove === true.
    const propDetailAdmin = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'proposal', subjectId: requestedA.proposalId },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(propDetailAdmin.embeddedProposal?.canApprove).toBe(true);

    // AI-off Reply-to-task fallback: creating a linked review task for orgA proposal succeeds,
    // while attempting to link orgB's proposal fails closed with NOT_FOUND (404).
    const reviewTask = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Ghi chu ra soat phieu chi',
        assigneePositionId: null,
        proposalId: requestedA.proposalId,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await expectDomainError(
      rt.execute(
        'kernel.task.create',
        {
          title: 'Cross org proposal link',
          assigneePositionId: null,
          proposalId: requestedB.proposalId,
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
      'NOT_FOUND',
      404,
    );

    const taskWithProp = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'task', subjectId: reviewTask.taskId },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(taskWithProp.proposalId).toBe(requestedA.proposalId);
    expect(taskWithProp.embeddedProposal?.id).toBe(requestedA.proposalId);

    // Closing the linked review task must NOT hide the still-pending proposal from the active feed.
    await rt.execute(
      'kernel.task.set_status',
      { id: reviewTask.taskId, status: 'done' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const activeAfterTaskDone = await rt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { filter: 'active', limit: 50 },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(
      activeAfterTaskDone.items.some(
        (i) => i.subjectType === 'proposal' && i.subjectId === requestedA.proposalId && i.group === 'active',
      ),
    ).toBe(true);

    // Rejecting proposal emits human_decision vy_activity_step with zero PII in detail.
    await rt.execute(
      'kernel.proposal.reject',
      { id: requestedA.proposalId, reason: 'Thieu hoa don goc' },
      { actor: asMfa(adminA), orgId: orgA },
    );

    const afterReject = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'proposal', subjectId: requestedA.proposalId },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(afterReject.lifecycleStatus).toBe('dismissed');
    expect(afterReject.steps.some((s) => s.source === 'step' && s.kind === 'human_decision')).toBe(true);
  });
});
