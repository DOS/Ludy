// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28A S28-1 PostgreSQL 17 DB integration tests (#8748):
// Labor Code 2019 Art. 20/25 unified Probation & Contract Conversion Hub (`hr.contract.conversion_hub`),
// all 6 urgency buckets, >30d auto-indefinite detection, Art. 25 probation remaining cap,
// RBAC/cross-org/le_scope isolation, kill-switch `hr.contract.conversion_ai_status`, and zero-PII metered Ly audit.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metered } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  vietnamToday,
  type HrAddendumWriteResult,
  type HrCandidateHireResult,
  type HrCandidateWritten,
  type HrContractConversionAiAuditResult,
  type HrContractConversionAiStatusResult,
  type HrContractConversionHubResult,
  type HrContractOneClickConvertResult,
  type HrJobOfferWritten,
  type HrOpeningWritten,
  type HrProbationRoleTier,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { contractConversionHubQuery, hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrContractConversionAi,
  runHrContractConversionAuditWithLy,
  type HrContractConversionAiPorts,
} from '../src/hr-contract-conversion-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 28A S28-1 Art. 20/25 Probation & Contract Conversion Hub (#8748)', () => {
  const dbName = `ludy_test_hr28a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr28a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr28a.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp 28A');
    const admin = await person('admin', 'Quản Trị Nhân Sự 28A');
    const member = await person('member', 'Nhân Viên 28A');
    const viewer = await person('viewer', 'Người Xem 28A');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty S28A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    if (locale) {
      await adminPool.query(
        `UPDATE ludy_kernel.tenant
         SET country_code = $2, localization_pack = $3, base_currency = $4
         WHERE org_id = $1`,
        [orgId, locale.countryCode, locale.localizationPack, locale.baseCurrency],
      );
    }

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
    ) => rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
  }

  it('classifies all 6 Art. 20/25 buckets, enforces RBAC/RLS/le_scope, and runs zero-PII metered Ly audit', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const asOf = '2026-05-15';

    // Empty org returns cleanly
    const emptyHub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf, horizonDays: 30 },
    );
    expect(emptyHub.summary.totalActionable).toBe(0);
    expect(emptyHub.hasOverdueViolations).toBe(false);
    expect(emptyHub.items).toEqual([]);

    const addEmp = (args: {
      name: string;
      effectiveFrom: string;
      contractType: 'fixed_term' | 'indefinite' | 'none';
      contractEndOn?: string;
      fixedTermSequence?: number;
      probationRoleTier?: HrProbationRoleTier;
      probationEndOn?: string;
      probationWage?: string;
    }) =>
      o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: args.name,
        jobTitle: 'Nhân viên Kiểm thử',
        employment: {
          effectiveFrom: args.effectiveFrom,
          contractType: args.contractType,
          ...(args.contractEndOn ? { contractEndOn: args.contractEndOn } : {}),
          ...(args.fixedTermSequence ? { fixedTermSequence: args.fixedTermSequence } : {}),
          ...(args.probationRoleTier ? { probationRoleTier: args.probationRoleTier } : {}),
          ...(args.probationEndOn ? { probationEndOn: args.probationEndOn } : {}),
          ...(args.probationWage ? { probationWage: args.probationWage } : {}),
          region: 'I',
          baseWage: '18000000',
          payFunction: 'admin',
        },
      });

    // 1. fixed_term_past_30d_auto_indefinite (contract ended 2026-04-09 -> 36 days past expiry > 30)
    const empPast30d = await addEmp({
      name: 'Nguyễn Văn Quá Hạn 36 Ngày',
      effectiveFrom: '2025-04-10',
      contractType: 'fixed_term',
      contractEndOn: '2026-04-09',
      fixedTermSequence: 1,
    });

    // 2. probation_overdue (college_or_above 60d cap, started 2026-03-27, probation end 2026-05-10 -> 45d used, 15d remaining cap, -5d overdue)
    const empProbOverdue = await addEmp({
      name: 'Trần Thị Thử Việc Quá Hạn',
      effectiveFrom: '2026-03-27',
      contractType: 'fixed_term',
      contractEndOn: '2027-03-26',
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: '2026-05-10',
      probationWage: '16000000',
    });

    // 3. fixed_term_within_30d_deadline (contract ended 2026-05-05 -> 10 days past expiry <= 30, with draft addendum)
    const empWithin30d = await addEmp({
      name: 'Lê Văn Trong Hạn 30 Ngày',
      effectiveFrom: '2025-05-06',
      contractType: 'fixed_term',
      contractEndOn: '2026-05-05',
      fixedTermSequence: 1,
    });
    const draftAddendum = await o.exec<HrAddendumWriteResult>(o.owner, 'hr.addendum.create', {
      employeeId: empWithin30d.employeeId!,
      employmentId: empWithin30d.employmentId!,
      addendumNumber: 'PL-S28-001',
      effectiveOn: '2026-05-16',
      changeSummary: 'Gia hạn và điều chỉnh điều khoản hợp đồng.',
      issueImmediately: false,
    });

    // 4. final_fixed_term_must_indefinite (2nd fixed-term contract expiring in 10 days on 2026-05-25)
    const empFinalFixed = await addEmp({
      name: 'Phạm Thị Lần Hai Sắp Đáo Hạn',
      effectiveFrom: '2024-05-26',
      contractType: 'fixed_term',
      contractEndOn: '2025-05-25',
      fixedTermSequence: 1,
    });
    await o.exec(o.owner, 'hr.contract.renew', {
      employeeId: empFinalFixed.employeeId!,
      mode: 'contract_renewal',
      effectiveFrom: '2025-05-26',
      contractType: 'fixed_term',
      contractForm: 'electronic',
      contractEndOn: '2026-05-25',
      fixedTermSequence: 2,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '20000000',
      taxResident: true,
    });

    // 5. probation_ending (intermediate_technical 30d cap, started 2026-05-03, probation end 2026-05-22 -> 20d used, 10d remaining, +7d)
    const empProbEnding = await addEmp({
      name: 'Hoàng Văn Thử Việc Sắp Hết',
      effectiveFrom: '2026-05-03',
      contractType: 'fixed_term',
      contractEndOn: '2027-05-02',
      fixedTermSequence: 1,
      probationRoleTier: 'intermediate_technical',
      probationEndOn: '2026-05-22',
      probationWage: '16000000',
    });

    // 6. fixed_term_expiring (1st fixed-term expiring in 15 days on 2026-05-30)
    const empFixedExpiring = await addEmp({
      name: 'Đỗ Thị Hợp Đồng Sắp Hết',
      effectiveFrom: '2025-05-31',
      contractType: 'fixed_term',
      contractEndOn: '2026-05-30',
      fixedTermSequence: 1,
    });

    // 7. Clean indefinite employee -> excluded
    await addEmp({
      name: 'Vũ Không Thời Hạn Sạch',
      effectiveFrom: '2024-01-01',
      contractType: 'indefinite',
    });

    // 8. Ended employee -> excluded
    const empEnded = await addEmp({
      name: 'Bùi Đã Nghỉ Việc',
      effectiveFrom: '2025-01-01',
      contractType: 'fixed_term',
      contractEndOn: '2026-05-20',
      fixedTermSequence: 1,
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: empEnded.employeeId!,
      endedOn: '2026-05-01',
    });

    // 9. Erased employee -> excluded
    const empErased = await addEmp({
      name: 'Đặng Đã Xóa PDPL',
      effectiveFrom: '2025-01-01',
      contractType: 'fixed_term',
      contractEndOn: '2026-05-20',
      fixedTermSequence: 1,
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: empErased.employeeId!,
      endedOn: '2026-05-01',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET erased_at = '2040-01-01T00:00:00Z' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empErased.employeeId!],
    );

    const hub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf, horizonDays: 30 },
    );

    expect(hub.asOf).toBe(asOf);
    expect(hub.hasOverdueViolations).toBe(true);
    expect(hub.summary).toMatchObject({
      totalActionable: 6,
      returnedCount: 6,
      fixedTermPast30dAutoIndefiniteCount: 1,
      probationOverdueCount: 1,
      fixedTermWithin30dDeadlineCount: 1,
      finalFixedTermMustIndefiniteCount: 1,
      probationEndingCount: 1,
      fixedTermExpiringCount: 1,
      art20AutoIndefiniteCount: 1,
      mustConvertToIndefiniteCount: 2,
      probationExceedsCapCount: 0,
      draftAddendumCount: 1,
      hasOverdueViolations: true,
    });

    // Verify urgency bucket ordering
    expect(hub.items.map((i) => i.bucket)).toEqual([
      'fixed_term_past_30d_auto_indefinite',
      'probation_overdue',
      'fixed_term_within_30d_deadline',
      'final_fixed_term_must_indefinite',
      'probation_ending',
      'fixed_term_expiring',
    ]);

    const past30Item = hub.items[0]!;
    expect(past30Item.employeeId).toBe(empPast30d.employeeId);
    expect(past30Item.daysPastContractExpiry).toBe(36);
    expect(past30Item.conversionDeadlineOn).toBe('2026-05-09');
    expect(past30Item.art20AutoIndefiniteTriggered).toBe(true);
    expect(past30Item.mustConvertToIndefinite).toBe(true);
    expect(past30Item.recommendedAction).toBe('convert_to_indefinite');

    const probOverdueItem = hub.items[1]!;
    expect(probOverdueItem.employeeId).toBe(empProbOverdue.employeeId);
    expect(probOverdueItem.probationRoleTier).toBe('college_or_above');
    expect(probOverdueItem.probationCapDays).toBe(60);
    expect(probOverdueItem.probationUsedDays).toBe(45);
    expect(probOverdueItem.probationRemainingCapDays).toBe(15);
    expect(probOverdueItem.maxProbationExtendedUntil).toBe(addCalendarDaysIso('2026-03-27', 59));
    expect(probOverdueItem.probationExceedsCap).toBe(false);

    const within30Item = hub.items[2]!;
    expect(within30Item.employeeId).toBe(empWithin30d.employeeId);
    expect(within30Item.daysPastContractExpiry).toBe(10);
    expect(within30Item.conversionDeadlineOn).toBe('2026-06-04');
    expect(within30Item.art20AutoIndefiniteTriggered).toBe(false);
    expect(within30Item.latestAddendumId).toBe(draftAddendum.addendumId);
    expect(within30Item.latestAddendumNumber).toBe('PL-S28-001');
    expect(within30Item.latestAddendumStatus).toBe('draft');
    expect(within30Item.recommendedAction).toBe('renew_fixed_term');

    const finalFixedItem = hub.items[3]!;
    expect(finalFixedItem.employeeId).toBe(empFinalFixed.employeeId);
    expect(finalFixedItem.consecutiveFixedTermCount).toBe(2);
    expect(finalFixedItem.mustConvertToIndefinite).toBe(true);
    expect(finalFixedItem.recommendedAction).toBe('convert_to_indefinite');

    const probEndingItem = hub.items[4]!;
    expect(probEndingItem.employeeId).toBe(empProbEnding.employeeId);
    expect(probEndingItem.probationRoleTier).toBe('intermediate_technical');
    expect(probEndingItem.probationCapDays).toBe(30);
    expect(probEndingItem.probationUsedDays).toBe(20);
    expect(probEndingItem.probationRemainingCapDays).toBe(10);

    const expiringItem = hub.items[5]!;
    expect(expiringItem.employeeId).toBe(empFixedExpiring.employeeId);
    expect(expiringItem.daysPastContractExpiry).toBe(-15);
    expect(expiringItem.recommendedAction).toBe('renew_fixed_term');

    // Bucket filter + limit preserve full summary counts
    const filteredHub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf, horizonDays: 30, bucket: 'fixed_term_past_30d_auto_indefinite', limit: 1 },
    );
    expect(filteredHub.summary.totalActionable).toBe(6);
    expect(filteredHub.summary.returnedCount).toBe(1);
    expect(filteredHub.items).toHaveLength(1);
    expect(filteredHub.items[0]!.employeeId).toBe(empPast30d.employeeId);

    const cappedHub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf, horizonDays: 30, limit: 2 },
    );
    expect(cappedHub.summary.totalActionable).toBe(6);
    expect(cappedHub.summary.returnedCount).toBe(2);
    expect(cappedHub.items).toHaveLength(2);

    // RBAC: member and viewer denied 403
    await expect(
      o.query(o.member, 'hr.contract.conversion_hub', { asOf }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.contract.conversion_hub', { asOf }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.member, 'hr.contract.conversion_ai_status', {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'hr.contract.conversion_ai_audit', {
        asOf,
        outcome: 'off',
        language: 'vi',
        totalActionable: 0,
        probationOverdueCount: 0,
        probationEndingCount: 0,
        fixedTermPast30dAutoIndefiniteCount: 0,
        fixedTermWithin30dDeadlineCount: 0,
        fixedTermExpiringCount: 0,
        finalFixedTermMustIndefiniteCount: 0,
        hasOverdueViolations: false,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org isolation
    const otherHub = await otherOrg.query<HrContractConversionHubResult>(
      otherOrg.admin,
      'hr.contract.conversion_hub',
      { asOf },
    );
    expect(otherHub.summary.totalActionable).toBe(0);

    // Legal-entity scope isolation
    const defaultLeRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`,
      [o.orgId],
    );
    const defaultLeId = defaultLeRow.rows[0]!.id;
    const secondEntity = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh 28A',
      kind: 'branch',
      taxCode: null,
      parentId: defaultLeId,
    });
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${secondEntity.id}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
      await expect(
        contractConversionHubQuery.handler(
          {
            trx,
            orgId: o.orgId,
            actor: asUser(o.admin),
            role: 'admin',
            query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
            reviserOf: () => null,
            agent: null,
            memberVy: null,
            installed: () => true,
          } as unknown as Parameters<typeof contractConversionHubQuery.handler>[0],
          { asOf, horizonDays: 30, limit: 50, legalEntityId: defaultLeId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    // AI status + Zero-PII Ly orchestration
    const initialAiStatus = await o.query<HrContractConversionAiStatusResult>(
      o.admin,
      'hr.contract.conversion_ai_status',
      {},
    );
    expect(initialAiStatus).toEqual({ aiStopped: false });

    const ports: HrContractConversionAiPorts = {
      readHub: (inp) =>
        o.query<HrContractConversionHubResult>(o.admin, 'hr.contract.conversion_hub', inp),
      recordAudit: (inp) => o.exec(o.admin, 'hr.contract.conversion_ai_audit', inp),
      isAiStopped: async () =>
        (
          await o.query<HrContractConversionAiStatusResult>(
            o.admin,
            'hr.contract.conversion_ai_status',
            {},
          )
        ).aiStopped,
    };

    const offAudit: HrContractConversionAiAuditResult = await runHrContractConversionAuditWithLy(
      hrContractConversionAi(null, new DraftBudget({ perUserPerMinute: 20 })),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { asOf, horizonDays: 30, lang: 'vi', withAi: false },
    );
    expect(offAudit.ai).toBe('off');
    expect(offAudit.hasOverdueViolations).toBe(true);
    expect(offAudit.summary).toContain(asOf);
    expect(offAudit.summary).not.toContain('Nguyễn Văn Quá Hạn');

    let seenPromptPayload = '';
    const aiAudit = await runHrContractConversionAuditWithLy(
      hrContractConversionAi(
        {
          hrContractConversionAudit: async (promptInput) => {
            seenPromptPayload = JSON.stringify(promptInput);
            const res = await metered('hr.contract_conversion_audit', async () => ({
              status: 'used' as const,
              summary: `Tại ngày ${promptInput.source.asOf}: có ${promptInput.source.totalActionable} hồ sơ cần xử lý, gồm ${promptInput.source.fixedTermPast30dAutoIndefiniteCount} hợp đồng quá 30 ngày tự động thành không xác định thời hạn.`,
              highlights: [
                `Thử việc quá hạn: ${promptInput.source.probationOverdueCount}, trong hạn 30 ngày: ${promptInput.source.fixedTermWithin30dDeadlineCount}.`,
              ],
              nextActions: ['Lập hợp đồng không xác định thời hạn để người có thẩm quyền ký.'],
              deterministic: {
                summary: 'deterministic',
                highlights: [],
                nextActions: [],
                usedAi: false as const,
              },
              usedAi: true,
              ai: { ok: true, reason: 'ok' as const },
              usage: { inputTokens: 90, outputTokens: 30 },
            }));
            const { usage: _usage, ...outcome } = res;
            return outcome;
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { asOf, horizonDays: 30, lang: 'vi', withAi: true },
    );
    expect(aiAudit.ai).toBe('used');
    expect(seenPromptPayload).not.toContain('Nguyễn Văn Quá Hạn');
    expect(seenPromptPayload).not.toContain('Trần Thị Thử Việc');
    expect(seenPromptPayload).not.toContain('PL-S28-001');
    expect(seenPromptPayload).not.toContain(empPast30d.employeeId!);
    expect(seenPromptPayload).not.toContain(empProbOverdue.employeeId!);

    // Kill-switch active stops AI and falls back deterministically
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'Stage 28A test kill switch', $2)`,
      [o.orgId, o.owner],
    );
    const stoppedAiStatus = await o.query<HrContractConversionAiStatusResult>(
      o.admin,
      'hr.contract.conversion_ai_status',
      {},
    );
    expect(stoppedAiStatus).toEqual({ aiStopped: true });

    const killSwitchAudit = await runHrContractConversionAuditWithLy(
      hrContractConversionAi(
        {
          hrContractConversionAudit: async () => {
            throw new Error('Should not be called when kill switch is active');
          },
        },
        new DraftBudget({ perUserPerMinute: 20 }),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.admin),
      { asOf, horizonDays: 30, lang: 'vi', withAi: true },
    );
    expect(killSwitchAudit.ai).toBe('off');
    expect(killSwitchAudit.summary).toContain(asOf);

    // Probation extension beyond Art. 25 cap flags probationExceedsCap and moves employee into probation_overdue
    await o.exec(o.owner, 'hr.probation.decide', {
      employeeId: empProbEnding.employeeId!,
      periodStart: '2026-05-03',
      periodEnd: '2026-05-22',
      probationEndOn: '2026-05-22',
      decision: 'extend',
      extendedUntil: '2026-06-10',
      reviewNote: 'Gia hạn thử việc vượt trần 30 ngày để kiểm thử Điều 25',
    });
    const overCapHub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf, horizonDays: 30 },
    );
    expect(overCapHub.summary.probationExceedsCapCount).toBe(1);
    const overCapItem = overCapHub.items.find((item) => item.employeeId === empProbEnding.employeeId);
    expect(overCapItem).toMatchObject({
      bucket: 'probation_overdue',
      probationRoleTier: 'intermediate_technical',
      probationEndOn: '2026-06-10',
      probationCapDays: 30,
      probationUsedDays: 39,
      probationRemainingCapDays: 0,
      probationExceedsCap: true,
    });

    // Point-in-time asOf ignores future employment rows (effective_from > asOf)
    const pointInTimeHub = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { asOf: '2025-05-01', horizonDays: 30 },
    );
    const pointInTimeFinal = pointInTimeHub.items.find(
      (item) => item.employeeId === empFinalFixed.employeeId,
    );
    expect(pointInTimeFinal).toMatchObject({
      bucket: 'fixed_term_expiring',
      contractEndOn: '2025-05-25',
      consecutiveFixedTermCount: 1,
      mustConvertToIndefinite: false,
    });

    // Audit rows contain zero PII
    const { rows: auditRows } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command IN ('hr.contract.conversion_hub', 'hr.contract.conversion_ai_audit') AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    const auditJson = JSON.stringify(auditRows);
    expect(auditJson).not.toContain('Nguyễn Văn Quá Hạn');
    expect(auditJson).not.toContain('Trần Thị Thử Việc');
    expect(auditJson).not.toContain('PL-S28-001');
  });

  it('executes atomic 1-click probation extend/convert & Art. 20 conversions with cap enforcement, rollback, RBAC, and zero-PII audit (#8749)', async () => {
    const o = await setupOrg();
    const otherOrg = await setupOrg();
    const today = vietnamToday();

    const addEmp = (args: {
      name: string;
      effectiveFrom: string;
      contractType: 'fixed_term' | 'indefinite' | 'none';
      contractEndOn?: string;
      fixedTermSequence?: number;
      probationRoleTier?: HrProbationRoleTier;
      probationEndOn?: string;
      probationWage?: string;
      isForeign?: boolean;
    }) =>
      o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: args.name,
        jobTitle: 'Nhân viên S28-2',
        isForeign: args.isForeign ?? false,
        employment: {
          effectiveFrom: args.effectiveFrom,
          contractType: args.contractType,
          ...(args.contractEndOn ? { contractEndOn: args.contractEndOn } : {}),
          ...(args.fixedTermSequence ? { fixedTermSequence: args.fixedTermSequence } : {}),
          ...(args.probationRoleTier ? { probationRoleTier: args.probationRoleTier } : {}),
          ...(args.probationEndOn ? { probationEndOn: args.probationEndOn } : {}),
          ...(args.probationWage ? { probationWage: args.probationWage } : {}),
          region: 'I',
          baseWage: '18000000',
          payFunction: 'admin',
        },
      });

    // 1. Probation extend employee (college_or_above 60d cap: 41d used, 19d remaining)
    const probStart = addCalendarDaysIso(today, -44)!;
    const empProbExtend = await addEmp({
      name: 'Nguyễn Gia Hạn Thử Việc',
      effectiveFrom: probStart,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 320)!,
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: addCalendarDaysIso(today, -4)!,
      probationWage: '16000000',
    });

    // Over-cap probation extend -> 422 HR_PROBATION_CAP_EXCEEDED
    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empProbExtend.employeeId!,
            mode: 'extend_probation',
            extendedUntil: addCalendarDaysIso(probStart, 60)!,
            note: 'Cố tình gia hạn quá 60 ngày',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PROBATION_CAP_EXCEEDED', status: 422 });

    // Compliant probation extend -> GH-TV-... addendum + probation_review(extend) + payroll_employment
    const compliantExtUntil = addCalendarDaysIso(probStart, 54)!;
    const extRes = await o.exec<HrContractOneClickConvertResult>(o.admin, 'hr.contract.one_click_convert', {
      items: [
        {
          employeeId: empProbExtend.employeeId!,
          mode: 'extend_probation',
          extendedUntil: compliantExtUntil,
          note: 'Gia hạn trong trần 60 ngày để đánh giá thêm',
        },
      ],
    });
    expect(extRes.convertedCount).toBe(1);
    expect(extRes.results[0]).toMatchObject({
      employeeId: empProbExtend.employeeId,
      mode: 'extend_probation',
      extendedUntil: compliantExtUntil,
      art20Override: false,
    });
    expect(extRes.results[0]!.addendumNumber).toMatch(/^GH-TV-/);
    expect(extRes.results[0]!.probationReviewId).toBeTruthy();

    const { rows: extReviews } = await adminPool.query<{ decision: string; extended_until: string }>(
      `SELECT decision, extended_until::text FROM ludy_hr.probation_review WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empProbExtend.employeeId!],
    );
    expect(extReviews).toHaveLength(1);
    expect(extReviews[0]!.decision).toBe('extend');
    expect(extReviews[0]!.extended_until).toBe(compliantExtUntil);

    // 2. Probation convert employee -> CN-HD-... addendum + pass review + probation_end_on cleared
    const empProbConvert = await addEmp({
      name: 'Trần Chuyển Chính Thức',
      effectiveFrom: addCalendarDaysIso(today, -25)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 339)!,
      fixedTermSequence: 1,
      probationRoleTier: 'intermediate_technical',
      probationEndOn: addCalendarDaysIso(today, -2)!,
      probationWage: '16000000',
    });
    const convProbRes = await o.exec<HrContractOneClickConvertResult>(o.admin, 'hr.contract.one_click_convert', {
      items: [
        {
          employeeId: empProbConvert.employeeId!,
          mode: 'convert_probation',
          note: 'Đạt yêu cầu thử việc, chuyển chính thức',
        },
      ],
    });
    expect(convProbRes.results[0]!.addendumNumber).toMatch(/^CN-HD-/);
    expect(convProbRes.results[0]!.probationReviewId).toBeTruthy();

    const { rows: convProbTerms } = await adminPool.query<{
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT probation_end_on, probation_wage FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, convProbRes.results[0]!.employmentId],
    );
    expect(convProbTerms[0]).toEqual({ probation_end_on: null, probation_wage: null });

    // 3. Art. 20(2)(b) >30d overdue fixed-term -> blocks fixed_term (422), allows indefinite (HDLD-...)
    const empPast30d = await addEmp({
      name: 'Lê Quá Hạn Điều 20',
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -36)!,
      fixedTermSequence: 1,
    });
    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empPast30d.employeeId!,
            mode: 'renew_contract',
            contractType: 'fixed_term',
            termMonths: 12,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    // Non-foreign Art. 20(2)(c) exception (e.g. union_officer) cannot bypass Art. 20(2)(b) once >30d overdue
    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empPast30d.employeeId!,
            mode: 'renew_contract',
            contractType: 'fixed_term',
            termMonths: 12,
            art20ExceptionCode: 'employee_rep_officer',
            art20ExceptionNote: 'Cán bộ công đoàn không chuyên trách nhiệm kỳ 2026-2029',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    // Non-foreign probation conversion past Art. 20(2)(b) >30d overdue cannot stay fixed_term even with union_officer
    const empProbPast30d = await addEmp({
      name: 'Hoàng Thử Việc Quá 30 Ngày',
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -36)!,
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: addCalendarDaysIso(today, -350)!,
      probationWage: '16000000',
    });
    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empProbPast30d.employeeId!,
            mode: 'convert_probation',
            effectiveFrom: today,
            contractType: 'fixed_term',
            termMonths: 12,
            art20ExceptionCode: 'employee_rep_officer',
            art20ExceptionNote: 'Cán bộ công đoàn không chuyên trách nhiệm kỳ 2026-2029',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    const past30Res = await o.exec<HrContractOneClickConvertResult>(o.admin, 'hr.contract.one_click_convert', {
      items: [
        {
          employeeId: empPast30d.employeeId!,
          mode: 'convert_contract',
          contractType: 'indefinite',
          note: 'Chuyển không xác định thời hạn theo Điều 20(2)(b)',
        },
      ],
    });
    expect(past30Res.results[0]!.contractType).toBe('indefinite');
    expect(past30Res.results[0]!.addendumNumber).toMatch(/^HDLD-/);

    // 4. 2/2 consecutive fixed-term -> blocks 3rd fixed_term (422), allows indefinite (HDLD-...)
    const empFinalFixed = await addEmp({
      name: 'Phạm Hai Lần XĐTH',
      effectiveFrom: addCalendarDaysIso(today, -720)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -361)!,
      fixedTermSequence: 1,
    });
    await o.exec(o.owner, 'hr.contract.renew', {
      employeeId: empFinalFixed.employeeId!,
      mode: 'contract_renewal',
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractForm: 'electronic',
      contractEndOn: addCalendarDaysIso(today, 5)!,
      fixedTermSequence: 2,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '19000000',
      taxResident: true,
    });
    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empFinalFixed.employeeId!,
            mode: 'renew_contract',
            contractType: 'fixed_term',
            termMonths: 12,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    const finalIndefRes = await o.exec<HrContractOneClickConvertResult>(o.admin, 'hr.contract.one_click_convert', {
      items: [
        {
          employeeId: empFinalFixed.employeeId!,
          mode: 'convert_contract',
        },
      ],
    });
    expect(finalIndefRes.results[0]!.contractType).toBe('indefinite');
    expect(finalIndefRes.results[0]!.addendumNumber).toMatch(/^HDLD-/);

    // Live Hub (asOf omitted) immediately removes empFinalFixed even though effectiveFrom = contractEndOn + 1
    const hubAfterFinal = await o.query<HrContractConversionHubResult>(
      o.admin,
      'hr.contract.conversion_hub',
      { horizonDays: 30 },
    );
    expect(hubAfterFinal.items.some((item) => item.employeeId === empFinalFixed.employeeId)).toBe(false);

    // 5. Foreign employee Art. 20(2) audited exception -> ART20-... addendum
    const empForeign = await addEmp({
      name: 'John Foreign Expert',
      effectiveFrom: addCalendarDaysIso(today, -720)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -361)!,
      fixedTermSequence: 1,
      isForeign: true,
    });
    await o.exec(o.owner, 'hr.contract.renew', {
      employeeId: empForeign.employeeId!,
      mode: 'contract_renewal',
      effectiveFrom: addCalendarDaysIso(today, -360)!,
      contractType: 'fixed_term',
      contractForm: 'electronic',
      contractEndOn: addCalendarDaysIso(today, 5)!,
      fixedTermSequence: 2,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '35000000',
      taxResident: true,
    });
    const art20ExRes = await o.exec<HrContractOneClickConvertResult>(o.admin, 'hr.contract.one_click_convert', {
      items: [
        {
          employeeId: empForeign.employeeId!,
          mode: 'renew_contract',
          contractType: 'fixed_term',
          termMonths: 12,
          art20ExceptionCode: 'foreign_employee',
          art20ExceptionNote: 'Giấy phép lao động GP-2026-8749 còn hiệu lực đến 2028',
        },
      ],
    });
    expect(art20ExRes.results[0]!.art20Override).toBe(true);
    expect(art20ExRes.results[0]!.addendumNumber).toMatch(/^ART20-/);

    // 6. Atomic batch rollback: valid item + over-cap item in same call rolls back completely
    const empAtomicValid = await addEmp({
      name: 'Vũ Batch Hợp Lệ',
      effectiveFrom: addCalendarDaysIso(today, -400)!,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, -35)!,
      fixedTermSequence: 1,
    });
    const empAtomicBadStart = addCalendarDaysIso(today, -44)!;
    const empAtomicBad = await addEmp({
      name: 'Đỗ Batch Vượt Trần',
      effectiveFrom: empAtomicBadStart,
      contractType: 'fixed_term',
      contractEndOn: addCalendarDaysIso(today, 320)!,
      fixedTermSequence: 1,
      probationRoleTier: 'college_or_above',
      probationEndOn: addCalendarDaysIso(today, -4)!,
      probationWage: '16000000',
    });

    await expect(
      o.exec(o.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: empAtomicValid.employeeId!,
            mode: 'convert_contract',
          },
          {
            employeeId: empAtomicBad.employeeId!,
            mode: 'extend_probation',
            extendedUntil: addCalendarDaysIso(empAtomicBadStart, 61)!,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PROBATION_CAP_EXCEEDED', status: 422 });

    const { rows: rollbackTerms } = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empAtomicValid.employeeId!],
    );
    expect(rollbackTerms[0]!.cnt).toBe('1');
    const { rows: rollbackAddendums } = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_hr.contract_addendum WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empAtomicValid.employeeId!],
    );
    expect(rollbackAddendums[0]!.cnt).toBe('0');

    // 7. RBAC: member and viewer are denied 403; cross-org gets 404
    await expect(
      o.exec(o.member, 'hr.contract.one_click_convert', {
        items: [{ employeeId: empAtomicValid.employeeId!, mode: 'convert_contract' }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.contract.one_click_convert', {
        items: [{ employeeId: empAtomicValid.employeeId!, mode: 'convert_contract' }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      otherOrg.exec(otherOrg.owner, 'hr.contract.one_click_convert', {
        items: [{ employeeId: empAtomicValid.employeeId!, mode: 'convert_contract' }],
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 8. Zero-PII audit rows for hr.contract.one_click_convert
    const { rows: convertAudits } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.contract.one_click_convert' AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(convertAudits.length).toBeGreaterThanOrEqual(5);
    const convertAuditJson = JSON.stringify(convertAudits);
    expect(convertAuditJson).not.toContain('Nguyễn Gia Hạn Thử Việc');
    expect(convertAuditJson).not.toContain('Trần Chuyển Chính Thức');
    expect(convertAuditJson).not.toContain('GP-2026-8749');
    expect(convertAuditJson).not.toContain('Gia hạn trong trần');
  });

  it('preserves Global Mode parity for null probation_role_tier without VN Art. 25 6-day cap while keeping VN cap behavior (#13078)', async () => {
    const today = vietnamToday();
    const globalOrg = await setupOrg({
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const vnOrg = await setupOrg({
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });

    // 1. Hire a Global Mode employee with a 3-month (90-day) probation and null probation_role_tier
    // via the canonical recruiting handover flow.
    const globalStart = addCalendarDaysIso(today, -45)!;
    const expectedProbationEndOn = addCalendarDaysIso(globalStart, 89)!;
    const globalOpening = await globalOrg.exec<HrOpeningWritten>(globalOrg.owner, 'hr.recruiting.opening.add', {
      title: 'Staff Engineer Global',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      region: 'I',
    });
    const globalCandidate = await globalOrg.exec<HrCandidateWritten>(globalOrg.admin, 'hr.recruiting.candidate.add', {
      openingId: globalOpening.openingId,
      displayName: 'Alex Global Probation',
      email: 'alex.global@example.test',
    });
    const globalOffer = await globalOrg.exec<HrJobOfferWritten>(globalOrg.admin, 'hr.recruiting.offer.create', {
      candidateId: globalCandidate.candidateId,
      jobTitle: 'Staff Engineer Global',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      offeredBaseWage: '9000.00',
      probationWage: '7500.00',
      probationMonths: 3,
      startOn: globalStart,
    });
    await globalOrg.exec(globalOrg.owner, 'hr.recruiting.offer.approve', { offerId: globalOffer.offerId });
    await globalOrg.exec(globalOrg.admin, 'hr.recruiting.offer.mark_status', {
      offerId: globalOffer.offerId,
      status: 'sent',
    });
    await globalOrg.exec(globalOrg.admin, 'hr.recruiting.offer.mark_status', {
      offerId: globalOffer.offerId,
      status: 'accepted',
    });
    const globalHire = await globalOrg.exec<HrCandidateHireResult>(globalOrg.admin, 'hr.recruiting.candidate.hire', {
      candidateId: globalCandidate.candidateId,
    });

    const { rows: globalInitialTerms } = await adminPool.query<{
      probation_role_tier: string | null;
      probation_end_on: string | null;
    }>(
      `SELECT probation_role_tier, probation_end_on::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_from DESC, created_at DESC
        LIMIT 1`,
      [globalOrg.orgId, globalHire.employeeId],
    );
    expect(globalInitialTerms[0]).toEqual({
      probation_role_tier: null,
      probation_end_on: expectedProbationEndOn,
    });

    // (a1) Future probation_end_on outside horizonDays (day 20 of 90-day probation -> 69 days left):
    // must NOT be prematurely flagged as probation_overdue by VN Art. 25 'other' (6-day cap).
    const globalHubEarly = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: addCalendarDaysIso(globalStart, 20)!, horizonDays: 30 },
    );
    expect(globalHubEarly.hasOverdueViolations).toBe(false);
    expect(globalHubEarly.summary.totalActionable).toBe(0);
    expect(globalHubEarly.summary.probationOverdueCount).toBe(0);
    expect(globalHubEarly.summary.probationExceedsCapCount).toBe(0);

    // (a2) Future probation_end_on within horizonDays (10 days before probation_end_on):
    // classified strictly as probation_ending with null VN cap fields and probationExceedsCap = false.
    const globalHubEnding = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: addCalendarDaysIso(expectedProbationEndOn, -10)!, horizonDays: 30 },
    );
    expect(globalHubEnding.hasOverdueViolations).toBe(false);
    expect(globalHubEnding.summary.probationEndingCount).toBe(1);
    expect(globalHubEnding.summary.probationOverdueCount).toBe(0);
    expect(globalHubEnding.summary.probationExceedsCapCount).toBe(0);
    expect(globalHubEnding.items[0]).toMatchObject({
      employeeId: globalHire.employeeId,
      bucket: 'probation_ending',
      daysDelta: 10,
      probationRoleTier: null,
      probationEndOn: expectedProbationEndOn,
      probationCapDays: null,
      probationUsedDays: null,
      probationRemainingCapDays: null,
      maxProbationExtendedUntil: null,
      probationExceedsCap: false,
      recommendedAction: 'review_probation',
    });
    expect(globalHubEnding.items[0]!.statutoryReason).not.toContain('BLLĐ');

    // (a3) Past probation_end_on (5 days overdue):
    // flagged as probation_overdue strictly against probation_end_on with review_probation still allowed.
    const globalHubOverdue = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: addCalendarDaysIso(expectedProbationEndOn, 5)!, horizonDays: 30 },
    );
    expect(globalHubOverdue.hasOverdueViolations).toBe(true);
    expect(globalHubOverdue.summary.probationOverdueCount).toBe(1);
    expect(globalHubOverdue.summary.probationExceedsCapCount).toBe(0);
    expect(globalHubOverdue.items[0]).toMatchObject({
      employeeId: globalHire.employeeId,
      bucket: 'probation_overdue',
      daysDelta: -5,
      probationRoleTier: null,
      probationEndOn: expectedProbationEndOn,
      probationCapDays: null,
      probationUsedDays: null,
      probationRemainingCapDays: null,
      maxProbationExtendedUntil: null,
      probationExceedsCap: false,
      recommendedAction: 'review_probation',
    });
    expect(globalHubOverdue.items[0]!.statutoryReason).not.toContain('BLLĐ');

    // (b1) Probation extension still enforces strict probation_end_on ordering in Global Mode.
    await expect(
      globalOrg.exec(globalOrg.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: globalHire.employeeId,
            mode: 'extend_probation',
            extendedUntil: expectedProbationEndOn,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PROBATION_PERIOD_INVALID', status: 422 });

    // (b2) Probation extension to 120 total days succeeds cleanly without hitting VN Art. 25 6-day 'other' cap,
    // and keeps probation_role_tier = NULL in payroll_employment.
    const globalExtendedUntil = addCalendarDaysIso(expectedProbationEndOn, 30)!;
    const globalExtendRes = await globalOrg.exec<HrContractOneClickConvertResult>(
      globalOrg.admin,
      'hr.contract.one_click_convert',
      {
        items: [
          {
            employeeId: globalHire.employeeId,
            mode: 'extend_probation',
            extendedUntil: globalExtendedUntil,
            note: 'Extend Global probation by 30 days',
          },
        ],
      },
    );
    expect(globalExtendRes.convertedCount).toBe(1);
    expect(globalExtendRes.results[0]).toMatchObject({
      employeeId: globalHire.employeeId,
      mode: 'extend_probation',
      extendedUntil: globalExtendedUntil,
      art20Override: false,
    });

    const { rows: globalExtendedTerms } = await adminPool.query<{
      probation_role_tier: string | null;
      probation_end_on: string | null;
    }>(
      `SELECT probation_role_tier, probation_end_on::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalExtendRes.results[0]!.employmentId],
    );
    expect(globalExtendedTerms[0]).toEqual({
      probation_role_tier: null,
      probation_end_on: globalExtendedUntil,
    });

    const { rows: globalExtendAddendums } = await adminPool.query<{ change_summary: string }>(
      `SELECT change_summary FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalExtendRes.results[0]!.addendumId],
    );
    expect(globalExtendAddendums[0]!.change_summary).toContain(globalExtendedUntil);
    expect(globalExtendAddendums[0]!.change_summary).not.toContain('Điều 25');

    // After extension, evaluating before globalExtendedUntil shows probation_ending (not overdue),
    // and evaluating past globalExtendedUntil flags probation_overdue with convert_to_official.
    const globalHubAfterExtend = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: addCalendarDaysIso(expectedProbationEndOn, 5)!, horizonDays: 30 },
    );
    expect(globalHubAfterExtend.hasOverdueViolations).toBe(false);
    expect(globalHubAfterExtend.items[0]).toMatchObject({
      employeeId: globalHire.employeeId,
      bucket: 'probation_ending',
      daysDelta: 25,
      probationRoleTier: null,
      probationEndOn: globalExtendedUntil,
      probationExceedsCap: false,
    });

    const globalHubPastExtend = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: addCalendarDaysIso(globalExtendedUntil, 2)!, horizonDays: 30 },
    );
    expect(globalHubPastExtend.hasOverdueViolations).toBe(true);
    expect(globalHubPastExtend.items[0]).toMatchObject({
      employeeId: globalHire.employeeId,
      bucket: 'probation_overdue',
      daysDelta: -2,
      probationRoleTier: null,
      probationEndOn: globalExtendedUntil,
      probationExceedsCap: false,
      recommendedAction: 'convert_to_official',
    });

    // Converting the Global probation employee to official clears probation_end_on and exits the live Hub.
    const globalConvertRes = await globalOrg.exec<HrContractOneClickConvertResult>(
      globalOrg.admin,
      'hr.contract.one_click_convert',
      {
        items: [
          {
            employeeId: globalHire.employeeId,
            mode: 'convert_probation',
            note: 'Completed Global probation',
          },
        ],
      },
    );
    expect(globalConvertRes.convertedCount).toBe(1);
    expect(globalConvertRes.results[0]!.contractType).toBe('indefinite');
    const { rows: globalConvertAddendums } = await adminPool.query<{ change_summary: string }>(
      `SELECT change_summary FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalConvertRes.results[0]!.addendumId],
    );
    expect(globalConvertAddendums[0]!.change_summary).toContain('Converted to official employment');
    expect(globalConvertAddendums[0]!.change_summary).not.toContain('Chuyển sang hợp đồng');
    const globalHubCleared = await globalOrg.query<HrContractConversionHubResult>(
      globalOrg.admin,
      'hr.contract.conversion_hub',
      { horizonDays: 30 },
    );
    expect(globalHubCleared.summary.totalActionable).toBe(0);

    // Global renew_contract and convert_contract addenda also store English summaries without VN Art. 20 copy.
    const globalFixedEmp = await globalOrg.exec<HrWritten>(globalOrg.owner, 'hr.payroll.employee.add', {
      displayName: 'Sam Global Fixed',
      jobTitle: 'Product Designer',
      employment: {
        effectiveFrom: addCalendarDaysIso(today, -370)!,
        contractType: 'fixed_term',
        contractEndOn: addCalendarDaysIso(today, -5)!,
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '7000.00',
        payFunction: 'admin',
      },
    });
    const globalRenewRes = await globalOrg.exec<HrContractOneClickConvertResult>(
      globalOrg.admin,
      'hr.contract.one_click_convert',
      {
        items: [
          {
            employeeId: globalFixedEmp.employeeId!,
            mode: 'renew_contract',
            contractType: 'fixed_term',
            termMonths: 12,
          },
        ],
      },
    );
    const { rows: globalRenewAddendums } = await adminPool.query<{ change_summary: string }>(
      `SELECT change_summary FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalRenewRes.results[0]!.addendumId],
    );
    expect(globalRenewAddendums[0]!.change_summary).toContain('Renewed fixed-term contract');
    expect(globalRenewAddendums[0]!.change_summary).not.toContain('Gia hạn hợp đồng');

    const globalIndefRes = await globalOrg.exec<HrContractOneClickConvertResult>(
      globalOrg.admin,
      'hr.contract.one_click_convert',
      {
        items: [
          {
            employeeId: globalFixedEmp.employeeId!,
            mode: 'convert_contract',
            effectiveFrom: addCalendarDaysIso(today, 1)!,
          },
        ],
      },
    );
    const { rows: globalIndefAddendums } = await adminPool.query<{ change_summary: string }>(
      `SELECT change_summary FROM ludy_hr.contract_addendum WHERE org_id = $1 AND id = $2`,
      [globalOrg.orgId, globalIndefRes.results[0]!.addendumId],
    );
    expect(globalIndefAddendums[0]!.change_summary).toContain('Converted to indefinite-term contract');
    expect(globalIndefAddendums[0]!.change_summary).not.toContain('Điều 20');

    // (c) VN org with probation_role_tier = NULL still enforces existing VN Art. 25 'other' 6-day cap (no regression).
    // payroll_employment is append-only, so append a newer employment row with probation_role_tier = NULL.
    const vnInitialEffective = addCalendarDaysIso(today, -25)!;
    const vnStart = addCalendarDaysIso(today, -20)!;
    const vnProbationEndOn = addCalendarDaysIso(today, 9)!;
    const vnEmp = await vnOrg.exec<HrWritten>(vnOrg.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Văn VN Null Tier',
      jobTitle: 'Nhân viên VN',
      employment: {
        effectiveFrom: vnInitialEffective,
        contractType: 'fixed_term',
        contractEndOn: addCalendarDaysIso(today, 344)!,
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment (
         org_id,
         legal_entity_id,
         employee_id,
         effective_from,
         contract_type,
         region,
         base_wage,
         pay_function,
         contract_form,
         term_months,
         contract_end_on,
         fixed_term_sequence,
         probation_role_tier,
         probation_end_on,
         probation_wage,
         pay_basis,
         tax_resident,
         created_by
       )
       SELECT
         org_id,
         legal_entity_id,
         employee_id,
         $3::date,
         contract_type,
         region,
         base_wage,
         pay_function,
         contract_form,
         term_months,
         contract_end_on,
         fixed_term_sequence,
         NULL,
         $4::date,
         16000000,
         pay_basis,
         tax_resident,
         created_by
       FROM ludy_hr.payroll_employment
       WHERE org_id = $1 AND id = $2`,
      [vnOrg.orgId, vnEmp.employmentId!, vnStart, vnProbationEndOn],
    );

    const vnHub = await vnOrg.query<HrContractConversionHubResult>(
      vnOrg.admin,
      'hr.contract.conversion_hub',
      { asOf: today, horizonDays: 30 },
    );
    expect(vnHub.hasOverdueViolations).toBe(true);
    expect(vnHub.summary.probationOverdueCount).toBe(1);
    expect(vnHub.summary.probationExceedsCapCount).toBe(1);
    expect(vnHub.items[0]).toMatchObject({
      employeeId: vnEmp.employeeId,
      bucket: 'probation_overdue',
      probationRoleTier: null,
      probationCapDays: 6,
      probationRemainingCapDays: 0,
      probationExceedsCap: true,
      recommendedAction: 'convert_to_official',
    });

    await expect(
      vnOrg.exec(vnOrg.admin, 'hr.contract.one_click_convert', {
        items: [
          {
            employeeId: vnEmp.employeeId!,
            mode: 'extend_probation',
            extendedUntil: addCalendarDaysIso(vnProbationEndOn, 5)!,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'HR_PROBATION_CAP_EXCEEDED', status: 422 });
  });
});
