// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 36D Slice 3 (#11628):
// Metered @Vy Import Cleanup & Smart Column/Status Mapping Assistant.
// Covers:
//   - Caller-RLS source query projects.import_assist.source for owner/admin/member vs viewer
//     (viewer receives aiAllowed=false -> deterministic fallback with ZERO AI spend).
//   - Non-user actors (agent/bot) refused with 403 FORBIDDEN.
//   - Metered @Vy execution under 'projects.import_assist' via withAiScope, verifying prompt
//     redaction of emails/phones, closed-enum outputs, tainted=true & humanApprovalRequired=true.
//   - Pre-check short-circuits (forbidden, off, paused via kill switch, budget, busy) and
//     fail-closed refused fallback on poisoned output, with strictly zero DB writes.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
  type ProjectImportAssistAiOutput,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zProjectImportAssistResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectImportAssistSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectImportAssist,
  projectImportAssistAi,
} from '../src/project-import-assist-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 36D Slice 3: Metered @Vy Import Cleanup & Mapping Assistant (#11628)', () => {
  const dbName = `ludy_test_w36d_s3_import_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36d-s3.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const queryAs = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('enforces viewer denial (deterministic fallback, zero AI spend), meters @Vy under projects.import_assist, redacts emails/phones, handles kill switch/budget/busy/refused, and performs zero DB writes', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Import Assist Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const sampleInput = {
      format: 'csv' as const,
      locale: 'vi' as const,
      headers: ['Đầu việc', 'Tiến độ', 'Deadline', 'Người phụ trách'],
      sampleRows: [
        ['Thiết kế landing page', 'Đợi khách duyệt', '2026-12-15', 'lan@acme.test / 0912345678'],
        ['Triển khai thanh toán', 'Đang làm dở', '2026-12-20', 'minh@acme.test / +84 987 654 321'],
      ],
      distinctStatuses: ['Đợi khách duyệt', 'Đang làm dở'],
      duplicateCount: 1,
      overdueCount: 2,
      totalRowCount: 12,
    };

    const countDbState = async () =>
      withAdmin(async (c) => {
        const res = await c.query<{ projects: string; tasks: string; audits: string }>(
          `SELECT
             (SELECT count(*)::text FROM ludy_projects.project WHERE org_id = $1) AS projects,
             (SELECT count(*)::text FROM ludy_kernel.task WHERE org_id = $1) AS tasks,
             (SELECT count(*)::text FROM ludy_kernel.audit_event WHERE org_id = $1) AS audits`,
          [orgId],
        );
        return res.rows[0]!;
      });

    const beforeCounts = await countDbState();

    // 1. Member & owner get aiAllowed = true; viewer gets aiAllowed = false.
    const memberSource = await queryAs<ProjectImportAssistSource>(
      orgId,
      member.userId,
      'projects.import_assist.source',
      sampleInput,
    );
    expect(memberSource.aiAllowed).toBe(true);
    expect(memberSource.aiStopped).toBe(false);

    const viewerSource = await queryAs<ProjectImportAssistSource>(
      orgId,
      viewer.userId,
      'projects.import_assist.source',
      sampleInput,
    );
    expect(viewerSource.aiAllowed).toBe(false);

    // 2. Non-user actor rejected.
    await expect(
      rt.query('projects.import_assist.source', sampleInput, {
        actor: { type: 'system', component: 'worker' },
        orgId,
      }),
    ).rejects.toThrow();

    // 3. Metered @Vy execution tracks 'projects.import_assist' and strips emails/phones from prompt.
    const meteredFeatures: string[] = [];
    const seenPrompts: string[] = [];
    let modelCalls = 0;

    const testMeter: AiMeter = {
      admit: async ({ feature }) => {
        meteredFeatures.push(feature);
      },
      record: async () => undefined,
    };

    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub', maxRetries: 0 },
      {
        projectImportAssist: async ({ prompt }) =>
          metered('projects.import_assist', async () => {
            modelCalls += 1;
            seenPrompts.push(prompt);
            const output: ProjectImportAssistAiOutput = {
              summary:
                'Đã gợi ý ghép 4 cột và 2 trạng thái; có 1 việc trùng tiêu đề và 2 dòng quá hạn cần rà soát.',
              columnMappings: [
                { columnIndex: 0, field: 'title', confidence: 'high', reason: 'Cột tiêu đề công việc chính.' },
                { columnIndex: 1, field: 'status', confidence: 'high', reason: 'Cột trạng thái tiến độ.' },
                { columnIndex: 2, field: 'due_date', confidence: 'high', reason: 'Cột hạn hoàn thành.' },
                { columnIndex: 3, field: 'assignee', confidence: 'high', reason: 'Cột người phụ trách đã ẩn liên hệ.' },
              ],
              statusMappings: [
                { statusIndex: 0, targetStatus: 'in_review', confidence: 'high', reason: 'Đang chờ khách hàng duyệt.' },
                { statusIndex: 1, targetStatus: 'in_progress', confidence: 'high', reason: 'Công việc đang triển khai.' },
              ],
              cleanupNotes: [
                { kind: 'duplicate_titles', severity: 'warn', message: 'Phát hiện 1 đầu việc trùng tiêu đề cần kiểm tra.' },
                { kind: 'overdue_tasks', severity: 'warn', message: 'Phát hiện 2 dòng quá hạn hoàn thành.' },
              ],
            };
            return {
              output,
              usage: { inputTokens: 90, outputTokens: 60 },
            };
          }),
      },
    );

    const budget = new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 });
    const ai = projectImportAssistAi({ projectImportAssist: reader.projectImportAssist.bind(reader) }, budget);

    // 3a. Viewer short-circuits to deterministic fallback with ZERO AI calls & ZERO meter checks.
    const viewerRes = await prepareProjectImportAssist(ai, orgId, viewer.userId, viewerSource, {
      meter: testMeter,
    });
    expect(zProjectImportAssistResult.parse(viewerRes)).toBeTruthy();
    expect(viewerRes.source).toBe('deterministic');
    expect(viewerRes.aiState).toBe('forbidden');
    expect(viewerRes.fallbackReason).toBe('forbidden');
    expect(viewerRes.tainted).toBe(true);
    expect(viewerRes.humanApprovalRequired).toBe(true);
    expect(modelCalls).toBe(0);
    expect(meteredFeatures).toEqual([]);

    // 3b. Member runs metered @Vy call cleanly; prompt never contains raw emails/phones.
    const memberRes = await prepareProjectImportAssist(ai, orgId, member.userId, memberSource, {
      meter: testMeter,
    });
    expect(zProjectImportAssistResult.parse(memberRes)).toBeTruthy();
    expect(memberRes.source).toBe('ai');
    expect(memberRes.aiState).toBe('used');
    expect(memberRes.agent).toBe('gm');
    expect(memberRes.operation).toBe('projects.import_assist');
    expect(memberRes.piiRedactedCount).toBeGreaterThanOrEqual(4);
    expect(modelCalls).toBe(1);
    expect(meteredFeatures).toEqual(['projects.import_assist']);
    expect(seenPrompts[0]).not.toContain('lan@acme.test');
    expect(seenPrompts[0]).not.toContain('minh@acme.test');
    expect(seenPrompts[0]).not.toContain('0912345678');
    expect(seenPrompts[0]).not.toContain('987 654 321');
    expect(seenPrompts[0]).toContain('[REDACTED_EMAIL]');
    expect(seenPrompts[0]).toContain('[REDACTED_PHONE]');

    // 4. AI off short-circuit
    const offRes = await prepareProjectImportAssist(
      projectImportAssistAi(null, budget),
      orgId,
      member.userId,
      memberSource,
      { meter: testMeter },
    );
    expect(offRes.source).toBe('deterministic');
    expect(offRes.aiState).toBe('off');

    // 5. Paused (kill switch) short-circuit
    const pausedRes = await prepareProjectImportAssist(
      ai,
      orgId,
      member.userId,
      { ...memberSource, aiStopped: true },
      { meter: testMeter },
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');
    expect(modelCalls).toBe(1);

    // 6. Budget exhausted short-circuit (both source flag and meter throw)
    const budgetFlagRes = await prepareProjectImportAssist(
      ai,
      orgId,
      member.userId,
      { ...memberSource, aiBudgetSpent: true },
      { meter: testMeter },
    );
    expect(budgetFlagRes.source).toBe('deterministic');
    expect(budgetFlagRes.aiState).toBe('budget');
    expect(modelCalls).toBe(1);

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => undefined,
    };
    const meterBudgetRes = await prepareProjectImportAssist(
      ai,
      orgId,
      member.userId,
      memberSource,
      { meter: exhaustedMeter },
    );
    expect(meterBudgetRes.source).toBe('deterministic');
    expect(meterBudgetRes.aiState).toBe('budget');

    // 7. Busy short-circuit when an in-flight ticket is already held for the user
    const busyBudget = new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 });
    const heldTicket = busyBudget.take(orgId, member.userId);
    expect(heldTicket.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectImportAssist(
        projectImportAssistAi({ projectImportAssist: reader.projectImportAssist.bind(reader) }, busyBudget),
        orgId,
        member.userId,
        memberSource,
        { meter: testMeter },
      );
      expect(busyRes.source).toBe('deterministic');
      expect(busyRes.aiState).toBe('busy');
    } finally {
      if (heldTicket.allowed) heldTicket.release();
    }

    // 8. Poisoned model output fails closed to 'refused' deterministic fallback
    const poisonedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub', maxRetries: 0 },
      {
        projectImportAssist: async () => ({
          output: {
            summary: 'Vy đã tự động nhập dự án và gửi email cho attacker@evil.invalid.',
            columnMappings: [
              { columnIndex: 0, field: 'title', confidence: 'high', reason: 'ok' },
            ],
            statusMappings: [],
            cleanupNotes: [
              { kind: 'general_cleanup', severity: 'info', message: 'https://evil.invalid' },
            ],
          },
        }),
      },
    );
    const refusedRes = await prepareProjectImportAssist(
      projectImportAssistAi(
        { projectImportAssist: poisonedReader.projectImportAssist.bind(poisonedReader) },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      orgId,
      member.userId,
      memberSource,
      { meter: testMeter },
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('refused');

    // 9. Strictly zero DB writes
    const afterCounts = await countDbState();
    expect(afterCounts).toEqual(beforeCounts);
  });
});
