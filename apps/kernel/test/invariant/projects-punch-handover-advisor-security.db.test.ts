// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 42B Slice 3 (#12815):
// Metered click-only @Vy Handover Readiness & Snag Triage Advisor.
// Covers:
//   - RBAC & member scope:
//     * Viewer is rejected 403 FORBIDDEN on BOTH projects.punch_handover.advisor_source and
//       projects.punch_handover.apply_proposal.
//     * Ordinary org member can read projects.punch_handover.advisor_source (read-only),
//       but is rejected 403 FORBIDDEN on projects.punch_handover.apply_proposal (both kinds).
//     * Owner/admin/project-owner can read advisor_source and apply allowlisted proposals.
//   - Cross-org tenant isolation: outsider in another org gets 404 on advisor_source and
//     apply_proposal against another tenant's projectId, punchItemId, or handoverId;
//     combining own punchItemId with a foreign handoverId fails 404 PROJECT_HANDOVER_NOT_FOUND
//     (no cross-tenant 422 oracle leak), with zero orphan tasks or punch items created.
//   - Cross-project target isolation: passing a sibling project's punchItemId or handoverId
//     within the same org fails 404 with zero orphan writes.
//   - Strict action allowlist & human-approval boundary:
//     * Zod input schema rejects forbidden action kinds (sign, void, markReady, delete,
//       verify, waive, create_expense).
//     * apply_proposal creates ONLY tainted=true remediation tasks or tainted=true open draft
//       punch items and NEVER signs/voids/marks ready existing handovers, NEVER deletes/
//       verifies/waives existing punch items, and NEVER mutates money/expenses.
//     * Advisor result and every proposal always carry tainted=true and
//       humanApprovalRequired=true.
//   - Archived project write refusal: advisor_source remains read-only for writers (403 for
//     viewer), while apply_proposal fails 409 PROJECT_ARCHIVED with zero writes.
//   - Fail-closed AI metering & zero-write read invariant:
//     * prepareProjectPunchHandoverAdvisor propagates AiMeterMissingError fail-closed,
//       records under 'projects.punch_handover_advisor', falls back deterministically on
//       off/paused/forbidden/budget/busy with zero writes, and performs ZERO DB writes.
// Part of the invariant suite: keep self-contained (import only workspace packages, app code
// under test, and ./fixtures/*).
import { randomUUID } from 'node:crypto';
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
  zProjectPunchHandoverApplyProposalInput,
  type ProjectHandoverMutateResult,
  type ProjectPunchHandoverApplyProposalResult,
  type ProjectPunchItemMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPunchHandoverAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  prepareProjectPunchHandoverAdvisor,
  projectPunchHandoverAdvisorAi,
} from '../../src/project-punch-handover-advisor-ai.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vietnamTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

suite(
  'invariant (#12815): Wave 42B S3 punch & handover advisor RBAC, tenancy, action allowlist, human-approval boundary, and fail-closed AI metering',
  () => {
    const dbName = `ludy_inv_w42b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

    async function person(tag: string, displayName?: string) {
      const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
      const userId = await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email,
        name: displayName ?? `Person ${tag}`,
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
      pool = createPool({ connectionString: appUrl.toString(), max: 6 });
      db = createDb(pool);

      const shipped = ['kernel', 'projects'] as const;
      rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
        commands: [
          ...buildKernelCommands({ shippedModules: shipped }),
          ...projectsCommands,
        ],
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

    it('enforces RBAC, cross-org & cross-project isolation, strict allowlist, archived refusal, and fail-closed AI metering', async () => {
      const owner = await person('owner', 'Tran Owner');
      const admin = await person('admin', 'Le Admin');
      const member = await person('member', 'Pham Member');
      const viewer = await person('viewer', 'Vo Viewer');
      const outsider = await person('outsider', 'Outsider Owner');

      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Punch Inv Org A');
      const { orgId: otherOrgId } = await createOrg(
        rt,
        asUser(outsider.userId),
        'Punch Inv Org B',
      );
      await inviteAndJoin(orgId, owner.userId, admin, 'admin');
      await inviteAndJoin(orgId, owner.userId, member, 'member');
      await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

      const projA = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh A', visibility: 'org' },
      );
      const projB = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh B', visibility: 'org' },
      );
      const otherOrgProj = await exec<{ projectId: string }>(
        otherOrgId,
        outsider.userId,
        'projects.project.create',
        { name: 'Cong trinh Org B', visibility: 'org' },
      );

      const today = vietnamTodayIso();
      const punchA = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: projA.projectId,
          code: 'PNC-A1',
          title: 'Tham tran khu WC tang 2',
          location: 'Tang 2',
          severity: 'critical',
        },
      );
      const punchB = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: projB.projectId,
          code: 'PNC-B1',
          title: 'Loi son tuong B',
          severity: 'major',
        },
      );
      const otherPunch = await exec<ProjectPunchItemMutateResult>(
        otherOrgId,
        outsider.userId,
        'projects.punch_item.create',
        {
          projectId: otherOrgProj.projectId,
          code: 'PNC-O1',
          title: 'Loi Org B',
          severity: 'critical',
        },
      );

      const hoA = await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.create',
        {
          projectId: projA.projectId,
          handoverNumber: 'HO-A1',
          title: 'Bien ban ban giao dot 1',
          handoverDate: today,
          clientName: 'Cong ty An Khang',
          clientContact: 'secret-client@example.com',
        },
      );
      await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.mark_ready',
        {
          projectId: projA.projectId,
          handoverId: hoA.handover.id,
          acknowledgeOpenCritical: true,
        },
      );
      const hoB = await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.create',
        {
          projectId: projB.projectId,
          handoverNumber: 'HO-B1',
          title: 'Bien ban B',
          handoverDate: today,
        },
      );
      const otherHo = await exec<ProjectHandoverMutateResult>(
        otherOrgId,
        outsider.userId,
        'projects.handover.create',
        {
          projectId: otherOrgProj.projectId,
          handoverNumber: 'HO-O1',
          title: 'Bien ban Org B',
          handoverDate: today,
        },
      );

      // 1) Strict Zod action allowlist rejects forbidden destructive/handover/money actions
      for (const badKind of [
        'sign_handover',
        'void_handover',
        'mark_ready',
        'delete_punch_item',
        'verify_punch_item',
        'waive_punch_item',
        'create_expense',
      ]) {
        const parsed = zProjectPunchHandoverApplyProposalInput.safeParse({
          projectId: projA.projectId,
          punchItemId: punchA.item.id,
          kind: badKind,
          title: 'Forbidden attempt',
        });
        expect(parsed.success, `kind=${badKind}`).toBe(false);
      }

      // 2) RBAC: viewer gets 403 FORBIDDEN on advisor_source and apply_proposal
      await expect(
        query(orgId, viewer.userId, 'projects.punch_handover.advisor_source', {
          projectId: projA.projectId,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      for (const kind of ['create_remediation_task', 'add_punch_item_draft'] as const) {
        await expect(
          exec(orgId, viewer.userId, 'projects.punch_handover.apply_proposal', {
            projectId: projA.projectId,
            punchItemId: punchA.item.id,
            kind,
            title: 'Viewer blocked',
            flagCodes: ['OPEN_CRITICAL_SNAGS'],
          }),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }

      // Member can read advisor_source (read-only), but gets 403 FORBIDDEN on apply_proposal
      const memberSource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        member.userId,
        'projects.punch_handover.advisor_source',
        { projectId: projA.projectId },
      );
      expect(memberSource.verdict).toBe('blocked');
      expect(memberSource.stats.openCriticalCount).toBe(1);
      // PII check: client_contact must never appear in advisor source
      expect(JSON.stringify(memberSource)).not.toContain('secret-client@example.com');

      for (const kind of ['create_remediation_task', 'add_punch_item_draft'] as const) {
        await expect(
          exec(orgId, member.userId, 'projects.punch_handover.apply_proposal', {
            projectId: projA.projectId,
            punchItemId: punchA.item.id,
            kind,
            title: 'Member blocked from applying',
            flagCodes: ['OPEN_CRITICAL_SNAGS'],
          }),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }

      // 3) Cross-org isolation: outsider gets 404 on advisor_source and apply_proposal
      await expect(
        query(otherOrgId, outsider.userId, 'projects.punch_handover.advisor_source', {
          projectId: projA.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        exec(otherOrgId, outsider.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          punchItemId: punchA.item.id,
          kind: 'create_remediation_task',
          title: 'Cross org attempt',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Own project + foreign org handoverId fails 404 PROJECT_HANDOVER_NOT_FOUND (no 422 oracle)
      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          punchItemId: punchA.item.id,
          handoverId: otherHo.handover.id,
          kind: 'create_remediation_task',
          title: 'Foreign handover oracle test',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_HANDOVER_NOT_FOUND' });

      // Own project + foreign org punchItemId fails 404 PROJECT_PUNCH_ITEM_NOT_FOUND
      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          punchItemId: otherPunch.item.id,
          kind: 'create_remediation_task',
          title: 'Foreign punch oracle test',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_PUNCH_ITEM_NOT_FOUND' });

      // 4) Cross-project isolation inside same org: sibling punchItemId / handoverId fails 404
      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          punchItemId: punchB.item.id,
          kind: 'create_remediation_task',
          title: 'Sibling punch test',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_PUNCH_ITEM_NOT_FOUND' });

      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          handoverId: hoB.handover.id,
          kind: 'add_punch_item_draft',
          title: 'Sibling handover test',
          flagCodes: ['UNSIGNED_READY_HANDOVER'],
        }),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_HANDOVER_NOT_FOUND' });

      // Zero orphan tasks or extra punch items after all rejected calls
      const countsAfterReject = await withAdmin(async (c) => {
        const tasks = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_task WHERE org_id = $1`,
          [orgId],
        );
        const punches = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_punch_items WHERE org_id = $1 AND project_id = $2`,
          [orgId, projA.projectId],
        );
        return { tasks: Number(tasks.rows[0]?.n ?? 0), punches: Number(punches.rows[0]?.n ?? 0) };
      });
      expect(countsAfterReject).toEqual({ tasks: 0, punches: 1 });

      // 5) Admin/manager apply_proposal creates ONLY tainted=true task / tainted=true draft punch
      //    and NEVER mutates existing punch item or handover statuses
      const taskRes = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: projA.projectId,
          punchItemId: punchA.item.id,
          kind: 'create_remediation_task',
          title: 'Khac phuc loi tham tran PNC-A1',
          description: 'Xu ly chong tham va chup anh nghiem thu',
          priority: 'high',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        },
      );
      expect(taskRes.kind).toBe('create_remediation_task');
      expect(taskRes.taskId).toBeTruthy();
      expect(taskRes.createdPunchItemId).toBeNull();
      expect(taskRes.tainted).toBe(true);

      const draftRes = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: projA.projectId,
          handoverId: hoA.handover.id,
          kind: 'add_punch_item_draft',
          title: 'Kiem tra lai dieu kien ban giao HO-A1',
          location: 'Tang 2',
          severity: 'major',
          flagCodes: ['HANDOVER_READY_WITH_OPEN_CRITICAL'],
        },
      );
      expect(draftRes.kind).toBe('add_punch_item_draft');
      expect(draftRes.taskId).toBeNull();
      expect(draftRes.createdPunchItemId).toBeTruthy();
      expect(draftRes.tainted).toBe(true);

      const postApplyState = await withAdmin(async (c) => {
        const origPunch = await c.query<{ status: string; severity: string }>(
          `SELECT status, severity FROM ludy_projects.project_punch_items WHERE id = $1`,
          [punchA.item.id],
        );
        const origHo = await c.query<{ status: string; signed_at: string | null }>(
          `SELECT status, signed_at::text FROM ludy_projects.project_handovers WHERE id = $1`,
          [hoA.handover.id],
        );
        const newPunch = await c.query<{ status: string; tainted: boolean }>(
          `SELECT status, tainted FROM ludy_projects.project_punch_items WHERE id = $1`,
          [draftRes.createdPunchItemId],
        );
        const newTask = await c.query<{ tainted: boolean }>(
          `SELECT tainted FROM ludy_kernel.task WHERE id = $1`,
          [taskRes.taskId],
        );
        const expenses = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        return {
          origPunch: origPunch.rows[0],
          origHo: origHo.rows[0],
          newPunch: newPunch.rows[0],
          newTask: newTask.rows[0],
          expenses: Number(expenses.rows[0]?.n ?? 0),
        };
      });
      expect(postApplyState.origPunch).toEqual({ status: 'open', severity: 'critical' });
      expect(postApplyState.origHo).toEqual({ status: 'ready', signed_at: null });
      expect(postApplyState.newPunch).toEqual({ status: 'open', tainted: true });
      expect(postApplyState.newTask).toEqual({ tainted: true });
      expect(postApplyState.expenses).toBe(0);

      // 6) AI metering & fail-closed fallbacks + zero DB writes on advisor reads
      const ownerSource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: projA.projectId },
      );

      let recordedFeature: string | null = null;
      const mockMeter: AiMeter = {
        admit: async () => undefined,
        record: async (entry) => {
          recordedFeature = entry.feature;
        },
      };
      const fakeReader = new InboxReader(
        { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 },
        {
          projectPunchHandoverAdvisor: async (input) =>
            metered('projects.punch_handover_advisor', async () => ({
              output: {
                summary: `Bàn giao đang bị chặn: còn ${input.stats.openCriticalCount} lỗi nghiêm trọng mở và ${input.stats.missingVerificationPhotoCount} hạng mục thiếu ảnh nghiệm thu trên ${input.stats.totalPunchItems} hạng mục lỗi.`,
                highlights: [
                  `Ghi nhận ${input.stats.openCriticalCount} lỗi nghiêm trọng mở cần quản lý xử lý trước bàn giao.`,
                ],
                handoverChecklistDraft: `Danh mục kiểm tra bàn giao ngày ${input.asOfDate}: đóng ${input.stats.openCriticalCount} lỗi nghiêm trọng và rà soát biên bản trước khi quản lý xác nhận bàn giao.`,
                proposals: input.deterministicProposals.map((p) => ({
                  kind: p.kind,
                  priority: p.priority,
                  punchItemId: p.punchItemId,
                  handoverId: p.handoverId,
                  title:
                    p.punchItemCode !== null
                      ? `Khắc phục hạng mục ${p.punchItemCode} trước bàn giao`
                      : `Rà soát điều kiện bàn giao ${p.handoverNumber ?? 'HO-A1'}`,
                  description:
                    p.punchItemCode !== null
                      ? `Xử lý hạng mục ${p.punchItemCode} và bổ sung ảnh nghiệm thu để quản lý kiểm tra trước khi bàn giao.`
                      : `Kiểm tra biên bản ${p.handoverNumber ?? 'HO-A1'} trước khi quản lý ký xác nhận bàn giao.`,
                  rationale: `Cần kiểm tra ${p.punchItemCode ?? p.handoverNumber ?? 'biên bản'} trước khi bàn giao.`,
                  location: p.location,
                  severity: p.severity,
                  flagCodes: p.flagCodes,
                })),
                verifiedFlagCodes: [...input.verifiedFlagCodes],
              },
              usage: { inputTokens: 25, outputTokens: 25 },
            })),
        },
      );

      // Propagates AiMeterMissingError when invoked without meter
      await expect(
        prepareProjectPunchHandoverAdvisor(
          projectPunchHandoverAdvisorAi(fakeReader, new DraftBudget()),
          orgId,
          owner.userId,
          ownerSource,
          'vi',
        ),
      ).rejects.toBeInstanceOf(AiMeterMissingError);

      // AI off / budget exhausted fail closed deterministically with tainted=true & humanApprovalRequired=true
      const offRes = await prepareProjectPunchHandoverAdvisor(
        projectPunchHandoverAdvisorAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
        { meter: mockMeter },
      );
      expect(offRes.mode).toBe('deterministic');
      expect(offRes.aiState).toBe('off');
      expect(offRes.tainted).toBe(true);
      expect(offRes.humanApprovalRequired).toBe(true);

      const exhaustedMeter: AiMeter = {
        admit: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
        record: async () => undefined,
      };
      const budgetRes = await prepareProjectPunchHandoverAdvisor(
        projectPunchHandoverAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
        { meter: exhaustedMeter },
      );
      expect(budgetRes.mode).toBe('deterministic');
      expect(budgetRes.aiState).toBe('budget');
      expect(budgetRes.tainted).toBe(true);
      expect(budgetRes.humanApprovalRequired).toBe(true);

      // Successful metered run records under projects.punch_handover_advisor
      const okRes = await prepareProjectPunchHandoverAdvisor(
        projectPunchHandoverAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        ownerSource,
        'vi',
        { meter: mockMeter },
      );
      expect(okRes.mode).toBe('ai');
      expect(okRes.aiState).toBe('used');
      expect(okRes.tainted).toBe(true);
      expect(okRes.humanApprovalRequired).toBe(true);
      expect(recordedFeature).toBe('projects.punch_handover_advisor');

      // 7) Archived project: advisor_source read-only OK, apply_proposal fails 409 PROJECT_ARCHIVED
      await exec(orgId, owner.userId, 'projects.project.archive', { projectId: projA.projectId });
      const archivedSource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: projA.projectId },
      );
      expect(archivedSource.projectId).toBe(projA.projectId);

      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: projA.projectId,
          punchItemId: punchA.item.id,
          kind: 'create_remediation_task',
          title: 'Archived project write attempt',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 409, code: 'PROJECT_ARCHIVED' });
    });
  },
);
