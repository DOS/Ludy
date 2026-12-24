// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration & security tests for Wave 41B Slice 3 (#12616):
// Metered @Vy (gm) Material Waste & Over-Budget Consumption Audit Advisor.
// Covers:
//   - PII stripping on prompt-forwarded receipt/BOQ/site-log fields.
//   - All 5 deterministic audit categories with decimal.js money & quantity precision:
//     (1) BOQ overrun & near-budget (>= 85%), archived BOQ line, and unallocated receipt;
//     (2) Missing, draft, and 0-photo Daily Site Log evidence on pending receipts;
//     (3) Duplicate receipt number & potential duplicate delivery (same supplier/date/total);
//     (4) Unit price spike (>= 25% above project approved median) & 0-total pending receipt;
//     (5) Stale submitted receipt (> 7 days) & incomplete reference metadata.
//   - Empty & no-pending states (NO_RECEIPTS, NO_PENDING_RECEIPTS).
//   - Metered @Vy execution under 'projects.material_receipt_advisor' via withAiScope, plus
//     fail-closed deterministic fallbacks (off, forbidden, paused, budget, busy) & strict Zod validation.
//   - Strict human-approval & money boundary: tainted=true & humanApprovalRequired=true;
//     projects.material_receipt.apply_proposal creates a tainted=true project task OR tainted=true
//     project-linked audit note and NEVER approves/rejects receipts, mutates money/quantity columns,
//     or creates project_expense rows.
//   - Target-binding guards (PROJECT_MATERIAL_RECEIPT_TARGET_REQUIRED, PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH)
//     and idempotency replay without duplication.
//   - RBAC & tenancy: non-manager org members (member, viewer) get 403 FORBIDDEN on both
//     advisor_source and apply_proposal; cross-tenant IDs return 404.
//   - Archived project: advisor_source works read-only; apply_proposal fails with 409 PROJECT_ARCHIVED.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectMaterialReceiptAdvisorResult,
  zProjectMaterialReceiptApplyProposalResult,
  type ProjectMaterialReceiptApplyProposalResult,
  type ProjectMaterialReceiptMutateResult,
  type ProjectSiteLogMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  stripMaterialReceiptAdvisorPii,
  type ProjectMaterialReceiptAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectMaterialReceiptAdvisor,
  projectMaterialReceiptAdvisorAi,
} from '../src/project-material-receipts-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vietnamTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

suite(
  'Projects Wave 41B Slice 3: Metered @Vy Material Waste & Over-Budget Consumption Audit Advisor (#12616)',
  () => {
    const dbName = `ludy_test_w41b_s3_mat_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      const email = `${tag}-${randomUUID().slice(0, 8)}@w41b-s3.test`;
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

    const exec = <T>(
      orgId: string,
      userId: string,
      command: string,
      input: unknown,
      idempotencyKey: string = randomUUID(),
    ) => rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey });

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

    it('audits all deterministic material risk rules, runs metered @Vy + fallbacks, enforces money boundary on task/note applyProposal, and enforces RBAC & tenancy', async () => {
      // 0. PII scrubber check
      const scrubbed = stripMaterialReceiptAdvisorPii(
        'Lien he Anh Nguyen Van Minh 0912345678 minh@supplier.test MST 0312345678 STK 19033445566 https://supplier.test 11111111-1111-4111-8111-111111111111',
        300,
      );
      expect(scrubbed).not.toMatch(
        /0912345678|minh@supplier\.test|0312345678|19033445566|https:\/\/|11111111-1111-4111-8111-111111111111|Nguyen Van Minh/,
      );

      const owner = await person('owner', 'Tran Owner');
      const member = await person('member', 'Pham Member');
      const viewer = await person('viewer', 'Le Viewer');
      const otherOwner = await person('other-owner', 'Vo Other');

      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Material Advisor Org');
      await inviteAndJoin(orgId, owner.userId, member, 'member');
      await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

      const { orgId: otherOrgId } = await createOrg(
        rt,
        asUser(otherOwner.userId),
        'Other Material Tenant Org',
      );

      const proj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        {
          name: 'Nha pho W41B S3 - owner@example.com 0987654321',
          visibility: 'org',
          budgetCurrency: 'VND',
          budgetAmount: '200000000.00',
        },
      );
      const otherProj = await exec<{ projectId: string }>(
        otherOrgId,
        otherOwner.userId,
        'projects.project.create',
        { name: 'Other Org Project', visibility: 'org', budgetCurrency: 'VND' },
      );

      // Empty project check -> NO_RECEIPTS
      const emptySource = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: proj.projectId, locale: 'en' },
      );
      expect(emptySource.verifiedFlagCodes).toEqual(['NO_RECEIPTS']);
      expect(emptySource.stats.scannedReceiptCount).toBe(0);

      // Create 3 BOQ lines: MAT-01 (over budget), MAT-02 (near budget >= 85%), MAT-03 (archived)
      const boqOver = await exec<{ line: { id: string } }>(
        orgId,
        owner.userId,
        'projects.budget_line.create',
        {
          projectId: proj.projectId,
          code: 'MAT-01',
          name: 'Xi mang PCB40',
          category: 'other',
          plannedAmount: '10000000',
        },
      );
      const boqNear = await exec<{ line: { id: string } }>(
        orgId,
        owner.userId,
        'projects.budget_line.create',
        {
          projectId: proj.projectId,
          code: 'MAT-02',
          name: 'Cat xay to',
          category: 'other',
          plannedAmount: '10000000',
        },
      );
      const boqArchived = await exec<{ line: { id: string } }>(
        orgId,
        owner.userId,
        'projects.budget_line.create',
        {
          projectId: proj.projectId,
          code: 'MAT-03',
          name: 'Hang muc cu da luu tru',
          category: 'other',
          plannedAmount: '5000000',
        },
      );

      // Create 3 Daily Site Logs on distinct dates: draft, published 0-photo, published with photo
      const today = vietnamTodayIso();
      const dayMinus1 = shiftIsoDate(today, -1);
      const dayMinus2 = shiftIsoDate(today, -2);
      const draftLog = await exec<ProjectSiteLogMutateResult>(
        orgId,
        owner.userId,
        'projects.site_log.create',
        {
          projectId: proj.projectId,
          logDate: dayMinus2,
          title: 'Nhat ky nhap vat tu',
          summary: 'Chua phat hanh',
          status: 'draft',
        },
      );
      const publishedNoPhotoLog = await exec<ProjectSiteLogMutateResult>(
        orgId,
        owner.userId,
        'projects.site_log.create',
        {
          projectId: proj.projectId,
          logDate: dayMinus1,
          title: 'Nhat ky thieu anh',
          summary: 'Chua co anh giao hang',
          status: 'published',
        },
      );
      const publishedWithPhotoLog = await exec<ProjectSiteLogMutateResult>(
        orgId,
        owner.userId,
        'projects.site_log.create',
        {
          projectId: proj.projectId,
          logDate: today,
          title: 'Nhat ky du anh vat tu',
          summary: 'Da kiem dem day du',
          status: 'published',
        },
      );
      const photoId = randomUUID();
      await exec(orgId, owner.userId, 'projects.site_log.photo_attach', {
        photoId,
        projectId: proj.projectId,
        siteLogId: publishedWithPhotoLog.siteLog.id,
        filename: 'cement-delivery.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 2048,
        sha256: sha256Hex('w41b-s3-material-photo'),
        storageKey: `projects/${orgId}/${photoId}`,
        photoKind: 'after',
        caption: 'Anh giao hang xi mang',
        portalVisible: false,
      });

      // Receipt 1 (approved baseline): 80 bao Xi mang PCB40 @ 100,000 = 8,000,000 VND on MAT-01
      // Establishes historical approved median = 100,000.00 VND/bao and MAT-01 approved spend = 8M
      const recBaseline = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqOver.line.id,
          siteLogId: publishedWithPhotoLog.siteLog.id,
          receiptNumber: 'PN-DUP-001',
          materialName: 'Xi mang PCB40',
          unit: 'bao',
          quantity: '80',
          unitCost: '100000',
          supplierName: 'VLXD Thanh Cong - 0912345678',
          supplierContact: 'sales@vlxd.test',
          deliveryDate: today,
          status: 'submitted',
          notes: 'Dot 1 da nhap kho',
        },
      );
      await exec(orgId, owner.userId, 'projects.material_receipt.decide', {
        projectId: proj.projectId,
        receiptId: recBaseline.receipt.id,
        decision: 'approve',
        recordExpense: true,
        expectedUpdatedAt: recBaseline.receipt.updatedAt,
      });

      // Only approved receipts so far -> NO_PENDING_RECEIPTS
      const noPendingSource = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      expect(noPendingSource.verifiedFlagCodes).toContain('NO_PENDING_RECEIPTS');

      // Receipt 2 (submitted on MAT-01): 40 bao Xi mang PCB40 @ 140,000 = 5,600,000 VND
      // Triggers:
      // - BOQ_OVER_BUDGET on MAT-01 (8M + 5.6M = 13.6M > 10M)
      // - MISSING_SITE_LOG (no siteLogId)
      // - DUPLICATE_RECEIPT_NUMBER ('PN-DUP-001' matches recBaseline)
      // - UNIT_PRICE_SPIKE (140k vs 100k baseline = +40.00% >= 25%)
      // - STALE_SUBMITTED_RECEIPT (aged 10 days below)
      const recSpike = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqOver.line.id,
          receiptNumber: 'PN-DUP-001',
          materialName: 'Xi mang PCB40',
          unit: 'bao',
          quantity: '40',
          unitCost: '140000',
          supplierName: 'VLXD Thanh Cong',
          deliveryDate: dayMinus1,
          status: 'submitted',
          notes: 'Bo sung tang 2',
        },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_material_receipt
             SET updated_at = now() - interval '10 days', created_at = now() - interval '10 days'
           WHERE org_id = $1 AND id = $2`,
          [orgId, recSpike.receipt.id],
        );
      });

      // Receipt 3 & 4 (on MAT-02): two identical deliveries from same supplier/date/total (4,500,000 each -> 9M / 10M = 90% -> BOQ_NEAR_BUDGET)
      // Different receipt numbers so POTENTIAL_DUPLICATE_DELIVERY triggers!
      // Receipt 3 linked to draftLog -> DRAFT_SITE_LOG; Receipt 4 linked to publishedNoPhotoLog -> SITE_LOG_NO_PHOTOS
      await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqNear.line.id,
          siteLogId: draftLog.siteLog.id,
          receiptNumber: 'PN-CAT-01',
          materialName: 'Cat xay to',
          unit: 'm3',
          quantity: '15',
          unitCost: '300000',
          supplierName: 'VLXD Song Dong Nai',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqNear.line.id,
          siteLogId: publishedNoPhotoLog.siteLog.id,
          receiptNumber: 'PN-CAT-02',
          materialName: 'Cat xay to',
          unit: 'm3',
          quantity: '15',
          unitCost: '300000',
          supplierName: 'VLXD Song Dong Nai',
          deliveryDate: today,
          status: 'submitted',
        },
      );

      // Receipt 5: linked to boqArchived (then archive boqArchived -> BOQ_LINE_ARCHIVED), plus 0 unitCost -> ZERO_TOTAL_RECEIPT
      const recArchivedBoq = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          budgetLineId: boqArchived.line.id,
          siteLogId: publishedWithPhotoLog.siteLog.id,
          receiptNumber: 'PN-ZERO-01',
          materialName: 'Gach men bo sung',
          unit: 'thung',
          quantity: '10',
          unitCost: '0',
          supplierName: 'VLXD Hoa Phat',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      await exec(orgId, owner.userId, 'projects.budget_line.update', {
        projectId: proj.projectId,
        budgetLineId: boqArchived.line.id,
        status: 'archived',
      });

      // Receipt 6: unallocated (no budgetLineId -> BOQ_UNALLOCATED) + missing receiptNumber & supplierName (-> INCOMPLETE_RECEIPT_REFERENCE)
      const recUnallocated = await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: proj.projectId,
          siteLogId: publishedWithPhotoLog.siteLog.id,
          materialName: 'Day thep buoc',
          unit: 'kg',
          quantity: '25',
          unitCost: '22000',
          deliveryDate: today,
          status: 'draft',
        },
      );

      // 1. Query deterministic advisor source as manager (owner)
      const source = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: proj.projectId, locale: 'vi' },
      );

      expect(source.projectName).not.toMatch(/owner@example\.com|0987654321/);
      expect(source.deterministicClarificationChecklist).not.toMatch(
        /owner@example\.com|0987654321/,
      );
      const baselineInSource = source.receipts.find((r) => r.id === recBaseline.receipt.id);
      expect(baselineInSource?.supplierName).not.toContain('0912345678');

      expect(source.verifiedFlagCodes).toEqual(
        expect.arrayContaining([
          'BOQ_OVER_BUDGET',
          'BOQ_NEAR_BUDGET',
          'BOQ_LINE_ARCHIVED',
          'BOQ_UNALLOCATED',
          'MISSING_SITE_LOG',
          'DRAFT_SITE_LOG',
          'SITE_LOG_NO_PHOTOS',
          'DUPLICATE_RECEIPT_NUMBER',
          'POTENTIAL_DUPLICATE_DELIVERY',
          'UNIT_PRICE_SPIKE',
          'ZERO_TOTAL_RECEIPT',
          'STALE_SUBMITTED_RECEIPT',
          'INCOMPLETE_RECEIPT_REFERENCE',
        ]),
      );
      expect(source.stats.scannedReceiptCount).toBe(6);
      expect(source.stats.pendingReceiptCount).toBe(5);
      expect(source.stats.approvedReceiptCount).toBe(1);
      expect(source.deterministicProposals.length).toBeGreaterThanOrEqual(2);
      for (const p of source.deterministicProposals) {
        expect(p.tainted).toBe(true);
        expect(p.humanApprovalRequired).toBe(true);
      }
      // Verify both proposal kinds exist when notes app is installed
      expect(
        source.deterministicProposals.some((p) => p.kind === 'create_verification_task'),
      ).toBe(true);
      expect(source.deterministicProposals.some((p) => p.kind === 'create_audit_note')).toBe(true);

      // 2. Scoped query for single receipt
      const scopedSource = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        {
          projectId: proj.projectId,
          receiptId: recSpike.receipt.id,
          locale: 'en',
        },
      );
      expect(scopedSource.receiptId).toBe(recSpike.receipt.id);
      expect(scopedSource.receipts).toHaveLength(1);
      expect(scopedSource.verifiedFlagCodes).toEqual(
        expect.arrayContaining([
          'BOQ_OVER_BUDGET',
          'MISSING_SITE_LOG',
          'DUPLICATE_RECEIPT_NUMBER',
          'UNIT_PRICE_SPIKE',
          'STALE_SUBMITTED_RECEIPT',
        ]),
      );

      // 3. Metered @Vy execution via withAiScope + fallback states (off, forbidden, paused, budget, busy)
      const meteredOps: string[] = [];
      const mockMeter: AiMeter = {
        admit: async () => undefined,
        record: async (entry) => {
          meteredOps.push(entry.feature);
        },
      };
      const testAiConfig = {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'test-key',
        model: 'test-model',
        maxRetries: 0,
      };
      const fakeReader = new InboxReader(testAiConfig, {
        projectMaterialReceiptAdvisor: async (input) =>
          metered('projects.material_receipt_advisor', async () => ({
            output: {
              summary: `Rà soát ${input.stats.scannedReceiptCount} phiếu nhập vật tư (${input.stats.pendingReceiptCount} phiếu chờ duyệt) trên ${input.stats.scannedBoqLineCount} hạng mục BOQ phát hiện ${input.stats.criticalCount} điểm nghiêm trọng và ${input.stats.warnCount} cảnh báo.`,
              highlights: [
                `Ghi nhận ${input.stats.boqRiskCount} hạng mục BOQ rủi ro và ${input.stats.missingEvidenceReceiptCount} phiếu thiếu bằng chứng hiện trường.`,
                `Có ${input.stats.duplicateRiskCount} phiếu nghi ngờ trùng lặp và ${input.stats.priceAnomalyCount} phiếu bất thường đơn giá.`,
              ],
              clarificationChecklistDraft: `Danh mục làm rõ vật tư ngày ${input.asOfDate}: xác minh ${input.stats.criticalCount} điểm nghiêm trọng và ${input.stats.missingEvidenceReceiptCount} phiếu thiếu nhật ký công trường trước khi phê duyệt.`,
              proposals: input.deterministicProposals.map((p) => ({
                kind: p.kind,
                priority: p.priority,
                receiptId: p.receiptId,
                budgetLineId: p.budgetLineId,
                title:
                  p.receiptLabel !== null
                    ? `Xác minh phiếu vật tư ${p.receiptLabel}`
                    : `Biên bản đối soát hạng mục BOQ ${p.budgetLineCode ?? 'MAT-01'}`,
                description:
                  p.receiptLabel !== null
                    ? `Kiểm tra chứng từ giao hàng, nhật ký công trường và đơn giá cho ${p.receiptLabel} trước khi quản lý quyết định.`
                    : `Tổng hợp nguyên nhân vượt định mức BOQ ${p.budgetLineCode ?? 'MAT-01'} để quản lý phê duyệt.`,
                rationale: `Cần xác minh ${p.receiptLabel ?? p.budgetLineCode ?? 'BOQ'} trước khi quản lý quyết định.`,
                flagCodes: p.flagCodes,
              })),
              verifiedFlagCodes: input.verifiedFlagCodes,
            },
            usage: { inputTokens: 210, outputTokens: 140 },
          })),
      });

      const aiOk = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        source,
        'vi',
        { meter: mockMeter },
      );
      expect(zProjectMaterialReceiptAdvisorResult.parse(aiOk).mode).toBe('ai');
      expect(aiOk.aiState).toBe('used');
      expect(aiOk.tainted).toBe(true);
      expect(aiOk.humanApprovalRequired).toBe(true);
      expect(meteredOps).toEqual(['projects.material_receipt_advisor']);

      // Off fallback
      const offRes = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        source,
        'en',
        { meter: mockMeter },
      );
      expect(zProjectMaterialReceiptAdvisorResult.parse(offRes).mode).toBe('deterministic');
      expect(offRes.aiState).toBe('off');
      expect(offRes.fallbackReason).toBe('off');
      expect(offRes.notice).toBeTruthy();

      // Forbidden & paused fallbacks
      const forbiddenRes = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        { ...source, aiAllowed: false },
        'vi',
        { meter: mockMeter },
      );
      expect(forbiddenRes.aiState).toBe('forbidden');

      const pausedRes = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        { ...source, aiStopped: true },
        'vi',
        { meter: mockMeter },
      );
      expect(pausedRes.aiState).toBe('paused');

      // Budget exhausted fallback
      const budgetReader = new InboxReader(testAiConfig, {
        projectMaterialReceiptAdvisor: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
      });
      const budgetRes = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(budgetReader, new DraftBudget()),
        orgId,
        owner.userId,
        source,
        'vi',
        { meter: mockMeter },
      );
      expect(budgetRes.aiState).toBe('budget');

      // Busy (rate limit) fallback
      const busyBudget = new DraftBudget({ perUserPerMinute: 1 });
      const heldSlot = busyBudget.take(orgId, owner.userId);
      expect(heldSlot.allowed).toBe(true);
      try {
        const busyRes = await prepareProjectMaterialReceiptAdvisor(
          projectMaterialReceiptAdvisorAi(fakeReader, busyBudget),
          orgId,
          owner.userId,
          source,
          'vi',
          { meter: mockMeter },
        );
        expect(busyRes.aiState).toBe('busy');
      } finally {
        if (heldSlot.allowed) heldSlot.release();
      }

      // 4. Apply proposals via Runtime.execute(): BOTH create_verification_task AND create_audit_note
      const expensesBefore = await withAdmin(async (c) => {
        const r = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1 AND project_id = $2`,
          [orgId, proj.projectId],
        );
        return Number(r.rows[0].cnt);
      });

      const taskProposal = aiOk.proposals.find((p) => p.kind === 'create_verification_task')!;
      const noteProposal = aiOk.proposals.find((p) => p.kind === 'create_audit_note')!;
      expect(taskProposal).toBeDefined();
      expect(noteProposal).toBeDefined();

      const taskIdemKey = `w41b-s3-task-${randomUUID()}`;
      const appliedTask = await exec<ProjectMaterialReceiptApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.apply_proposal',
        {
          projectId: proj.projectId,
          receiptId: taskProposal.receiptId,
          budgetLineId: taskProposal.budgetLineId,
          kind: taskProposal.kind,
          title: taskProposal.title,
          description: taskProposal.description,
          priority: taskProposal.priority,
          flagCodes: taskProposal.flagCodes,
        },
        taskIdemKey,
      );
      expect(zProjectMaterialReceiptApplyProposalResult.parse(appliedTask).tainted).toBe(true);
      expect(appliedTask.taskId).toBeTruthy();
      expect(appliedTask.noteId).toBeNull();

      // Idempotent replay returns identical taskId without duplicating tasks
      const appliedTaskReplay = await exec<ProjectMaterialReceiptApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.apply_proposal',
        {
          projectId: proj.projectId,
          receiptId: taskProposal.receiptId,
          budgetLineId: taskProposal.budgetLineId,
          kind: taskProposal.kind,
          title: taskProposal.title,
          description: taskProposal.description,
          priority: taskProposal.priority,
          flagCodes: taskProposal.flagCodes,
        },
        taskIdemKey,
      );
      expect(appliedTaskReplay.taskId).toBe(appliedTask.taskId);

      // Apply create_audit_note proposal
      const noteIdemKey = `w41b-s3-note-${randomUUID()}`;
      const appliedNote = await exec<ProjectMaterialReceiptApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.apply_proposal',
        {
          projectId: proj.projectId,
          receiptId: noteProposal.receiptId,
          budgetLineId: noteProposal.budgetLineId,
          kind: noteProposal.kind,
          title: noteProposal.title,
          description: noteProposal.description,
          priority: noteProposal.priority,
          flagCodes: noteProposal.flagCodes,
        },
        noteIdemKey,
      );
      expect(zProjectMaterialReceiptApplyProposalResult.parse(appliedNote).tainted).toBe(true);
      expect(appliedNote.noteId).toBeTruthy();
      expect(appliedNote.taskId).toBeNull();

      // Verify target-binding guards: missing target, flag-target mismatch, receipt-BOQ mismatch
      await expect(
        exec(orgId, owner.userId, 'projects.material_receipt.apply_proposal', {
          projectId: proj.projectId,
          kind: 'create_verification_task',
          title: 'Missing target',
          priority: 'high',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_MATERIAL_RECEIPT_TARGET_REQUIRED', status: 422 });

      await expect(
        exec(orgId, owner.userId, 'projects.material_receipt.apply_proposal', {
          projectId: proj.projectId,
          budgetLineId: boqOver.line.id,
          kind: 'create_verification_task',
          title: 'Receipt flag without receiptId',
          priority: 'high',
          flagCodes: ['UNIT_PRICE_SPIKE'],
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH', status: 422 });

      await expect(
        exec(orgId, owner.userId, 'projects.material_receipt.apply_proposal', {
          projectId: proj.projectId,
          receiptId: recSpike.receipt.id,
          budgetLineId: boqNear.line.id,
          kind: 'create_verification_task',
          title: 'Receipt belongs to MAT-01, not MAT-02',
          priority: 'high',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH', status: 422 });

      // Cross-BOQ scope mismatch on advisor_source also fails with 422
      await expect(
        query(orgId, owner.userId, 'projects.material_receipt.advisor_source', {
          projectId: proj.projectId,
          receiptId: recSpike.receipt.id,
          budgetLineId: boqNear.line.id,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH', status: 422 });

      // Scoped to unallocated receipt must NOT leak unrelated project BOQ overrun findings
      const unallocatedScoped = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        {
          projectId: proj.projectId,
          receiptId: recUnallocated.receipt.id,
          locale: 'en',
        },
      );
      expect(unallocatedScoped.boqLines).toHaveLength(0);
      expect(unallocatedScoped.verifiedFlagCodes).toEqual(
        expect.arrayContaining(['BOQ_UNALLOCATED', 'INCOMPLETE_RECEIPT_REFERENCE']),
      );
      expect(unallocatedScoped.verifiedFlagCodes).not.toContain('BOQ_OVER_BUDGET');

      // Own receiptId + foreign/non-existent budgetLineId must return 404 (never 422 mismatch leak)
      const otherBoq = await exec<{ line: { id: string } }>(
        otherOrgId,
        otherOwner.userId,
        'projects.budget_line.create',
        {
          projectId: otherProj.projectId,
          code: 'OTH-01',
          name: 'Other Tenant BOQ',
          category: 'other',
          plannedAmount: '1000000',
        },
      );
      await expect(
        query(orgId, owner.userId, 'projects.material_receipt.advisor_source', {
          projectId: proj.projectId,
          receiptId: recSpike.receipt.id,
          budgetLineId: otherBoq.line.id,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_BUDGET_LINE_NOT_FOUND', status: 404 });

      // Verify task & note are tainted=true, replay did not duplicate, receipts untouched, expenses untouched
      await withAdmin(async (c) => {
        const taskRows = await c.query(
          `SELECT id, tainted, title FROM ludy_kernel.task WHERE org_id = $1 AND title = $2`,
          [orgId, taskProposal.title],
        );
        expect(taskRows.rows).toHaveLength(1);
        expect(taskRows.rows[0]?.id).toBe(appliedTask.taskId);
        expect(taskRows.rows[0]?.tainted).toBe(true);

        const noteRows = await c.query(
          `SELECT id, tainted, title FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
          [orgId, appliedNote.noteId],
        );
        expect(noteRows.rows).toHaveLength(1);
        expect(noteRows.rows[0]?.tainted).toBe(true);

        const spikeRow = await c.query(
          `SELECT status, quantity, unit_cost, total_amount, expense_id
           FROM ludy_projects.project_material_receipt
           WHERE org_id = $1 AND id = $2`,
          [orgId, recSpike.receipt.id],
        );
        expect(spikeRow.rows[0]?.status).toBe('submitted');
        expect(Number(spikeRow.rows[0]?.quantity)).toBe(40);
        expect(Number(spikeRow.rows[0]?.unit_cost)).toBe(140_000);
        expect(Number(spikeRow.rows[0]?.total_amount)).toBe(5_600_000);
        expect(spikeRow.rows[0]?.expense_id).toBeNull();

        const archivedRecRow = await c.query(
          `SELECT status, expense_id FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2`,
          [orgId, recArchivedBoq.receipt.id],
        );
        expect(archivedRecRow.rows[0]?.status).toBe('submitted');
        expect(archivedRecRow.rows[0]?.expense_id).toBeNull();

        const expAfter = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1 AND project_id = $2`,
          [orgId, proj.projectId],
        );
        expect(Number(expAfter.rows[0].cnt)).toBe(expensesBefore);
      });

      // 5. Strict RBAC: non-manager member & viewer get FORBIDDEN on both advisor_source and apply_proposal
      for (const nonMgr of [member, viewer]) {
        await expect(
          query(orgId, nonMgr.userId, 'projects.material_receipt.advisor_source', {
            projectId: proj.projectId,
          }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        await expect(
          exec(orgId, nonMgr.userId, 'projects.material_receipt.apply_proposal', {
            projectId: proj.projectId,
            receiptId: recSpike.receipt.id,
            budgetLineId: boqOver.line.id,
            kind: 'create_verification_task',
            title: 'Unauthorized apply',
            priority: 'high',
          }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }

      // 6. Cross-tenant isolation: otherOrgId cannot read or apply against orgId's project/receipt/BOQ (404)
      await expect(
        query(otherOrgId, otherOwner.userId, 'projects.material_receipt.advisor_source', {
          projectId: proj.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        query(otherOrgId, otherOwner.userId, 'projects.material_receipt.advisor_source', {
          projectId: otherProj.projectId,
          receiptId: recSpike.receipt.id,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        exec(otherOrgId, otherOwner.userId, 'projects.material_receipt.apply_proposal', {
          projectId: otherProj.projectId,
          receiptId: recSpike.receipt.id,
          kind: 'create_verification_task',
          title: 'Cross-tenant hijack',
          priority: 'high',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // 7. Archived project: read-only advisor_source succeeds, apply_proposal fails with 409 PROJECT_ARCHIVED
      await exec(orgId, owner.userId, 'projects.project.archive', { projectId: proj.projectId });
      const archivedSource = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: proj.projectId },
      );
      expect(archivedSource.stats.scannedReceiptCount).toBe(6);

      await expect(
        exec(orgId, owner.userId, 'projects.material_receipt.apply_proposal', {
          projectId: proj.projectId,
          receiptId: recSpike.receipt.id,
          kind: 'create_verification_task',
          title: 'Apply on archived project',
          priority: 'high',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

      // 8. Large BOQ project (> 50 lines): line #52 overrun & line #53 archived receipt are still detected
      const largeProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Large BOQ Project', visibility: 'org', budgetCurrency: 'VND' },
      );
      let line52Id = '';
      let line53Id = '';
      for (let i = 1; i <= 53; i += 1) {
        const res = await exec<{ line: { id: string } }>(
          orgId,
          owner.userId,
          'projects.budget_line.create',
          {
            projectId: largeProj.projectId,
            code: `L-${String(i).padStart(3, '0')}`,
            name: `BOQ Line ${i}`,
            category: 'other',
            plannedAmount: '1000000',
          },
        );
        if (i === 52) line52Id = res.line.id;
        if (i === 53) line53Id = res.line.id;
      }
      await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: largeProj.projectId,
          budgetLineId: line52Id,
          receiptNumber: 'PN-L52',
          materialName: 'Thep xay dung D16',
          unit: 'tan',
          quantity: '1',
          unitCost: '2500000',
          supplierName: 'VLXD L52',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      await exec<ProjectMaterialReceiptMutateResult>(
        orgId,
        owner.userId,
        'projects.material_receipt.create',
        {
          projectId: largeProj.projectId,
          budgetLineId: line53Id,
          receiptNumber: 'PN-L53',
          materialName: 'Gach ong tuynel',
          unit: 'vien',
          quantity: '100',
          unitCost: '2000',
          supplierName: 'VLXD L53',
          deliveryDate: today,
          status: 'submitted',
        },
      );
      await exec(orgId, owner.userId, 'projects.budget_line.update', {
        projectId: largeProj.projectId,
        budgetLineId: line53Id,
        status: 'archived',
      });

      // Also create 32 non-duplicate draft receipts (> 30 prompt receipt cap) so both BOQ and
      // receipt prompt-cap prioritization paths are exercised under metered AI mode without
      // flooding the 25-finding cap with 32 identical-amount duplicate-delivery critical flags.
      for (let i = 1; i <= 32; i += 1) {
        await exec<ProjectMaterialReceiptMutateResult>(
          orgId,
          owner.userId,
          'projects.material_receipt.create',
          {
            projectId: largeProj.projectId,
            budgetLineId: line52Id,
            receiptNumber: `PN-BULK-${String(i).padStart(3, '0')}`,
            materialName: `Vat tu phu ${i}`,
            unit: 'cai',
            quantity: '1',
            unitCost: String(10000 + i * 100),
            supplierName: `VLXD Bulk ${i}`,
            deliveryDate: today,
            status: 'draft',
          },
        );
      }

      const largeSource = await query<ProjectMaterialReceiptAdvisorSource>(
        orgId,
        owner.userId,
        'projects.material_receipt.advisor_source',
        { projectId: largeProj.projectId, locale: 'en' },
      );
      expect(largeSource.receipts.length).toBeGreaterThan(30);
      expect(largeSource.verifiedFlagCodes).toEqual(
        expect.arrayContaining(['BOQ_OVER_BUDGET', 'BOQ_LINE_ARCHIVED']),
      );
      expect(largeSource.deterministicFindings.some((f) => f.budgetLineCode === 'L-052')).toBe(
        true,
      );
      expect(largeSource.deterministicFindings.some((f) => f.budgetLineCode === 'L-053')).toBe(
        true,
      );
      // AI orchestrator must cap prompt inputs cleanly and still succeed on > 50 BOQ lines & > 30 receipts
      const largeAi = await prepareProjectMaterialReceiptAdvisor(
        projectMaterialReceiptAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        largeSource,
        'vi',
        { meter: mockMeter },
      );
      expect(zProjectMaterialReceiptAdvisorResult.parse(largeAi).mode).toBe('ai');
    }, 120_000);
  },
);
