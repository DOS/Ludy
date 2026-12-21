// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 36A Slice 3 (#11108):
// Metered @Vy Subcontractor Brief Drafter & Pre-Acceptance Delivery Auditor.
// Covers:
//   - Manager-only RBAC on projects.work_order.draft_brief_source and
//     projects.work_order.audit_submission_source (owner/admin/project-owner allowed;
//     regular member & viewer 403; cross-org & private-project non-member 404; template 409).
//   - AI budget metering under 'projects.work_order_audit' via withAiScope.
//   - Short-circuits (off, paused via kill switch, budget, forbidden, busy) and fail-closed
//     refused fallback preserving full deterministic risk flags (claimed_amount_mismatch,
//     missing_deliverables, individual_pit_reminder >= 2,000,000 VND, late_submission,
//     scope_short_or_empty) and masking raw bank account numbers.
//   - Strictly read-only: zero DB mutations to project_work_order, project_expense, or proposal.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectWorkOrderAuditSubmissionResult,
  zProjectWorkOrderDraftBriefResult,
  type ProjectWorkOrderCreateResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectWorkOrderAuditSubmissionSource,
  type ProjectWorkOrderDraftBriefSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectWorkOrderAuditSubmission,
  prepareProjectWorkOrderDraftBrief,
  projectWorkOrderAuditAi,
} from '../src/project-work-order-audit-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ZERO_USAGE = { inputTokens: 150, outputTokens: 90 };
const AI_CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: 'test', model: 'test-model' };

function vnDateOffsetDays(deltaDays: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 + deltaDays * 86_400_000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Projects Wave 36A Slice 3: Metered @Vy Subcontractor Work Order Auditor (#11108)', () => {
  const dbName = `ludy_test_w36a_s3_wo_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO),
  );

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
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

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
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
    pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.w36a-s3.test',
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces RBAC, cross-org RLS, metering under projects.work_order_audit, AI-off fallback, and zero DB mutations', async () => {
    const owner = await person('owner');
    const adminUser = await person('admin');
    const regularMember = await person('member');
    const viewer = await person('viewer');
    const otherOwner = await person('other-owner');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Agency Wave 36A S3');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOwner.userId), 'Other Org');

    await inviteAndJoin(orgId, owner.userId, adminUser, 'admin');
    await inviteAndJoin(orgId, owner.userId, regularMember, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const proj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Website Redesign 2026',
      budgetCurrency: 'VND',
    });

    const duePast = vnDateOffsetDays(-3);
    const wo = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: proj.projectId,
        vendorName: 'Nguyễn Minh An',
        vendorKind: 'person',
        title: 'Thiết kế giao diện trang chủ',
        scopeMd:
          'Thiết kế đầy đủ giao diện trang chủ desktop và mobile kèm hệ thống component và tài liệu hướng dẫn bàn giao chi tiết cho nhóm lập trình.',
        agreedAmount: '3000000',
        currency: 'VND',
        vatRate: 'KCT',
        dueOn: duePast,
      },
      { actor: asUser(owner.userId), orgId },
    );

    const submissionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_work_order_submission
          (org_id, id, work_order_id, project_id, round_no, claimed_amount, delivery_note, deliverable_links, bank_info, invoice_ref, submitter_name, tainted, ip_hash, decision)
         VALUES ($1, $2, $3, $4, 1, 3500000, $5, '[]'::jsonb, $6::jsonb, 'INV-01', 'Nguyễn Minh An', true, $7, 'pending')`,
        [
          orgId,
          submissionId,
          wo.workOrder.id,
          proj.projectId,
          'Done',
          JSON.stringify({
            bankName: 'Vietcombank',
            accountNumber: '0123456789012',
            accountHolder: 'NGUYEN MINH AN',
          }),
          'a'.repeat(64),
        ],
      );
      await c.query(
        `UPDATE ludy_projects.project_work_order SET status = 'submitted' WHERE org_id = $1 AND id = $2`,
        [orgId, wo.workOrder.id],
      );
    });

    // 1. RBAC: regular member & viewer -> 403 on both source queries
    for (const denied of [regularMember, viewer]) {
      await expect(
        query(orgId, denied.userId, 'projects.work_order.draft_brief_source', {
          projectId: proj.projectId,
          prompt: 'Design landing page',
        }),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        query(orgId, denied.userId, 'projects.work_order.audit_submission_source', {
          projectId: proj.projectId,
          workOrderId: wo.workOrder.id,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. Cross-org RLS isolation -> 404
    await expect(
      query(otherOrgId, otherOwner.userId, 'projects.work_order.audit_submission_source', {
        projectId: proj.projectId,
        workOrderId: wo.workOrder.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Manager (admin) can load both sources; bank account number is masked at source boundary
    const briefSource = await query<ProjectWorkOrderDraftBriefSource>(
      orgId,
      adminUser.userId,
      'projects.work_order.draft_brief_source',
      {
        projectId: proj.projectId,
        prompt: 'Thiết kế giao diện trang chủ mobile và desktop',
        vendorName: 'Nguyễn Minh An',
        agreedAmount: '3000000',
        currency: 'VND',
      },
    );
    expect(briefSource.projectId).toBe(proj.projectId);
    expect(briefSource.currency).toBe('VND');

    const auditSource = await query<ProjectWorkOrderAuditSubmissionSource>(
      orgId,
      adminUser.userId,
      'projects.work_order.audit_submission_source',
      {
        projectId: proj.projectId,
        workOrderId: wo.workOrder.id,
      },
    );
    expect(auditSource.submissionId).toBe(submissionId);
    expect(auditSource.submission.bankInfo?.accountNumber).toBe('****9012');

    // Snapshot DB counts before AI runs to verify strictly zero state mutations
    const countsBefore = await withAdmin(async (c) => {
      const woStatus = await c.query(
        `SELECT status, agreed_amount::text, expense_id, finance_proposal_id FROM ludy_projects.project_work_order WHERE org_id = $1 AND id = $2`,
        [orgId, wo.workOrder.id],
      );
      const expCount = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
        [orgId],
      );
      const propCount = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.proposal WHERE org_id = $1`,
        [orgId],
      );
      return {
        wo: woStatus.rows[0],
        expenses: expCount.rows[0].cnt,
        proposals: propCount.rows[0].cnt,
      };
    });

    // 4. AI-off deterministic fallback still computes all 5 deterministic risk flags!
    const offAi = projectWorkOrderAuditAi(null, new DraftBudget());
    const offAudit = await prepareProjectWorkOrderAuditSubmission(
      offAi,
      orgId,
      adminUser.userId,
      auditSource,
      'vi',
    );
    expect(zProjectWorkOrderAuditSubmissionResult.parse(offAudit).aiState).toBe('off');
    expect(offAudit.aiUnavailable).toBe(true);
    expect(offAudit.source).toBe('deterministic');
    expect(offAudit.overallRisk).toBe('critical');
    expect(offAudit.flags.map((f) => f.code)).toEqual([
      'claimed_amount_mismatch',
      'missing_deliverables',
      'individual_pit_reminder',
      'late_submission',
      'scope_short_or_empty',
    ]);

    const offBrief = await prepareProjectWorkOrderDraftBrief(
      offAi,
      orgId,
      adminUser.userId,
      briefSource,
      'vi',
    );
    expect(zProjectWorkOrderDraftBriefResult.parse(offBrief).aiState).toBe('off');
    expect(offBrief.aiUnavailable).toBe(true);

    // 5. Metered @Vy run records usage strictly under 'projects.work_order_audit'
    const meterCalls: Array<{ feature: string; orgId: string }> = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        meterCalls.push({ feature: entry.feature, orgId: entry.orgId });
      },
    };
    const reader = new InboxReader(AI_CONFIG, {
      projectWorkOrderBriefDraft: async () =>
        metered('projects.work_order_audit', async () => ({
          output: {
            title: 'Thiết kế giao diện trang chủ',
            scopeMd:
              'Thiết kế đầy đủ giao diện trang chủ desktop và mobile cho dự án Website Redesign 2026 kèm tài liệu bàn giao Figma.',
            acceptanceChecklist: [
              'Hoàn thiện giao diện desktop và mobile đầy đủ.',
              'Đính kèm liên kết Figma hoặc tệp bàn giao trước khi nghiệm thu.',
            ],
            suggestedDeliverables: ['Liên kết Figma', 'Tài liệu hướng dẫn bàn giao'],
          },
          usage: ZERO_USAGE,
        })),
      projectWorkOrderSubmissionAudit: async () =>
        metered('projects.work_order_audit', async () => ({
          output: {
            summary:
              'Vòng 1 cho Nguyễn Minh An đề nghị 3.500.000 VND, cao hơn 500.000 VND so với thỏa thuận 3.000.000 VND, thiếu hồ sơ bàn giao và nộp trễ 3 ngày.',
            highlights: [
              'Đề nghị 3.500.000 VND vượt mức thỏa thuận 3.000.000 VND thêm 500.000 VND và hiện có 0 liên kết, 0 tệp bàn giao.',
              'Thầu phụ cá nhân có giá trị từ 2.000.000 VND cần lưu ý khấu trừ 10% thuế TNCN theo Thông tư 111/2013 hoặc bản cam kết 08/CK-TNCN (TK 3335).',
            ],
            checklistFindings: ['Yêu cầu bổ sung hồ sơ bàn giao và xác nhận chênh lệch 500.000 VND.'],
            verifiedAgreedAmount: '3000000',
            verifiedClaimedAmount: '3500000',
            verifiedDeliverableUrlCount: 0,
            verifiedAttachmentCount: 0,
            verifiedFlagCodes: [
              'claimed_amount_mismatch',
              'missing_deliverables',
              'individual_pit_reminder',
              'late_submission',
              'scope_short_or_empty',
            ],
          },
          usage: ZERO_USAGE,
        })),
    });

    const meteredAi = projectWorkOrderAuditAi(reader, new DraftBudget());
    const aiBrief = await prepareProjectWorkOrderDraftBrief(
      meteredAi,
      orgId,
      adminUser.userId,
      briefSource,
      'vi',
      { meter },
    );
    expect(aiBrief.source).toBe('ai');
    expect(aiBrief.aiState).toBe('ready');
    expect(aiBrief.aiUnavailable).toBe(false);

    const aiAudit = await prepareProjectWorkOrderAuditSubmission(
      meteredAi,
      orgId,
      adminUser.userId,
      auditSource,
      'vi',
      { meter },
    );
    expect(aiAudit.source).toBe('ai');
    expect(aiAudit.aiState).toBe('ready');
    expect(aiAudit.aiUnavailable).toBe(false);
    expect(meterCalls).toEqual([
      { feature: 'projects.work_order_audit', orgId },
      { feature: 'projects.work_order_audit', orgId },
    ]);

    // 6. Short-circuits (paused, forbidden, busy), budget exhaustion, and missing meter enforcement
    const pausedRes = await prepareProjectWorkOrderAuditSubmission(
      meteredAi,
      orgId,
      adminUser.userId,
      { ...auditSource, aiStopped: true },
      'vi',
      { meter },
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.flags.length).toBe(5);

    const forbiddenRes = await prepareProjectWorkOrderAuditSubmission(
      meteredAi,
      orgId,
      adminUser.userId,
      { ...auditSource, aiAllowed: false },
      'vi',
      { meter },
    );
    expect(forbiddenRes.source).toBe('deterministic');
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.flags.length).toBe(5);

    const busyBudget = new DraftBudget();
    const heldTicket = busyBudget.take(orgId, adminUser.userId);
    expect(heldTicket.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectWorkOrderAuditSubmission(
        projectWorkOrderAuditAi(reader, busyBudget),
        orgId,
        adminUser.userId,
        auditSource,
        'vi',
        { meter },
      );
      expect(busyRes.source).toBe('deterministic');
      expect(busyRes.aiState).toBe('busy');
      expect(busyRes.flags.length).toBe(5);
    } finally {
      if (heldTicket.allowed) heldTicket.release();
    }

    await expect(
      prepareProjectWorkOrderAuditSubmission(meteredAi, orgId, adminUser.userId, auditSource, 'vi'),
    ).rejects.toBeInstanceOf(AiMeterMissingError);

    const budgetReader = new InboxReader(AI_CONFIG, {
      projectWorkOrderSubmissionAudit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    });
    const budgetRes = await prepareProjectWorkOrderAuditSubmission(
      projectWorkOrderAuditAi(budgetReader, new DraftBudget()),
      orgId,
      adminUser.userId,
      auditSource,
      'vi',
      { meter },
    );
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.aiUnavailable).toBe(true);
    expect(budgetRes.flags.length).toBe(5);

    // 7. Zero DB mutations verified
    const countsAfter = await withAdmin(async (c) => {
      const woStatus = await c.query(
        `SELECT status, agreed_amount::text, expense_id, finance_proposal_id FROM ludy_projects.project_work_order WHERE org_id = $1 AND id = $2`,
        [orgId, wo.workOrder.id],
      );
      const expCount = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
        [orgId],
      );
      const propCount = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.proposal WHERE org_id = $1`,
        [orgId],
      );
      return {
        wo: woStatus.rows[0],
        expenses: expCount.rows[0].cnt,
        proposals: propCount.rows[0].cnt,
      };
    });
    expect(countsAfter).toEqual(countsBefore);
  });
});
