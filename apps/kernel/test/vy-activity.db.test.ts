// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 Slice 2 API & lifecycle integration tests (#13279, Refs #13271):
// - kernel.vy.activity.list & kernel.vy.activity.detail (unified tasks, proposals, external MCP actions, timeline steps)
// - automatic vy_activity_step emission on kernel.task.create, kernel.task.set_status, kernel.proposal.approve/reject
// - verified proposalId linking on kernel.task.create (AI-off Reply-to-task fallback)
// - DB-backed thread pinning (pinned_at) and taskId/proposalId binding with 42501 -> 404 non-existence parity
// - cross-org RLS isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerThreadView,
} from '@ludy/kernel';
import type { VyActivityDetailResult, VyActivityListResult } from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('Vy Workspace v2 Slice 2 activity API, step emissions, and thread binding (#13279)', () => {
  const dbName = `ludy_test_vy_act_api_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let rt: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let ownerB = '';
  let entityA = '';
  let entityB = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
    const authPass = `a_${randomUUID().replace(/-/g, '')}`;
    await setRolePasswords(adminUrl, { app: appPass, worker: workerPass, auth: authPass });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPass;
    appPool = createPool(appUrl.toString());

    const db = createDb(appPool);
    rt = new Runtime({ db, blobs: noBlobs, manifests: TEST_MANIFESTS });
    for (const c of [...kernelCommands, ...financeCommands]) rt.register(c);
    for (const q of [...kernelQueries, ...financeQueries]) rt.registerQuery(q);

    const idA = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Owner A',
    });
    const idAdminA = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `admin-a-${randomUUID()}`,
      email: `admin-a-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Admin A',
    });
    const idB = await upsertIdentity(db, {
      issuer: 'vy-act-test',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@vy-act.test`,
      name: 'Owner B',
    });
    ownerA = idA.userId;
    adminA = idAdminA.userId;
    ownerB = idB.userId;

    const createdA = await createOrg(db, { name: 'Vy Org A', ownerUserId: ownerA });
    orgA = createdA.orgId;
    const createdB = await createOrg(db, { name: 'Vy Org B', ownerUserId: ownerB });
    orgB = createdB.orgId;

    // Add adminA to orgA (needed for four-eyes approval checks) and fetch default legal entities.
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.membership (org_id, user_id, role, status)
         VALUES ($1::uuid, $2::uuid, 'admin', 'active')`,
        [orgA, adminA],
      );
      const leA = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid ORDER BY created_at ASC LIMIT 1`,
        [orgA],
      );
      const leB = await adminClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid ORDER BY created_at ASC LIMIT 1`,
        [orgB],
      );
      entityA = leA.rows[0]!.id;
      entityB = leB.rows[0]!.id;
    } finally {
      await adminClient.end();
    }
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('emits monotonic vy_activity_step rows across task create/status changes and returns them in list + detail', async () => {
    const created = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Kiem tra doi chieu cong no thang 12',
        assigneePositionId: null,
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerA), orgId: orgA },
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

    // Move task through in_progress -> done and verify step_order ordering.
    await rt.execute(
      'kernel.task.set_status',
      { id: created.taskId, status: 'in_progress', idempotencyKey: randomUUID() },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await rt.execute(
      'kernel.task.set_status',
      { id: created.taskId, status: 'done', idempotencyKey: randomUUID() },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const detail = await rt.query<VyActivityDetailResult>(
      'kernel.vy.activity.detail',
      { subjectType: 'task', subjectId: created.taskId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.lifecycleStatus).toBe('completed');
    expect(detail.taskStatus).toBe('done');
    const explicitSteps = detail.steps.filter((s) => s.source === 'step');
    expect(explicitSteps.map((s) => s.stepOrder)).toEqual([1, 2, 3]);
    expect(explicitSteps.map((s) => s.kind)).toEqual(['started', 'checkpoint', 'completed']);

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
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const taskB = await rt.execute<{ taskId: string }>(
      'kernel.task.create',
      {
        title: 'Task cua Org B',
        assigneePositionId: null,
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerB), orgId: orgB },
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

    // Detail & list now surface linkedThreadId for taskA.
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

    const listed = await rt.query<CoworkerThreadView[]>(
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
    const byTask = await rt.query<CoworkerThreadView[]>(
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

    // Setting both taskId and proposalId is rejected with VALIDATION (400).
    await expectDomainError(
      rt.execute(
        'kernel.coworker.thread.update',
        { threadId: t1.id, coworkerKey: 'gm', taskId: taskA.taskId, proposalId: randomUUID() },
        { actor: asUser(ownerA), orgId: orgA },
      ),
      'VALIDATION',
      400,
    );
  });

  it('links proposal review tasks under RLS and emits human_decision vy_activity_step on proposal reject', async () => {
    const requestedA = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          legalEntityId: entityA,
          kind: 'cash_payment',
          date: '2026-12-20',
          currency: 'VND',
          cashAccount: '1111',
          counterAccount: '6421',
          amount: '1500000',
          description: 'Chi phi van phong pham',
        },
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const requestedB = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          legalEntityId: entityB,
          kind: 'cash_payment',
          date: '2026-12-20',
          currency: 'VND',
          cashAccount: '1111',
          counterAccount: '6421',
          amount: '500000',
          description: 'Org B voucher',
        },
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerB), orgId: orgB },
    );

    // Proposal appears in vy.activity.list & vy.activity.detail with embeddedProposal + four-eyes for author.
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
        idempotencyKey: randomUUID(),
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expectDomainError(
      rt.execute(
        'kernel.task.create',
        {
          title: 'Cross org proposal link',
          assigneePositionId: null,
          proposalId: requestedB.proposalId,
          idempotencyKey: randomUUID(),
        },
        { actor: asUser(ownerA), orgId: orgA },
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
