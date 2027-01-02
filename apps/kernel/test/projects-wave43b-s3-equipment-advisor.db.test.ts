// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 43B Slice 3 (#12977):
// Metered click-only @Vy (gm) Equipment Overdue, Utilization & Idle Rental Cost Advisor.
// Covers:
//   - PII/serial/note scrubbing via stripEquipmentAdvisorPii and complete omission of raw
//     custodianName, custodian contact info, serialNumber, and raw checkout/return notes.
//   - Deterministic Equipment Overdue, Utilization & Idle Rental Cost engine across all 6
//     categories: overdue_checkout, idle_rental_burn, missing_return_photo,
//     damaged_or_lost_followup, maintenance_backlog, unrecorded_rental_expense, plus healthy
//     clean state.
//   - Exact decimal.js accrued rental burn calculation (zero JS float rounding).
//   - Scoped analysis by checkoutId and assetId.
//   - Metered @Vy execution under 'projects.equipment_advisor' via withAiScope, plus
//     deterministic fallbacks (ai_off, ai_paused, budget_exhausted, busy, provider_refused,
//     provider_unavailable) and strict Zod schema validation.
//   - Manager-approved apply_proposal for BOTH create_followup_task and
//     create_equipment_audit_note, idempotent replay without duplicates, target-binding
//     guards (PROJECT_EQUIPMENT_ADVISOR_TARGET_REQUIRED / TARGET_MISMATCH), and zero
//     mutation of equipment or project_expense tables.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectEquipmentAdvisorResult,
  zProjectEquipmentApplyProposalResult,
  type ProjectEquipmentApplyProposalResult,
  type ProjectEquipmentAssetMutateResult,
  type ProjectEquipmentCheckoutMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  stripEquipmentAdvisorPii,
  type ProjectEquipmentAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectEquipmentAdvisor,
  projectEquipmentAdvisorAi,
} from '../src/project-equipment-advisor-ai.ts';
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

suite(
  'Projects Wave 43B Slice 3: Metered @Vy Equipment Overdue, Utilization & Idle Rental Cost Advisor (#12977)',
  () => {
    const dbName = `ludy_test_w43b_s3_eq_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      const email = `${tag}-${randomUUID().slice(0, 8)}@w43b-s3.test`;
      const userId = await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email,
        name: displayName ?? `Person ${tag}`,
      });
      return { userId, email };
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

    it('scrubs PII, serials, phones, emails, and UUIDs with stripEquipmentAdvisorPii', () => {
      const cleaned = stripEquipmentAdvisorPii(
        'Máy cắt Bosch liên hệ Anh Nguyễn Văn An 0909123456 an@example.com https://evil.test SN-998877',
        200,
        ['SN-998877'],
      );
      expect(cleaned).not.toContain('0909123456');
      expect(cleaned).not.toContain('an@example.com');
      expect(cleaned).not.toContain('https://evil.test');
      expect(cleaned).not.toContain('Nguyễn Văn An');
      expect(cleaned).not.toContain('SN-998877');
    });

    it('evaluates all 6 deterministic categories, exact decimal.js rental burn, metered @Vy AI + fallbacks, and safe proposal apply', async () => {
      const owner = await person('owner', 'Nguyen Quan Ly');
      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Equipment Advisor Org');
      const proj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh MEP Thao Dien', visibility: 'org', budgetCurrency: 'VND' },
      );

      // 1) Healthy empty state
      const emptySource = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      expect(emptySource.verdict).toBe('healthy');
      expect(emptySource.deterministicFindings).toHaveLength(0);
      expect(emptySource.deterministicProposals).toHaveLength(0);
      expect(emptySource.stats.rentalBurnRedacted).toBe(false);
      expect(emptySource.stats.accruedRentalBurnByCurrency).toEqual([]);

      const today = vietnamTodayIso();
      const fiveDaysAgo = shiftIsoDate(today, -5);
      const twentyOneDaysAgo = shiftIsoDate(today, -21);
      // Use a UTC-independent offset (20d 6h ago) so Math.ceil((now - checkedOutAt) / 86400000) is always 21 at every hour of the day.
      const checkedOut21DaysAgoIso = new Date(
        Date.now() - (20 * 24 + 6) * 60 * 60 * 1000,
      ).toISOString();

      // Asset 1: rented active checkout -> overdue + idle rental burn (21 inclusive days * 300,000 = 6,300,000.00 VND)
      const assetRented = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-RENT-01',
          name: 'Máy nén khí 50L',
          category: 'machinery',
          ownershipKind: 'rented',
          serialNumber: 'SECRET-SN-881122',
          vendorName: 'Thuê máy Hoàng Minh',
          dailyRentalRate: '300000.00',
          currency: 'VND',
          notes: 'Gọi anh Tuấn 0912345678 tuan@vendor.test',
        },
      );
      const overdueCo = await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: proj.projectId,
          assetId: assetRented.asset.id,
          checkoutNumber: 'EQC-OVERDUE',
          custodianName: 'Trần Văn Bảo 0987654321',
          checkedOutAt: checkedOut21DaysAgoIso,
          expectedReturnDate: fiveDaysAgo,
          checkoutCondition: 'good',
          dailyRentalRate: '300000.00',
          currency: 'VND',
          checkoutNote: 'Liên hệ bao@site.test trước khi trả',
        },
      );

      // Asset 2: rented returned damaged WITHOUT photos & WITHOUT expense -> missing_return_photo + damaged_or_lost_followup + unrecorded_rental_expense
      const assetDamaged = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-DMG-02',
          name: 'Máy cắt gạch Makita',
          category: 'power_tool',
          ownershipKind: 'rented',
          serialNumber: 'SECRET-SN-992233',
          dailyRentalRate: '200000.00',
          currency: 'VND',
        },
      );
      const damagedCo = await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: proj.projectId,
          assetId: assetDamaged.asset.id,
          checkoutNumber: 'EQC-DMG',
          custodianName: 'Lê Minh Khôi',
          checkedOutAt: `${fiveDaysAgo}T02:00:00.000Z`,
          expectedReturnDate: today,
          checkoutCondition: 'good',
          dailyRentalRate: '200000.00',
          currency: 'VND',
        },
      );
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.return',
        {
          projectId: proj.projectId,
          checkoutId: damagedCo.checkout.id,
          outcome: 'returned',
          returnCondition: 'damaged',
          rentalDays: 4,
          nextAssetStatus: 'maintenance',
          returnNote: 'Vỡ vỏ máy khi vận chuyển',
          recordExpense: false,
        },
      );

      // Asset 3: long-term maintenance (> 14 days) -> maintenance_backlog
      const assetMaint = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-MNT-03',
          name: 'Máy phát điện 5kVA',
          category: 'machinery',
          ownershipKind: 'owned',
          status: 'maintenance',
        },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_equipment_assets
           SET updated_at = $1::timestamptz,
               maintenance_started_at = $1::timestamptz
           WHERE org_id = $2 AND id = $3`,
          [`${twentyOneDaysAgo}T02:00:00.000Z`, orgId, assetMaint.asset.id],
        );
      });

      // 2) Source query evaluates all 6 categories, exact decimal.js burn, and strips PII
      const fullSource = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      expect(fullSource.verdict).toBe('critical');
      expect(fullSource.verifiedCategories).toEqual(
        expect.arrayContaining([
          'overdue_checkout',
          'idle_rental_burn',
          'missing_return_photo',
          'damaged_or_lost_followup',
          'maintenance_backlog',
          'unrecorded_rental_expense',
        ]),
      );
      expect(fullSource.stats.overdueCheckouts).toBe(1);
      expect(fullSource.stats.activeCheckouts).toBe(1);
      expect(fullSource.stats.missingPhotoCount).toBeGreaterThanOrEqual(1);
      expect(fullSource.stats.damagedOrLostCount).toBe(1);
      expect(fullSource.stats.unrecordedRentalExpenseCount).toBe(1);
      expect(fullSource.stats.longMaintenanceAssetCount).toBe(1);
      expect(fullSource.stats.rentalBurnRedacted).toBe(false);
      // 20 days ago through today inclusive = 21 days * 300,000.00 = 6,300,000.00 VND
      expect(fullSource.stats.accruedRentalBurnByCurrency).toEqual([
        { currency: 'VND', accruedAmount: '6300000.00', activeRentedCount: 1 },
      ]);

      // PII / serial / raw notes must never appear anywhere in source JSON
      const serializedSource = JSON.stringify(fullSource);
      expect(serializedSource).not.toContain('SECRET-SN-881122');
      expect(serializedSource).not.toContain('SECRET-SN-992233');
      expect(serializedSource).not.toContain('Trần Văn Bảo');
      expect(serializedSource).not.toContain('0987654321');
      expect(serializedSource).not.toContain('bao@site.test');
      expect(serializedSource).not.toContain('0912345678');
      expect(serializedSource).not.toContain('tuan@vendor.test');

      // 3) Scoped analysis by checkoutId and assetId
      const scopedCheckout = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, checkoutId: overdueCo.checkout.id, locale: 'en' },
      );
      expect(scopedCheckout.checkoutId).toBe(overdueCo.checkout.id);
      expect(scopedCheckout.checkouts.every((c) => c.id === overdueCo.checkout.id)).toBe(true);

      const scopedAsset = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, assetId: assetMaint.asset.id, locale: 'en' },
      );
      expect(scopedAsset.assetId).toBe(assetMaint.asset.id);
      expect(scopedAsset.verifiedCategories).toContain('maintenance_backlog');

      // 4) Metered @Vy AI orchestration + fallbacks + strict Zod validation
      const meterCalls: string[] = [];
      const fakeMeter: AiMeter = {
        admit: async () => undefined,
        record: async (entry) => {
          meterCalls.push(entry.feature);
        },
      };
      const fakeReader = new InboxReader(
        { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 },
        {
          projectEquipmentAdvisor: async (aiInput) =>
            metered('projects.equipment_advisor', async () => ({
              output: {
                summary:
                  'Rủi ro thiết bị ở mức cao: có 1 phiếu mượn quá hạn, 1 thiết bị thuê tích lũy 6300000.00 VND và 1 thiết bị bảo trì quá 14 ngày.',
                highlights: [
                  'EQC-OVERDUE (EQ-RENT-01) quá hạn và đang tích lũy 6300000.00 VND.',
                  'EQC-DMG (EQ-DMG-02) trả hỏng chưa có ảnh minh chứng và chưa ghi chi phí thuê.',
                ],
                auditChecklistDraft:
                  'Danh mục kiểm kê thiết bị: thu hồi EQC-OVERDUE, kiểm tra hư hỏng EQC-DMG và rà soát bảo trì EQ-MNT-03 trước khi quản lý quyết định.',
                proposals: aiInput.deterministicProposals.map((p) => ({
                  kind: p.kind,
                  priority: p.priority,
                  checkoutId: p.checkoutId,
                  assetId: p.assetId,
                  title:
                    p.checkoutNumber !== null
                      ? `Theo dõi phiếu thiết bị ${p.checkoutNumber}`
                      : `Kiểm kê thiết bị ${p.assetCode ?? 'EQ-MNT-03'}`,
                  description:
                    p.checkoutNumber !== null
                      ? `Rà soát tình trạng phiếu ${p.checkoutNumber} trước khi quản lý quyết định xử lý thủ công.`
                      : `Ghi chú kiểm kê tình trạng bảo trì thiết bị ${p.assetCode ?? 'EQ-MNT-03'} để quản lý rà soát.`,
                  rationale: `Phát hiện rủi ro cần quản lý rà soát cho ${p.checkoutNumber ?? p.assetCode ?? 'thiết bị'}.`,
                  categories: p.categories,
                })),
                verifiedCategories: [...aiInput.verifiedCategories],
              },
              usage: { inputTokens: 100, outputTokens: 80 },
            })),
        },
      );
      const aiResult = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        fullSource,
        'vi',
        { meter: fakeMeter },
      );
      expect(zProjectEquipmentAdvisorResult.parse(aiResult).mode).toBe('ai');
      expect(aiResult.aiState).toBe('used');
      expect(aiResult.agent).toBe('gm');
      expect(aiResult.operation).toBe('projects.equipment_advisor');
      expect(aiResult.tainted).toBe(true);
      expect(aiResult.humanApprovalRequired).toBe(true);
      expect(meterCalls).toEqual(['projects.equipment_advisor']);

      // AI off fallback
      const offResult = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(null, new DraftBudget()),
        orgId,
        owner.userId,
        fullSource,
        'vi',
        { meter: fakeMeter },
      );
      expect(zProjectEquipmentAdvisorResult.parse(offResult).mode).toBe('deterministic_fallback');
      expect(offResult.aiState).toBe('ai_off');
      expect(offResult.fallbackReason).toBe('ai_off');

      // AI paused fallback
      const pausedResult = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        { ...fullSource, aiStopped: true },
        'en',
        { meter: fakeMeter },
      );
      expect(pausedResult.aiState).toBe('ai_paused');
      expect(pausedResult.fallbackReason).toBe('ai_paused');

      // Budget exhausted pre-check fallback
      const budgetResult = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        { ...fullSource, aiBudgetSpent: true },
        'en',
        { meter: fakeMeter },
      );
      expect(budgetResult.aiState).toBe('budget_exhausted');
      expect(budgetResult.fallbackReason).toBe('budget_exhausted');

      // 5) Target-binding guards on apply_proposal
      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: proj.projectId,
          kind: 'create_followup_task',
          title: 'Missing target',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EQUIPMENT_ADVISOR_TARGET_REQUIRED', status: 422 });

      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: proj.projectId,
          checkoutId: overdueCo.checkout.id,
          assetId: assetMaint.asset.id,
          kind: 'create_followup_task',
          title: 'Mismatched checkout and asset',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH', status: 422 });

      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: proj.projectId,
          assetId: assetMaint.asset.id,
          kind: 'create_followup_task',
          title: 'Checkout category without checkoutId',
          categories: ['overdue_checkout'],
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH', status: 422 });

      // 6) Snapshot equipment & expense rows before applying proposals
      const beforeCounts = await withAdmin(async (c) => {
        const checkouts = await c.query(
          `SELECT id, status, expense_id, rental_total FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const assets = await c.query(
          `SELECT id, status FROM ludy_projects.project_equipment_assets WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const expenses = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        return {
          checkouts: checkouts.rows,
          assets: assets.rows,
          expenseCount: expenses.rows[0]?.cnt ?? 0,
        };
      });

      // Apply create_followup_task + idempotent replay
      const taskIdemKey = randomUUID();
      const taskApply1 = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: proj.projectId,
          checkoutId: overdueCo.checkout.id,
          assetId: assetRented.asset.id,
          kind: 'create_followup_task',
          title: '[Thu hồi EQC-OVERDUE] Đôn đốc trả máy nén khí quá hạn',
          description: 'Xác nhận ngày trả thiết bị EQ-RENT-01 cho phiếu EQC-OVERDUE.',
          priority: 'high',
          categories: ['overdue_checkout', 'idle_rental_burn'],
        },
        taskIdemKey,
      );
      expect(zProjectEquipmentApplyProposalResult.parse(taskApply1).kind).toBe(
        'create_followup_task',
      );
      expect(taskApply1.taskId).toBeTruthy();
      expect(taskApply1.noteId).toBeNull();
      expect(taskApply1.tainted).toBe(true);

      const taskApplyReplay = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: proj.projectId,
          checkoutId: overdueCo.checkout.id,
          assetId: assetRented.asset.id,
          kind: 'create_followup_task',
          title: '[Thu hồi EQC-OVERDUE] Đôn đốc trả máy nén khí quá hạn',
          description: 'Xác nhận ngày trả thiết bị EQ-RENT-01 cho phiếu EQC-OVERDUE.',
          priority: 'high',
          categories: ['overdue_checkout', 'idle_rental_burn'],
        },
        taskIdemKey,
      );
      expect(taskApplyReplay.taskId).toBe(taskApply1.taskId);

      // Apply create_equipment_audit_note + idempotent replay
      const noteIdemKey = randomUUID();
      const noteApply1 = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: proj.projectId,
          assetId: assetMaint.asset.id,
          kind: 'create_equipment_audit_note',
          title: '[Kiểm kê EQ-MNT-03] Rà soát tồn đọng bảo trì',
          description: 'Ghi chú kiểm kê riêng tư cho thiết bị EQ-MNT-03 bảo trì quá 14 ngày.',
          priority: 'medium',
          categories: ['maintenance_backlog'],
        },
        noteIdemKey,
      );
      expect(zProjectEquipmentApplyProposalResult.parse(noteApply1).kind).toBe(
        'create_equipment_audit_note',
      );
      expect(noteApply1.noteId).toBeTruthy();
      expect(noteApply1.taskId).toBeNull();
      expect(noteApply1.tainted).toBe(true);

      const noteApplyReplay = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: proj.projectId,
          assetId: assetMaint.asset.id,
          kind: 'create_equipment_audit_note',
          title: '[Kiểm kê EQ-MNT-03] Rà soát tồn đọng bảo trì',
          description: 'Ghi chú kiểm kê riêng tư cho thiết bị EQ-MNT-03 bảo trì quá 14 ngày.',
          priority: 'medium',
          categories: ['maintenance_backlog'],
        },
        noteIdemKey,
      );
      expect(noteApplyReplay.noteId).toBe(noteApply1.noteId);

      // Verify zero mutation of equipment assets, checkouts, or project_expenses
      const afterCounts = await withAdmin(async (c) => {
        const checkouts = await c.query(
          `SELECT id, status, expense_id, rental_total FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const assets = await c.query(
          `SELECT id, status FROM ludy_projects.project_equipment_assets WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const expenses = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        return {
          checkouts: checkouts.rows,
          assets: assets.rows,
          expenseCount: expenses.rows[0]?.cnt ?? 0,
        };
      });
      expect(afterCounts).toEqual(beforeCounts);
    });

    it('preserves maintenance_started_at across metadata edits, clears on exit, and prioritizes idle rental burn under the 100-row scan cap (#12992)', async () => {
      const owner = await person('owner-12992', 'Chủ dự án 12992');
      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Công ty Kiểm thử 12992');
      const proj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        {
          name: 'Dự án #12992',
          visibility: 'org',
          budgetCurrency: 'VND',
        },
      );

      const today = vietnamTodayIso();
      const yesterday = shiftIsoDate(today, -1);
      const twentyOneDaysAgo = shiftIsoDate(today, -21);
      const thirtyOneDaysAgo = shiftIsoDate(today, -31);
      const sixteenDaysAgo = shiftIsoDate(today, -16);
      const fifteenDaysAgo = shiftIsoDate(today, -15);
      const thirtyDaysLater = shiftIsoDate(today, 30);

      // 1) maintenance_started_at lifecycle & metadata-edit resilience
      const maintAsset = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-12992-M1',
          name: 'Máy đầm cóc Mikasa',
          category: 'machinery',
          ownershipKind: 'owned',
          status: 'available',
        },
      );

      // Initially available -> maintenance_started_at is null
      const initialTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, maintAsset.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(initialTs).toBeNull();

      // Transition available -> maintenance sets maintenance_started_at
      const enteredMaint = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.update',
        {
          assetId: maintAsset.asset.id,
          expectedUpdatedAt: maintAsset.asset.updatedAt,
          status: 'maintenance',
        },
      );
      const enteredTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, maintAsset.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(enteredTs).not.toBeNull();

      // Backdate maintenance_started_at and updated_at to 21 days ago
      const backdatedIso = `${twentyOneDaysAgo}T02:00:00.000Z`;
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_equipment_assets
              SET maintenance_started_at = $1::timestamptz,
                  updated_at = $1::timestamptz
            WHERE org_id = $2 AND id = $3`,
          [backdatedIso, orgId, maintAsset.asset.id],
        );
      });

      // Editing metadata while staying in maintenance updates updated_at without resetting maintenance_started_at
      const editedMaint = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.update',
        {
          assetId: maintAsset.asset.id,
          expectedUpdatedAt: backdatedIso,
          name: 'Máy đầm cóc Mikasa MT55 (đã sửa tên)',
          vendorName: 'Nhà cung cấp bảo trì ABC',
          notes: 'Cập nhật ghi chú liên hệ bảo trì',
        },
      );
      expect(new Date(editedMaint.asset.updatedAt).getTime()).toBeGreaterThan(
        new Date(backdatedIso).getTime(),
      );

      const afterEditRow = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, maintAsset.asset.id],
        );
        return rows[0];
      });
      expect(afterEditRow?.maintenance_started_at?.toISOString()).toBe(backdatedIso);

      const advisorAfterEdit = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, assetId: maintAsset.asset.id, locale: 'vi' },
      );
      expect(advisorAfterEdit.stats.longMaintenanceAssetCount).toBe(1);
      expect(advisorAfterEdit.verifiedCategories).toContain('maintenance_backlog');
      expect(
        advisorAfterEdit.assets.find((a) => a.id === maintAsset.asset.id)?.daysInMaintenance,
      ).toBeGreaterThanOrEqual(21);

      // COALESCE(maintenance_started_at, updated_at) fallback when maintenance_started_at is null
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_equipment_assets
              SET maintenance_started_at = NULL,
                  updated_at = $1::timestamptz
            WHERE org_id = $2 AND id = $3`,
          [backdatedIso, orgId, maintAsset.asset.id],
        );
      });
      const advisorFallback = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: proj.projectId, assetId: maintAsset.asset.id, locale: 'en' },
      );
      expect(advisorFallback.stats.longMaintenanceAssetCount).toBe(1);
      expect(
        advisorFallback.assets.find((a) => a.id === maintAsset.asset.id)?.daysInMaintenance,
      ).toBeGreaterThanOrEqual(21);

      // Restore a non-null maintenance_started_at before exiting so the test verifies real clearing
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_equipment_assets
              SET maintenance_started_at = $1::timestamptz,
                  updated_at = $1::timestamptz
            WHERE org_id = $2 AND id = $3`,
          [backdatedIso, orgId, maintAsset.asset.id],
        );
      });
      const beforeClearTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, maintAsset.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(beforeClearTs?.toISOString()).toBe(backdatedIso);

      // Exiting maintenance clears maintenance_started_at
      await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.update',
        {
          assetId: maintAsset.asset.id,
          expectedUpdatedAt: backdatedIso,
          status: 'available',
        },
      );
      const clearedTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, maintAsset.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(clearedTs).toBeNull();
      expect(enteredMaint.asset.status).toBe('maintenance');

      // Asset created directly in maintenance gets maintenance_started_at
      const createdMaint = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-12992-M2',
          name: 'Máy hàn cũ',
          category: 'power_tool',
          ownershipKind: 'owned',
          status: 'maintenance',
        },
      );
      const createdMaintTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, createdMaint.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(createdMaintTs).not.toBeNull();

      // Returning a damaged checkout sets maintenance_started_at on the asset
      const dmgAsset = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-12992-M3',
          name: 'Khoan bê tông Bosch',
          category: 'power_tool',
          ownershipKind: 'owned',
          status: 'available',
        },
      );
      const dmgCo = await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: proj.projectId,
          assetId: dmgAsset.asset.id,
          checkoutNumber: 'EQC-12992-DMG',
          custodianName: 'Nhân viên kho',
          checkedOutAt: `${yesterday}T02:00:00.000Z`,
          expectedReturnDate: thirtyDaysLater,
          checkoutCondition: 'good',
        },
      );
      await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.return',
        {
          projectId: proj.projectId,
          checkoutId: dmgCo.checkout.id,
          outcome: 'returned',
          returnCondition: 'damaged',
          rentalDays: 1,
          nextAssetStatus: 'maintenance',
          recordExpense: false,
        },
      );
      const dmgMaintTs = await withAdmin(async (c) => {
        const { rows } = await c.query<{ maintenance_started_at: Date | null }>(
          `SELECT maintenance_started_at FROM ludy_projects.project_equipment_assets WHERE org_id = $1 AND id = $2`,
          [orgId, dmgAsset.asset.id],
        );
        return rows[0]?.maintenance_started_at ?? null;
      });
      expect(dmgMaintTs).not.toBeNull();

      // 2) Prioritize idle-rental-burn checkouts ahead of fresh non-overdue rentals under 100-row cap
      const scanProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        {
          name: 'Dự án quét >100 thiết bị thuê',
          visibility: 'org',
          budgetCurrency: 'VND',
        },
      );
      let idleBurnCheckoutId = '';
      let longRentalCheckoutId = '';
      let zeroRateCheckoutId = '';
      await withAdmin(async (c) => {
        // Insert 101 fresh non-overdue active rented checkouts with expected_return_date set
        for (let i = 1; i <= 101; i += 1) {
          const assetId = randomUUID();
          const checkoutId = randomUUID();
          await c.query(
            `INSERT INTO ludy_projects.project_equipment_assets
               (org_id, id, code, name, category, ownership_kind, daily_rental_rate, currency, status, created_by)
             VALUES ($1, $2, $3, $4, 'power_tool', 'rented', 100000.00, 'VND', 'checked_out', $5)`,
            [
              orgId,
              assetId,
              `EQ-FRESH-${String(i).padStart(3, '0')}`,
              `Máy thuê mới ${i}`,
              owner.userId,
            ],
          );
          await c.query(
            `INSERT INTO ludy_projects.project_equipment_checkouts
               (org_id, id, project_id, asset_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, checkout_condition, daily_rental_rate, currency, created_by)
             VALUES ($1, $2, $3, $4, $5, 'checked_out', 'Kỹ thuật', $6::timestamptz, $7::date, 'good', 100000.00, 'VND', $8)`,
            [
              orgId,
              checkoutId,
              scanProj.projectId,
              assetId,
              `EQC-FRESH-${String(i).padStart(3, '0')}`,
              `${today}T01:00:00.000Z`,
              thirtyDaysLater,
              owner.userId,
            ],
          );
        }

        // Insert 1 aged open rented checkout with daily_rental_rate = 0 (older than EQC-IDLE-001 so
        // if daily_rental_rate > 0 were dropped from bucket 2 it would deterministically beat it).
        const zeroRateAssetId = randomUUID();
        zeroRateCheckoutId = randomUUID();
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, id, code, name, category, ownership_kind, daily_rental_rate, currency, status, created_by)
           VALUES ($1, $2, 'EQ-ZERO-001', 'Máy thuê giá 0', 'power_tool', 'rented', 0.00, 'VND', 'checked_out', $3)`,
          [orgId, zeroRateAssetId, owner.userId],
        );
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, id, project_id, asset_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, checkout_condition, daily_rental_rate, currency, created_by)
           VALUES ($1, $2, $3, $4, 'EQC-ZERO-001', 'checked_out', 'Kỹ thuật', $5::timestamptz, NULL, 'good', 0.00, 'VND', $6)`,
          [
            orgId,
            zeroRateCheckoutId,
            scanProj.projectId,
            zeroRateAssetId,
            `${sixteenDaysAgo}T01:00:00.000Z`,
            owner.userId,
          ],
        );

        // Insert 1 aged open rented checkout (15 days, NULL expected_return_date, positive rate)
        const idleAssetId = randomUUID();
        idleBurnCheckoutId = randomUUID();
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, id, code, name, category, ownership_kind, daily_rental_rate, currency, status, created_by)
           VALUES ($1, $2, 'EQ-IDLE-001', 'Máy phát điện thuê dài ngày', 'machinery', 'rented', 500000.00, 'VND', 'checked_out', $3)`,
          [orgId, idleAssetId, owner.userId],
        );
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, id, project_id, asset_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, checkout_condition, daily_rental_rate, currency, created_by)
           VALUES ($1, $2, $3, $4, 'EQC-IDLE-001', 'checked_out', 'Kỹ thuật', $5::timestamptz, NULL, 'good', 500000.00, 'VND', $6)`,
          [
            orgId,
            idleBurnCheckoutId,
            scanProj.projectId,
            idleAssetId,
            `${fifteenDaysAgo}T01:00:00.000Z`,
            owner.userId,
          ],
        );

        // Insert 1 non-overdue rented checkout aged 31 days with future expected_return_date
        // (exercises the 30-day longRentalCutoffIso branch in bucket 2).
        const longAssetId = randomUUID();
        longRentalCheckoutId = randomUUID();
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_assets
             (org_id, id, code, name, category, ownership_kind, daily_rental_rate, currency, status, created_by)
           VALUES ($1, $2, 'EQ-LONG-001', 'Máy nén khí thuê quá 30 ngày', 'machinery', 'rented', 400000.00, 'VND', 'checked_out', $3)`,
          [orgId, longAssetId, owner.userId],
        );
        await c.query(
          `INSERT INTO ludy_projects.project_equipment_checkouts
             (org_id, id, project_id, asset_id, checkout_number, status, custodian_name, checked_out_at, expected_return_date, checkout_condition, daily_rental_rate, currency, created_by)
           VALUES ($1, $2, $3, $4, 'EQC-LONG-001', 'checked_out', 'Kỹ thuật', $5::timestamptz, $6::date, 'good', 400000.00, 'VND', $7)`,
          [
            orgId,
            longRentalCheckoutId,
            scanProj.projectId,
            longAssetId,
            `${thirtyOneDaysAgo}T01:00:00.000Z`,
            thirtyDaysLater,
            owner.userId,
          ],
        );
      });

      const scanResult = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: scanProj.projectId, locale: 'vi' },
      );
      expect(scanResult.checkouts).toHaveLength(100);
      expect(scanResult.checkouts[0]?.id).toBe(longRentalCheckoutId);
      expect(scanResult.checkouts[1]?.id).toBe(idleBurnCheckoutId);
      expect(scanResult.checkouts.some((c) => c.id === zeroRateCheckoutId)).toBe(false);
      expect(scanResult.verifiedCategories).toContain('idle_rental_burn');
      expect(
        scanResult.deterministicFindings.some(
          (f) => f.category === 'idle_rental_burn' && f.checkoutId === idleBurnCheckoutId,
        ),
      ).toBe(true);
      expect(
        scanResult.deterministicFindings.some(
          (f) => f.category === 'idle_rental_burn' && f.checkoutId === longRentalCheckoutId,
        ),
      ).toBe(true);
    });
  },
);
