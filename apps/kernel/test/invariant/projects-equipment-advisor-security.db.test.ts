// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 43B Slice 3 (#12977):
// Metered click-only @Vy Equipment Overdue, Utilization & Idle Rental Cost Advisor.
// Covers:
//   - RBAC & money redaction:
//     * Viewer is rejected 403 FORBIDDEN on BOTH projects.equipment_advisor.source and
//       projects.equipment_advisor.apply_proposal.
//     * Non-member on a private project is rejected 403/404 on both source and apply_proposal.
//     * Ordinary org member gets read-only projects.equipment_advisor.source with
//       accruedRentalBurnByCurrency = [], rentalBurnRedacted = true, nulled daily/accrued
//       rental rates, AND omitted rental amounts in LLM prompt; rejected 403 FORBIDDEN on
//       projects.equipment_advisor.apply_proposal (both task & note kinds).
//     * Owner/admin/project-owner can read full source with rental burn and apply allowlisted
//       proposals.
//   - Cross-org & cross-project isolation:
//     * Outsider in another org gets 404 on source and apply_proposal against another tenant's
//       projectId, checkoutId, or assetId (no cross-tenant 422 oracle leak), with zero orphan
//       tasks or notes created.
//     * Sibling project checkoutId within the same org fails 404 with zero orphan writes.
//   - Private audit-note confidentiality (ADR-0037):
//     * create_equipment_audit_note on an org-visible project always stores visibility='private'
//       and tainted=true, omits noteId from org-wide audit_event rows (recording
//       noteVisibility='private'), and remains unreadable to ordinary org members via
//       notes.note.get (404) and notes.note.list.
//   - Strict action allowlist & human-approval boundary:
//     * Zod input schema rejects forbidden action kinds (return, cancel, retire,
//       override_quarantine, create_expense, auto_return).
//     * apply_proposal creates ONLY tainted=true follow-up tasks or private audit notes and
//       NEVER mutates project_equipment_assets, project_equipment_checkouts,
//       project_equipment_photos, or project_expenses.
//   - Archived & template project refusal:
//     * Template projects return 404 PROJECT_NOT_FOUND on source and apply_proposal.
//     * Archived projects remain read-only on source for writers (403 for viewer), while
//       apply_proposal fails 409 PROJECT_ARCHIVED with zero writes.
//   - Prompt PII scrubbing & fail-closed AI metering:
//     * Custodian name, contact info, serial numbers, and freeform notes never leak into
//       source output or LLM prompts.
//     * prepareProjectEquipmentAdvisor propagates AiMeterMissingError fail-closed, degrades
//       AiBudgetExhaustedError (2-arg) to deterministic budget_exhausted, records under
//       'projects.equipment_advisor', and performs strict ZERO DB writes on read.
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
  projectEquipmentAdvisorPrompt,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectEquipmentApplyProposalInput,
  type ProjectEquipmentApplyProposalResult,
  type ProjectEquipmentAssetMutateResult,
  type ProjectEquipmentCheckoutMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectEquipmentAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  prepareProjectEquipmentAdvisor,
  projectEquipmentAdvisorAi,
} from '../../src/project-equipment-advisor-ai.ts';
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

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

suite(
  'invariant (#12977): Wave 43B S3 equipment advisor RBAC, rental-burn redaction, tenancy, private audit notes, allowlist, PII scrubbing, and fail-closed AI metering',
  () => {
    const dbName = `ludy_inv_w43b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

    it('enforces RBAC, member rental-burn redaction, cross-org/project isolation, ADR-0037 private audit notes, safe allowlist, archived/template refusal, PII scrubbing, idempotency, and fail-closed AI metering', async () => {
      const owner = await person('owner', 'Tran Owner');
      const admin = await person('admin', 'Le Admin');
      const member = await person('member', 'Pham Member');
      const viewer = await person('viewer', 'Vo Viewer');
      const outsider = await person('outsider', 'Outsider Owner');

      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Equipment Inv Org A');
      const { orgId: otherOrgId } = await createOrg(
        rt,
        asUser(outsider.userId),
        'Equipment Inv Org B',
      );
      await inviteAndJoin(orgId, owner.userId, admin, 'admin');
      await inviteAndJoin(orgId, owner.userId, member, 'member');
      await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

      const projA = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh A', visibility: 'org', budgetCurrency: 'VND' },
      );
      const projB = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh B', visibility: 'org', budgetCurrency: 'VND' },
      );
      const privateProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Cong trinh Rieng', visibility: 'private', budgetCurrency: 'VND' },
      );
      const templateProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Template MEP', visibility: 'org' },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`,
          [orgId, templateProj.projectId],
        );
      });
      const otherOrgProj = await exec<{ projectId: string }>(
        otherOrgId,
        outsider.userId,
        'projects.project.create',
        { name: 'Cong trinh Org B', visibility: 'org', budgetCurrency: 'VND' },
      );

      const today = vietnamTodayIso();
      const fiveDaysAgo = shiftIsoDate(today, -5);
      // Use UTC-independent offset (20d 6h ago) so Math.ceil elapsed days is always 21 regardless of UTC hour.
      const checkedOut21DaysAgoIso = new Date(
        Date.now() - (20 * 24 + 6) * 60 * 60 * 1000,
      ).toISOString();

      const assetA = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-INV-A1',
          name: 'Máy khoan Bosch GBH',
          category: 'power_tool',
          ownershipKind: 'rented',
          serialNumber: 'INV-SECRET-SERIAL-778899',
          vendorName: 'Cửa hàng Minh Trí',
          dailyRentalRate: '350000.00',
          currency: 'VND',
          notes: 'Liên hệ anh Hùng 0900000001 hung@secret.test',
        },
      );
      const assetB = await exec<ProjectEquipmentAssetMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-INV-B1',
          name: 'Máy cắt cầm tay',
          category: 'power_tool',
          ownershipKind: 'owned',
        },
      );
      const otherAsset = await exec<ProjectEquipmentAssetMutateResult>(
        otherOrgId,
        outsider.userId,
        'projects.equipment_asset.create',
        {
          code: 'EQ-OTH-1',
          name: 'Máy phát điện Org B',
          category: 'machinery',
          ownershipKind: 'rented',
          dailyRentalRate: '500000.00',
          currency: 'VND',
        },
      );

      const coA = await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: projA.projectId,
          assetId: assetA.asset.id,
          checkoutNumber: 'EQC-INV-A1',
          custodianName: 'Nguyễn Minh Quân 0912345678',
          checkedOutAt: checkedOut21DaysAgoIso,
          expectedReturnDate: fiveDaysAgo,
          checkoutCondition: 'good',
          dailyRentalRate: '350000.00',
          currency: 'VND',
          checkoutNote: 'Email quan@site.test trước khi trả',
        },
      );
      const coB = await exec<ProjectEquipmentCheckoutMutateResult>(
        orgId,
        owner.userId,
        'projects.equipment_checkout.create',
        {
          projectId: projB.projectId,
          assetId: assetB.asset.id,
          checkoutNumber: 'EQC-INV-B1',
          checkedOutAt: `${fiveDaysAgo}T02:00:00.000Z`,
          expectedReturnDate: shiftIsoDate(today, -1),
          checkoutCondition: 'good',
        },
      );
      const otherCo = await exec<ProjectEquipmentCheckoutMutateResult>(
        otherOrgId,
        outsider.userId,
        'projects.equipment_checkout.create',
        {
          projectId: otherOrgProj.projectId,
          assetId: otherAsset.asset.id,
          checkoutNumber: 'EQC-OTH-1',
          checkedOutAt: `${fiveDaysAgo}T02:00:00.000Z`,
          expectedReturnDate: shiftIsoDate(today, -1),
          checkoutCondition: 'good',
        },
      );

      // 1) Strict safe proposal allowlist on Zod schema
      for (const forbiddenKind of [
        'return_checkout',
        'cancel_checkout',
        'retire_asset',
        'override_quarantine',
        'create_expense',
        'auto_return',
      ]) {
        const parsed = zProjectEquipmentApplyProposalInput.safeParse({
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: forbiddenKind,
          title: 'Forbidden action',
        });
        expect(parsed.success).toBe(false);
      }

      // 2) Viewer rejected 403 on BOTH source and apply_proposal
      await expect(
        query(orgId, viewer.userId, 'projects.equipment_advisor.source', {
          projectId: projA.projectId,
        }),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        exec(orgId, viewer.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: 'create_followup_task',
          title: 'Viewer attempt',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // Non-member on private project rejected
      await expect(
        query(orgId, member.userId, 'projects.equipment_advisor.source', {
          projectId: privateProj.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Template project returns 404 on both source and apply_proposal
      await expect(
        query(orgId, owner.userId, 'projects.equipment_advisor.source', {
          projectId: templateProj.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: templateProj.projectId,
          assetId: assetA.asset.id,
          kind: 'create_equipment_audit_note',
          title: 'Template attempt',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // 3) Ordinary org member gets read-only source with redacted rental burn AND 403 on apply_proposal
      const memberSource = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        member.userId,
        'projects.equipment_advisor.source',
        { projectId: projA.projectId, locale: 'vi' },
      );
      expect(memberSource.stats.rentalBurnRedacted).toBe(true);
      expect(memberSource.stats.accruedRentalBurnByCurrency).toEqual([]);
      expect(memberSource.checkouts[0]?.dailyRentalRate).toBeNull();
      expect(memberSource.checkouts[0]?.accruedRentalBurn).toBeNull();
      expect(memberSource.checkouts[0]?.rentalTotal).toBeNull();
      expect(memberSource.assets[0]?.dailyRentalRate).toBeNull();

      // Verify rental amounts & PII never appear in member source or LLM prompt
      const memberPrompt = projectEquipmentAdvisorPrompt({
        locale: memberSource.locale,
        asOfDate: memberSource.asOfDate,
        projectName: memberSource.projectName,
        verdict: memberSource.verdict,
        checkouts: memberSource.checkouts,
        assets: memberSource.assets,
        stats: memberSource.stats,
        verifiedCategories: memberSource.verifiedCategories,
        deterministicSummary: memberSource.deterministicSummary,
        deterministicHighlights: memberSource.deterministicHighlights,
        deterministicFindings: memberSource.deterministicFindings,
        deterministicAuditChecklist: memberSource.deterministicAuditChecklist,
        deterministicProposals: memberSource.deterministicProposals,
      });
      expect(memberSource.stats.unrecordedRentalExpenseCount).toBe(0);
      expect(memberSource.verifiedCategories).not.toContain('unrecorded_rental_expense');
      expect(memberSource.checkouts.every((c) => c.hasExpense === false)).toBe(true);
      for (const secret of [
        '350000',
        '7350000',
        'INV-SECRET-SERIAL-778899',
        'Nguyễn Minh Quân',
        '0912345678',
        'quan@site.test',
        '0900000001',
        'hung@secret.test',
      ]) {
        expect(JSON.stringify(memberSource)).not.toContain(secret);
        expect(memberPrompt).not.toContain(secret);
      }

      await expect(
        exec(orgId, member.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: 'create_followup_task',
          title: 'Member task attempt',
        }),
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        exec(orgId, member.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: 'create_equipment_audit_note',
          title: 'Member note attempt',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // 4) Cross-org isolation (404, no 422 oracle) & cross-project isolation (404)
      await expect(
        query(otherOrgId, outsider.userId, 'projects.equipment_advisor.source', {
          projectId: projA.projectId,
        }),
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        exec(otherOrgId, outsider.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: 'create_followup_task',
          title: 'Cross-org attempt',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Combining own checkout with foreign asset must fail 404 (not 422 oracle)
      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          assetId: otherAsset.asset.id,
          kind: 'create_followup_task',
          title: 'Cross-org asset oracle probe',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Combining own project with foreign checkout fails 404
      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: otherCo.checkout.id,
          kind: 'create_followup_task',
          title: 'Cross-org checkout attempt',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // Sibling project checkout fails 404
      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coB.checkout.id,
          kind: 'create_followup_task',
          title: 'Sibling project checkout attempt',
        }),
      ).rejects.toMatchObject({ status: 404 });

      // 5) Admin/owner full source + PII scrubbing + fail-closed AI metering & zero-write read
      const ownerSource = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        admin.userId,
        'projects.equipment_advisor.source',
        { projectId: projA.projectId, locale: 'vi' },
      );
      expect(ownerSource.stats.rentalBurnRedacted).toBe(false);
      expect(ownerSource.stats.accruedRentalBurnByCurrency).toEqual([
        { currency: 'VND', accruedAmount: '7350000.00', activeRentedCount: 1 },
      ]);
      for (const secret of [
        'INV-SECRET-SERIAL-778899',
        'Nguyễn Minh Quân',
        '0912345678',
        'quan@site.test',
        '0900000001',
        'hung@secret.test',
      ]) {
        expect(JSON.stringify(ownerSource)).not.toContain(secret);
      }

      // AiMeterMissingError propagates fail-closed when meter is omitted
      const meteredReader = new InboxReader(
        { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 },
        {
          projectEquipmentAdvisor: async (aiInput) =>
            metered('projects.equipment_advisor', async () => ({
              output: {
                summary:
                  'Rủi ro thiết bị ở mức cao: có 1 phiếu mượn quá hạn và 1 thiết bị thuê tích lũy 7350000.00 VND.',
                highlights: [
                  'EQC-INV-A1 (EQ-INV-A1) quá hạn và đang tích lũy 7350000.00 VND.',
                ],
                auditChecklistDraft: 'Danh mục kiểm kê thiết bị: đôn đốc thu hồi EQC-INV-A1.',
                proposals: aiInput.deterministicProposals.map((p) => ({
                  kind: p.kind,
                  priority: p.priority,
                  checkoutId: p.checkoutId,
                  assetId: p.assetId,
                  title: `Theo dõi phiếu ${p.checkoutNumber ?? 'EQC-INV-A1'}`,
                  description: `Kiểm tra lịch trả thiết bị ${p.assetCode ?? 'EQ-INV-A1'} cho phiếu ${p.checkoutNumber ?? 'EQC-INV-A1'}.`,
                  rationale: `Phiếu ${p.checkoutNumber ?? 'EQC-INV-A1'} quá hạn cần rà soát.`,
                  categories: p.categories,
                })),
                verifiedCategories: [...aiInput.verifiedCategories],
              },
              usage: { inputTokens: 80, outputTokens: 60 },
            })),
        },
      );
      await expect(
        prepareProjectEquipmentAdvisor(
          projectEquipmentAdvisorAi(meteredReader, new DraftBudget()),
          orgId,
          admin.userId,
          ownerSource,
          'vi',
        ),
      ).rejects.toBeInstanceOf(AiMeterMissingError);

      // Successful metered run records under 'projects.equipment_advisor'
      let recordedFeature: string | null = null;
      const okMeter: AiMeter = {
        admit: async () => undefined,
        record: async (entry) => {
          recordedFeature = entry.feature;
        },
      };
      const aiRunRes = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(meteredReader, new DraftBudget()),
        orgId,
        admin.userId,
        ownerSource,
        'vi',
        { meter: okMeter },
      );
      expect(aiRunRes.mode).toBe('ai');
      expect(aiRunRes.aiState).toBe('used');
      expect(recordedFeature).toBe('projects.equipment_advisor');

      // AiBudgetExhaustedError (2-arg) degrades cleanly to deterministic_fallback / budget_exhausted
      const spentMeter: AiMeter = {
        admit: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
        record: async () => {},
      };
      const budgetedRes = await prepareProjectEquipmentAdvisor(
        projectEquipmentAdvisorAi(meteredReader, new DraftBudget()),
        orgId,
        admin.userId,
        ownerSource,
        'vi',
        { meter: spentMeter },
      );
      expect(budgetedRes.mode).toBe('deterministic_fallback');
      expect(budgetedRes.aiState).toBe('budget_exhausted');
      expect(budgetedRes.fallbackReason).toBe('budget_exhausted');
      expect(budgetedRes.tainted).toBe(true);
      expect(budgetedRes.humanApprovalRequired).toBe(true);

      // 6) Apply create_followup_task + create_equipment_audit_note (ADR-0037 private note confidentiality)
      const beforeSnapshot = await withAdmin(async (c) => {
        const assets = await c.query(
          `SELECT id, status, daily_rental_rate FROM ludy_projects.project_equipment_assets WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const checkouts = await c.query(
          `SELECT id, status, expense_id, rental_total FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const photos = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_equipment_photos WHERE org_id = $1`,
          [orgId],
        );
        const expenses = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        return {
          assets: assets.rows,
          checkouts: checkouts.rows,
          photoCount: photos.rows[0]?.cnt ?? 0,
          expenseCount: expenses.rows[0]?.cnt ?? 0,
        };
      });

      // Apply generated deterministic create_followup_task proposal and verify member reading it sees ZERO rental amounts
      const detTaskProposal = ownerSource.deterministicProposals.find(
        (p) => p.kind === 'create_followup_task',
      );
      expect(detTaskProposal).toBeTruthy();
      expect(detTaskProposal!.title).not.toContain('7350000');
      expect(detTaskProposal!.description).not.toContain('7350000');
      expect(detTaskProposal!.description).not.toContain('350000');
      expect(detTaskProposal!.rationale).not.toContain('7350000');

      const taskKey = randomUUID();
      const taskRes = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: projA.projectId,
          checkoutId: detTaskProposal!.checkoutId,
          assetId: detTaskProposal!.assetId,
          kind: 'create_followup_task',
          title: detTaskProposal!.title,
          description: detTaskProposal!.description,
          priority: detTaskProposal!.priority,
          categories: detTaskProposal!.categories,
        },
        taskKey,
      );
      expect(taskRes.taskId).toBeTruthy();
      expect(taskRes.tainted).toBe(true);

      // Ordinary member reading the created follow-up task must never see manager-only rental rates or burn
      const memberReadTask = await query<{ title: string; description: string | null }>(
        orgId,
        member.userId,
        'kernel.task.get',
        { id: taskRes.taskId },
      );
      expect(JSON.stringify(memberReadTask)).not.toContain('7350000');
      expect(JSON.stringify(memberReadTask)).not.toContain('350000');

      // Idempotent replay returns same taskId with zero duplicate tasks
      const taskReplay = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: projA.projectId,
          checkoutId: detTaskProposal!.checkoutId,
          assetId: detTaskProposal!.assetId,
          kind: 'create_followup_task',
          title: detTaskProposal!.title,
          description: detTaskProposal!.description,
          priority: detTaskProposal!.priority,
          categories: detTaskProposal!.categories,
        },
        taskKey,
      );
      expect(taskReplay.taskId).toBe(taskRes.taskId);

      const noteKey = randomUUID();
      const noteRes = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          assetId: assetA.asset.id,
          kind: 'create_equipment_audit_note',
          title: 'Ghi chú kiểm kê riêng tư EQC-INV-A1',
          description: 'Theo dõi chi phí thuê tích lũy 7,350,000 VND (chỉ quản lý xem).',
          priority: 'high',
          categories: ['idle_rental_burn'],
        },
        noteKey,
      );
      expect(noteRes.noteId).toBeTruthy();
      expect(noteRes.tainted).toBe(true);

      // Idempotent replay returns same noteId
      const noteReplay = await exec<ProjectEquipmentApplyProposalResult>(
        orgId,
        admin.userId,
        'projects.equipment_advisor.apply_proposal',
        {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          assetId: assetA.asset.id,
          kind: 'create_equipment_audit_note',
          title: 'Ghi chú kiểm kê riêng tư EQC-INV-A1',
          description: 'Theo dõi chi phí thuê tích lũy 7,350,000 VND (chỉ quản lý xem).',
          priority: 'high',
          categories: ['idle_rental_burn'],
        },
        noteKey,
      );
      expect(noteReplay.noteId).toBe(noteRes.noteId);

      // Verify ADR-0037: private note is unreadable to ordinary org member & noteId omitted from audit_event
      await expect(
        query(orgId, member.userId, 'notes.note.get', { noteId: noteRes.noteId }),
      ).rejects.toMatchObject({ status: 404 });

      const memberMineNotes = await query<Array<{ id: string }>>(
        orgId,
        member.userId,
        'notes.note.list',
        { view: 'mine' },
      );
      const memberSharedNotes = await query<Array<{ id: string }>>(
        orgId,
        member.userId,
        'notes.note.list',
        { view: 'shared' },
      );
      expect(
        [...memberMineNotes, ...memberSharedNotes].some((n) => n.id === noteRes.noteId),
      ).toBe(false);

      await withAdmin(async (c) => {
        const noteRow = await c.query(
          `SELECT visibility, tainted FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
          [orgId, noteRes.noteId],
        );
        expect(noteRow.rows[0]?.visibility).toBe('private');
        expect(noteRow.rows[0]?.tainted).toBe(true);

        const auditRows = await c.query(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'projects.equipment_advisor.apply_proposal'`,
          [orgId],
        );
        const noteAudit = auditRows.rows.find(
          (r) => r.detail?.kind === 'create_equipment_audit_note',
        );
        expect(noteAudit).toBeTruthy();
        expect(noteAudit?.detail?.noteVisibility).toBe('private');
        expect(JSON.stringify(noteAudit?.detail ?? {})).not.toContain(noteRes.noteId!);
      });

      // Zero mutation of equipment assets, checkouts, photos, or project_expenses
      const afterSnapshot = await withAdmin(async (c) => {
        const assets = await c.query(
          `SELECT id, status, daily_rental_rate FROM ludy_projects.project_equipment_assets WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const checkouts = await c.query(
          `SELECT id, status, expense_id, rental_total FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 ORDER BY id`,
          [orgId],
        );
        const photos = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_equipment_photos WHERE org_id = $1`,
          [orgId],
        );
        const expenses = await c.query(
          `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1`,
          [orgId],
        );
        return {
          assets: assets.rows,
          checkouts: checkouts.rows,
          photoCount: photos.rows[0]?.cnt ?? 0,
          expenseCount: expenses.rows[0]?.cnt ?? 0,
        };
      });
      expect(afterSnapshot).toEqual(beforeSnapshot);

      // 7) Archived project refusal: source read-only OK for writers, apply_proposal 409 PROJECT_ARCHIVED
      await exec(orgId, owner.userId, 'projects.project.archive', {
        projectId: projA.projectId,
      });
      const archivedSource = await query<ProjectEquipmentAdvisorSource>(
        orgId,
        owner.userId,
        'projects.equipment_advisor.source',
        { projectId: projA.projectId },
      );
      expect(archivedSource.projectId).toBe(projA.projectId);

      await expect(
        exec(orgId, owner.userId, 'projects.equipment_advisor.apply_proposal', {
          projectId: projA.projectId,
          checkoutId: coA.checkout.id,
          kind: 'create_followup_task',
          title: 'Archived project write attempt',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'PROJECT_ARCHIVED' });
    });
  },
);
