// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 41B Slice 3 (#12616):
// Metered @Vy Material Waste & Over-Budget Consumption Audit Advisor.
// Covers:
//   - Manager-only RBAC (assertCanManage + caller RLS): non-manager org members (member, viewer)
//     are rejected 403 FORBIDDEN on both projects.material_receipt.advisor_source and
//     projects.material_receipt.apply_proposal (task and audit-note kinds) even on org projects.
//   - Cross-org tenant isolation: outsider in another org gets 404 on advisor_source and
//     apply_proposal against another tenant's projectId, receiptId, or budgetLineId; combining
//     an own receiptId with a foreign budgetLineId fails 404 PROJECT_BUDGET_LINE_NOT_FOUND
//     (no cross-tenant 422 oracle leak), with zero orphan tasks or notes created.
//   - Cross-project target isolation: passing a sibling project's receiptId or budgetLineId
//     within the same org fails 404 with zero orphan tasks or notes created.
//   - Private audit-note confidentiality (ADR-0037): create_audit_note on an org-visible project
//     always stores the note with visibility='private' and tainted=true, omits noteId from
//     org-wide audit_event rows (recording noteVisibility='private'), and remains unreadable
//     to ordinary org members via notes.note.get (404) and notes.note.list.
//   - Money & approval boundary: apply_proposal creates tainted=true tasks/notes and NEVER
//     approves/rejects receipts, modifies receipt quantity/unit_cost/total_amount/expense_id,
//     or creates project_expense rows.
//   - Archived project write refusal: advisor_source remains read-only for owner/admin (403 for
//     member/viewer), while apply_proposal fails 409 PROJECT_ARCHIVED with zero writes.
//   - AI metering & zero-write read invariant: prepareProjectMaterialReceiptAdvisor propagates
//     AiMeterMissingError fail-closed, records under 'projects.material_receipt_advisor', and
//     performs strict ZERO DB writes on advisor reads.
// Part of the invariant suite: keep self-contained (import only workspace packages, app code
// under test, and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiMeterMissingError, InboxReader, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectMaterialReceiptApplyProposalResult,
  ProjectMaterialReceiptMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectMaterialReceiptAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  prepareProjectMaterialReceiptAdvisor,
  projectMaterialReceiptAdvisorAi,
} from '../../src/project-material-receipts-advisor-ai.ts';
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
  'invariant (#12616): Wave 41B S3 material receipt advisor RBAC, tenancy, private audit notes, money boundary, and fail-closed AI metering',
  () => {
    const dbName = `ludy_inv_w41b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

      const shipped = ['kernel', 'projects', 'notes'] as const;
      rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
        commands: [
          ...buildKernelCommands({ shippedModules: shipped }),
          ...notesCommands,
          ...projectsCommands,
        ],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
          }),
          ...notesQueries,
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

    it('enforces manager-only RBAC, cross-org & cross-project isolation, private audit notes (ADR-0037), money boundary, archived write refusal, and fail-closed AI metering', async () => {
      const owner = await person('owner', 'Tran Owner');
      const admin = await person('admin', 'Le Admin');
      const member = await person('member', 'Pham Member');
      const viewer = await person('viewer', 'Vo Viewer');
      const outsider = await person('outsider', 'Outsider Owner');

      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Material Inv Org A');
      const { orgId: otherOrgId } = await createOrg(
        rt,
        asUser(outsider.userId),
        'Material Inv Org B',
      );
      await inviteAndJoin(orgId, owner.userId, admin, 'admin');
      await inviteAndJoin(orgId, owner.userId, member, 'member');
      await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

      const proj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh A', visibility: 'org', budgetCurrency: 'VND' },
      );
      const secondProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh B', visibility: 'org', budgetCurrency: 'VND' },
      );
      const otherOrgProj = await exec<{ projectId: string }>(
        otherOrgId,
        outsider.userId,
        'projects.project.create',
        { name: 'Cong trinh Org B', visibility: 'org', budgetCurrency: 'VND' },
      );

      const boqA = await exec<{ line: { id: string } }>(
        orgId,
        owner.userId,
        'projects.budget_line.create',
        {
          projectId: proj.projectId,
          code: 'MAT-01',
          name: 'Xi mang PCB40',
          category: 'other',
          plannedAmount: '5000000',
        },
      );
      const boqB = await exec<{ line: { id: string } }>(
        orgId,
        owner.userId,
        'projects.budget_line.create',
        {
          projectId: secondProj.projectId,
          code: 'MAT-B1',
          name: 'Cat xay B',
          category: 'other',
          plannedAmount: '5000000',
        },
      );
      const otherBoq = await exec<{ line: { id: string } }>(
        otherOrgId,
        outsider.userId,
        'projects.budget_line.create',
        {
          projectId: otherOrgProj.projectId,
          code: 'OTH-01',
          name: 'BOQ Org B',
          category: 'other',
          plannedAmount: '5000000',
        },
      );

      const today = vietnamTodayIso();
      const recA = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqA.line.id,
          receiptNumber: 'PN-INV-001',
          materialName: 'Xi mang PCB40',
          unit: 'bao',
          quantity: '100',
          unitCost: '85000',
          supplierName: 'VLXD A',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      const recB = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: secondProj.projectId,
          budgetLineId: boqB.line.id,
          receiptNumber: 'PN-INV-B01',
          materialName: 'Cat xay B',
          unit: 'm3',
          quantity: '10',
          unitCost: '250000',
          supplierName: 'VLXD B',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      const otherRec = await exec<ProjectMaterialReceiptMutateResult>(
        otherOrgId,
        outsider.userId,
        'projects.material_receipt.create',
        {
          projectId: otherOrgProj.projectId,
          budgetLineId: otherBoq.line.id,
          receiptNumber: 'PN-OTH-001',
          materialName: 'Thep Org B',
          unit: 'tan',
          quantity: '2',
          unitCost: '1500000',
          supplierName: 'VLXD Org B',
          deliveryDate: today,
          status: 'submitted',
        },
      );

      const countRows = () =>
        withAdmin(async (c) => {
          const receipts = await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_projects.project_material_receipt WHERE org_id = $1`,
            [orgId],
          );
          const expenses = await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_projects.project_expense WHERE org_id = $1`,
            [orgId],
          );
          const tasks = await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`,
            [orgId],
          );
          const notes = await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_notes.note WHERE org_id = $1`,
            [orgId],
          );
          const audit = await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgId],
          );
          return {
            receipts: Number(receipts.rows[0]!.n),
            expenses: Number(expenses.rows[0]!.n),
            tasks: Number(tasks.rows[0]!.n),
            notes: Number(notes.rows[0]!.n),
            audit: Number(audit.rows[0]!.n),
          };
        });

      // 1. Manager-only RBAC: member and viewer refused 403 FORBIDDEN on read and both apply kinds
      for (const nonMgr of [member, viewer]) {
        await expect(
          query(orgId, nonMgr.userId, 'projects.material_receipt.advisor_source', {
            projectId: proj.projectId,
          }),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

        await expect(
          exec<ProjectMaterialReceiptApplyProposalResult>(
            orgId,
            nonMgr.userId,
            'projects.material_receipt.apply_proposal',
            {
              projectId: proj.projectId,
              receiptId: recA.receipt.id,
              budgetLineId: boqA.line.id,
              kind: 'create_verification_task',
              title: 'Non-manager task blocked',
              priority: 'high',
            },
          ),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

        await expect(
          exec<ProjectMaterialReceiptApplyProposalResult>(
            orgId,
            nonMgr.userId,
            'projects.material_receipt.apply_proposal',
            {
              projectId: proj.projectId,
              budgetLineId: boqA.line.id,
              kind: 'create_audit_note',
              title: 'Non-manager note blocked',
              priority: 'high',
            },
          ),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }

      // 2. Cross-org tenant isolation (404, zero oracle leaks, zero orphan tasks/notes)
      const beforeCrossCalls = await countRows();
      await expect(
        query(otherOrgId, outsider.userId, 'projects.material_receipt.advisor_source', {
          projectId: proj.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        query(otherOrgId, outsider.userId, 'projects.material_receipt.advisor_source', {
          projectId: otherOrgProj.projectId,
          receiptId: recA.receipt.id,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        query(otherOrgId, outsider.userId, 'projects.material_receipt.advisor_source', {
          projectId: otherOrgProj.projectId,
          budgetLineId: boqA.line.id,
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Own receiptId + foreign tenant budgetLineId must return 404 (never 422 mismatch oracle)
      await expect(
        query(orgId, owner.userId, 'projects.material_receipt.advisor_source', {
          projectId: proj.projectId,
          receiptId: recA.receipt.id,
          budgetLineId: otherBoq.line.id,
        }),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_BUDGET_LINE_NOT_FOUND' });

      await expect(
        exec<ProjectMaterialReceiptApplyProposalResult>(
          otherOrgId,
          outsider.userId,
          'projects.material_receipt.apply_proposal',
          {
            projectId: proj.projectId,
            receiptId: recA.receipt.id,
            kind: 'create_verification_task',
            title: 'Cross-org project hijack',
            priority: 'high',
          },
        ),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        exec<ProjectMaterialReceiptApplyProposalResult>(
          orgId,
          owner.userId,
          'projects.material_receipt.apply_proposal',
          {
            projectId: proj.projectId,
            receiptId: otherRec.receipt.id,
            kind: 'create_verification_task',
            title: 'Cross-org receipt hijack',
            priority: 'high',
          },
        ),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_MATERIAL_RECEIPT_NOT_FOUND' });

      // 3. Cross-project target isolation within same org (404, zero orphan tasks/notes)
      await expect(
        exec<ProjectMaterialReceiptApplyProposalResult>(
          orgId,
          owner.userId,
          'projects.material_receipt.apply_proposal',
          {
            projectId: proj.projectId,
            receiptId: recB.receipt.id,
            kind: 'create_verification_task',
            title: 'Cross-project receipt hijack',
            priority: 'high',
          },
        ),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_MATERIAL_RECEIPT_NOT_FOUND' });

      await expect(
        exec<ProjectMaterialReceiptApplyProposalResult>(
          orgId,
          owner.userId,
          'projects.material_receipt.apply_proposal',
          {
            projectId: proj.projectId,
            budgetLineId: boqB.line.id,
            kind: 'create_audit_note',
            title: 'Cross-project BOQ hijack',
            priority: 'high',
          },
        ),
      ).rejects.toMatchObject({ status: 404, code: 'PROJECT_BUDGET_LINE_NOT_FOUND' });

      const afterCrossCalls = await countRows();
      expect(afterCrossCalls.tasks).toBe(beforeCrossCalls.tasks);
      expect(afterCrossCalls.notes).toBe(beforeCrossCalls.notes);

      // 4. Manager-only audit note confidentiality (ADR-0037):
      // Even on an org-visible project, create_audit_note saves visibility='private', tainted=true,
      // omits noteId from audit_event, and ordinary members cannot read or list the note.
      const appliedNote = await exec<ProjectMaterialReceiptApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.apply_proposal',
        {
          projectId: proj.projectId,
          budgetLineId: boqA.line.id,
          kind: 'create_audit_note',
          title: 'Doi soat vuot du toan MAT-01',
          description: 'Tong chi 8500000.00 VND vuot du toan 5000000.00 VND.',
          priority: 'high',
          flagCodes: ['BOQ_OVER_BUDGET'],
        },
      );
      expect(appliedNote.noteId).toBeTruthy();
      expect(appliedNote.tainted).toBe(true);

      // Approving manager can read their private audit note
      const ownerNote = await query<{ id: string; visibility: string; tainted: boolean }>(
        orgId,
        owner.userId,
        'notes.note.get',
        { noteId: appliedNote.noteId },
      );
      expect(ownerNote.visibility).toBe('private');
      expect(ownerNote.tainted).toBe(true);

      // Ordinary member with whole-org Notes access MUST NOT read or list manager-only audit note
      await expect(
        query(orgId, member.userId, 'notes.note.get', { noteId: appliedNote.noteId }),
      ).rejects.toMatchObject({ status: 404 });
      const [memberSharedNotes, memberMineNotes] = await Promise.all([
        query<Array<{ id: string }>>(orgId, member.userId, 'notes.note.list', { view: 'shared' }),
        query<Array<{ id: string }>>(orgId, member.userId, 'notes.note.list', { view: 'mine' }),
      ]);
      expect(memberSharedNotes.some((n) => n.id === appliedNote.noteId)).toBe(false);
      expect(memberMineNotes.some((n) => n.id === appliedNote.noteId)).toBe(false);

      // ADR-0037: audit_event for private audit note must omit noteId and record noteVisibility='private'
      await withAdmin(async (c) => {
        const auditRes = await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
           WHERE org_id = $1
             AND command = 'projects.material_receipt.apply_proposal'
             AND outcome = 'ok'
           ORDER BY occurred_at DESC LIMIT 1`,
          [orgId],
        );
        expect(auditRes.rows).toHaveLength(1);
        expect(auditRes.rows[0]!.detail.noteVisibility).toBe('private');
        expect(auditRes.rows[0]!.detail.noteId).toBeUndefined();
        expect(JSON.stringify(auditRes.rows[0]!.detail)).not.toContain(appliedNote.noteId);
      });

      // 5. Money & approval boundary + tainted task invariant
      const appliedTask = await exec<ProjectMaterialReceiptApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.material_receipt.apply_proposal',
        {
          projectId: proj.projectId,
          receiptId: recA.receipt.id,
          budgetLineId: boqA.line.id,
          kind: 'create_verification_task',
          title: 'Xac minh phieu PN-INV-001',
          priority: 'high',
          flagCodes: ['MISSING_SITE_LOG'],
        },
      );
      expect(appliedTask.taskId).toBeTruthy();
      expect(appliedTask.tainted).toBe(true);

      await withAdmin(async (c) => {
        const taskRow = await c.query<{ tainted: boolean }>(
          `SELECT tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
          [orgId, appliedTask.taskId],
        );
        expect(taskRow.rows[0]?.tainted).toBe(true);

        const recRow = await c.query<{
          status: string;
          quantity: string;
          unit_cost: string;
          total_amount: string;
          expense_id: string | null;
        }>(
          `SELECT status, quantity::text, unit_cost::text, total_amount::text, expense_id
           FROM ludy_projects.project_material_receipt
           WHERE org_id = $1 AND id = $2`,
          [orgId, recA.receipt.id],
        );
        expect(recRow.rows[0]?.status).toBe('submitted');
        expect(Number(recRow.rows[0]?.quantity)).toBe(100);
        expect(Number(recRow.rows[0]?.unit_cost)).toBe(85_000);
        expect(Number(recRow.rows[0]?.total_amount)).toBe(8_500_000);
        expect(recRow.rows[0]?.expense_id).toBeNull();

        const expRes = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        expect(Number(expRes.rows[0]!.n)).toBe(0);
      });

      // 6. Fail-closed AI metering & strict ZERO DB writes on advisor reads
      const source = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      const countsBeforeAi = await countRows();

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
          projectMaterialReceiptAdvisor: async (input) =>
            metered('projects.material_receipt_advisor', async () => ({
              output: {
                summary: `Rà soát ${input.stats.scannedReceiptCount} phiếu nhập vật tư.`,
                highlights: [`Có ${input.stats.criticalCount} điểm nghiêm trọng.`],
                clarificationChecklistDraft: `Danh mục làm rõ ngày ${input.asOfDate}.`,
                proposals: [],
                verifiedFlagCodes: [...input.verifiedFlagCodes],
              },
              usage: { inputTokens: 25, outputTokens: 25 },
            })),
        },
      );

      await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        source,
        'vi',
        { meter: mockMeter },
      );
      expect(recordedFeature).toBe('projects.material_receipt_advisor');

      // Missing meter MUST propagate AiMeterMissingError (never silent fallback)
      await expect(
        prepareProjectMaterialReceiptAdvisor(
          projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
          orgId,
          owner.userId,
          source,
          'vi',
        ),
      ).rejects.toThrow(AiMeterMissingError);

      expect(await countRows()).toEqual(countsBeforeAi);

      // 7. Archived project: read-only advisor_source allowed for owner/admin (403 for member/viewer),
      //    apply_proposal refused 409 PROJECT_ARCHIVED with zero writes
      await exec(orgId, owner.userId, 'projects.project.archive', { projectId: proj.projectId });
      const [archivedOwner, archivedAdmin] = await Promise.all([
        query<ProjectMaterialReceiptAdvisorSource>(
          orgId,
          owner.userId,
          'projects.material_receipt.advisor_source',
          { projectId: proj.projectId },
        ),
        query<ProjectMaterialReceiptAdvisorSource>(
          orgId,
          admin.userId,
          'projects.material_receipt.advisor_source',
          { projectId: proj.projectId },
        ),
      ]);
      expect(archivedOwner.stats.scannedReceiptCount).toBe(1);
      expect(archivedAdmin.stats.scannedReceiptCount).toBe(1);

      for (const nonMgr of [member, viewer]) {
        await expect(
          query(orgId, nonMgr.userId, 'projects.material_receipt.advisor_source', {
            projectId: proj.projectId,
          }),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }

      const beforeArchivedApply = await countRows();
      await expect(
        exec<ProjectMaterialReceiptApplyProposalResult>(
          orgId,
          owner.userId,
          'projects.material_receipt.apply_proposal',
          {
            projectId: proj.projectId,
            receiptId: recA.receipt.id,
            kind: 'create_verification_task',
            title: 'Archived project blocked',
            priority: 'high',
          },
        ),
      ).rejects.toMatchObject({ status: 409, code: 'PROJECT_ARCHIVED' });
      expect((await countRows()).tasks).toBe(beforeArchivedApply.tasks);
    }, 60_000);
  },
);
