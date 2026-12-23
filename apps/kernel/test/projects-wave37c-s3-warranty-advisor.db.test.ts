// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 37C Slice 3 (#11969):
// Metered @Vy (gm) Warranty Coverage, Dispatch & Out-of-Warranty Quote Advisor.
// Covers:
//   - Manager-only RBAC & caller-RLS on projects.warranty.advisor_source (owner/admin allowed;
//     non-manager member & viewer 403; cross-org outsider & unknown snagId 404).
//   - Strict PII stripping before leaving module (reporter name/contact, email, VN phone,
//     tax code MST, bank account STK, URL, vendor name/contact/tax code never leaked).
//   - Deterministic coverage verdicts (in_warranty, needs_inspection with out-of-scope signal,
//     out_of_warranty on expired warranty) and exact decimal.js quote calculations.
//   - Metered @Vy execution under 'projects.warranty_advisor' via withAiScope, pre-check
//     short-circuits (forbidden, off, paused via kill switch, budget, busy), fail-closed
//     refused fallback, contract Zod validation, and strict ZERO DB writes.
import { randomUUID } from 'node:crypto';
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
  zProjectWarrantyAdvisorResult,
  type ProjectSnagMutateResult,
  type ProjectWarrantyMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  splitWarrantyScopeClauses,
  stripWarrantyAdvisorPii,
  type ProjectWarrantyAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectWarrantyAdvisor,
  projectWarrantyAdvisorAi,
} from '../src/project-warranty-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function shiftVnDate(daysOffset: number): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000 + daysOffset * 86_400_000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Projects Wave 37C Slice 3: Metered @Vy Warranty Coverage, Dispatch & Quote Advisor (#11969)', () => {
  const dbName = `ludy_test_w37c_s3_war_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37c-s3.test`;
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

  it('enforces manager RBAC & RLS, strips PII before leaving module, computes coverage/dispatch/quote, meters @Vy, and writes zero DB rows', async () => {
    expect(
      stripWarrantyAdvisorPii(
        'Lien he Anh Nguyen Van Bao 0912345678 bao@example.com MST 0312345678 STK 19033445566 https://evil.test',
        200,
      ),
    ).not.toMatch(/0912345678|bao@example\.com|0312345678|19033445566|https:\/\//);

    // Single-word reporter names must not strip ordinary lowercase Vietnamese defect words ("sơn", "lan can")
    const boundaryRedacted = stripWarrantyAdvisorPii(
      'Cần sơn lại tường gần lan can theo phản ánh của Sơn và Lan',
      200,
      ['Sơn', 'Lan'],
    );
    expect(boundaryRedacted).toContain('sơn lại tường');
    expect(boundaryRedacted).toContain('lan can');
    expect(boundaryRedacted).not.toContain('Sơn');
    expect(boundaryRedacted).not.toContain('Lan');

    // PERSON_LABEL_RE must strip capitalized names after "Khách hàng:" while keeping lowercase defect prose
    const personLabelKept = stripWarrantyAdvisorPii(
      'Khách hàng: tường phòng khách bị nứt sau bàn giao',
      200,
    );
    expect(personLabelKept).toContain('tường phòng khách bị nứt');
    const personLabelStripped = stripWarrantyAdvisorPii(
      'Khách hàng: Nguyễn Văn An phản ánh tường bị nứt',
      200,
    );
    expect(personLabelStripped).not.toContain('Nguyễn Văn An');
    expect(personLabelStripped).toContain('tường bị nứt');

    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const outsider = await person('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Warranty Advisor Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const proj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Hoan thien nha pho Q7 - khach@example.com 0987654321',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '500000.0000',
      },
    );

    const activeWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: proj.projectId,
        title: 'Bao hanh chong tham va tran thach cao',
        scopeMd: 'Chong tham san mai, tran thach cao, son noi that.',
        warrantyStartOn: shiftVnDate(-60),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '20000000.0000',
        retentionCurrency: 'VND',
      },
    );

    const expiredWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: proj.projectId,
        title: 'Bao hanh he thong dien nuoc',
        scopeMd: 'He thong ong nuoc va van khoa.',
        warrantyStartOn: shiftVnDate(-400),
        warrantyEndOn: shiftVnDate(-30),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );

    const workOrder = await rt.execute<{ workOrder: { id: string; vendorName: string } }>(
      'projects.work_order.create',
      {
        projectId: proj.projectId,
        vendorName: 'Cong ty Chong Tham Minh Phuc Secret',
        vendorKind: 'company',
        vendorContact: 'thau@example.com / 0900000001',
        vendorTaxCode: '0311223345',
        title: 'Thi cong chong tham tran va san mai',
        scopeMd: 'Chong tham tran bep, xu ly khe nut.',
        agreedAmount: '15000000.0000',
        currency: 'VND',
        vatRate: '8%',
      },
      { actor: asUser(owner.userId), orgId },
    );

    const snagInWarranty = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Tham nuoc tran bep lien he khachhang@example.com 0912345678',
        description: 'Vet tham xuat hien gan ong dan, MST 0312345678, STK 19033445566, https://phish.test/x',
        location: 'Tang 2 phong bep',
        severity: 'critical',
        warrantyId: activeWarranty.warranty.id,
        assigneeUserId: member.userId,
        reporterName: 'Tran Van ReporterSecret',
        reporterContact: '0900000003 / reporter@example.com',
      },
    );

    const snagOutOfScope = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Nut kinh do va dap ben thu ba',
        description: 'Phat hien va dap ngoai pham vi bao hanh tai khu vuc bep.',
        severity: 'major',
        warrantyId: activeWarranty.warranty.id,
      },
    );

    const snagExpired = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Ro ri van nuoc sau het han',
        description: 'Van khoa nuoc hong sau thoi han bao hanh.',
        severity: 'major',
        warrantyId: expiredWarranty.warranty.id,
      },
    );

    // 1. RBAC & tenancy enforcement
    await expect(
      query(orgId, member.userId, 'projects.warranty.advisor_source', {
        projectId: proj.projectId,
        snagId: snagInWarranty.snag.id,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(orgId, viewer.userId, 'projects.warranty.advisor_source', {
        projectId: proj.projectId,
        snagId: snagInWarranty.snag.id,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      query(otherOrgId, outsider.userId, 'projects.warranty.advisor_source', {
        projectId: proj.projectId,
        snagId: snagInWarranty.snag.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(orgId, owner.userId, 'projects.warranty.advisor_source', {
        projectId: proj.projectId,
        snagId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 2. Owner and admin can read; strict PII stripping at module boundary
    const adminSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      admin.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagInWarranty.snag.id, locale: 'vi' },
    );
    const { displayLabelsByTargetId, vendorNamesByTargetId, ...promptSafe } = adminSource;
    const serialized = JSON.stringify(promptSafe);
    expect(serialized).not.toContain('khach@example.com');
    expect(serialized).not.toContain('0987654321');
    expect(serialized).not.toContain('khachhang@example.com');
    expect(serialized).not.toContain('0912345678');
    expect(serialized).not.toContain('0312345678');
    expect(serialized).not.toContain('19033445566');
    expect(serialized).not.toContain('https://phish.test');
    expect(serialized).not.toContain('ReporterSecret');
    expect(serialized).not.toContain('0900000003');
    expect(serialized).not.toContain('Minh Phuc Secret');
    expect(serialized).not.toContain('thau@example.com');
    expect(serialized).not.toContain('0311223345');
    // Server-only display & vendor maps resolve real vendor names outside LLM prompt payloads
    expect(displayLabelsByTargetId[workOrder.workOrder.id]).toContain('Minh Phuc Secret');
    expect(vendorNamesByTargetId[workOrder.workOrder.id]).toBe(
      'Cong ty Chong Tham Minh Phuc Secret',
    );

    expect(adminSource.deterministicCoverageVerdict).toBe('in_warranty');
    expect(adminSource.deterministicMatchedWarrantyId).toBe(activeWarranty.warranty.id);
    expect(adminSource.verifiedFlagCodes).toContain('WITHIN_WARRANTY_WINDOW');
    expect(adminSource.verifiedFlagCodes).toContain('CRITICAL_DEFECT');
    expect(adminSource.deterministicOutOfWarrantyQuoteLines).toEqual([]);
    expect(
      adminSource.candidates.some(
        (c) => c.kind === 'subcontractor' && c.targetId === workOrder.workOrder.id,
      ),
    ).toBe(true);

    // 3. Out-of-scope signal within active window -> needs_inspection + decimal.js quote skeleton
    const outOfScopeSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagOutOfScope.snag.id, locale: 'vi' },
    );
    expect(outOfScopeSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(outOfScopeSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');
    expect(outOfScopeSource.deterministicOutOfWarrantyQuoteLines.length).toBeGreaterThan(0);
    expect(outOfScopeSource.deterministicOutOfWarrantyQuoteLines[0]?.estimatedUnitPrice).toBe(
      '500000.0000',
    );
    expect(outOfScopeSource.deterministicOutOfWarrantyQuoteLines[0]?.estimatedTotal).toBe(
      '1000000.0000',
    );

    // 4. Expired warranty -> out_of_warranty + decimal.js quote skeleton
    const expiredSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagExpired.snag.id, locale: 'en' },
    );
    expect(expiredSource.deterministicCoverageVerdict).toBe('out_of_warranty');
    expect(expiredSource.verifiedFlagCodes).toContain('WARRANTY_EXPIRED');
    expect(expiredSource.deterministicOutOfWarrantyQuoteLines[0]?.estimatedTotal).toBe(
      '1000000.0000',
    );

    // 4b. Reported before expiry, assessed after expiry -> in_warranty based on snag reportedOn
    const snagReportedBeforeExpiry = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Tham nuoc bao truoc khi het han bao hanh',
        description: 'Su co duoc khach bao trong thoi gian bao hanh nhung danh gia tre.',
        severity: 'major',
        warrantyId: expiredWarranty.warranty.id,
      },
    );
    const backdatedDay = shiftVnDate(-100);
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_snag
            SET created_at = ($1::date + TIME '05:00:00') AT TIME ZONE 'Asia/Ho_Chi_Minh'
          WHERE org_id = $2 AND id = $3`,
        [backdatedDay, orgId, snagReportedBeforeExpiry.snag.id],
      );
    });
    const backdatedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagReportedBeforeExpiry.snag.id, locale: 'vi' },
    );
    expect(backdatedSource.snag.reportedOn).toBe(backdatedDay);
    expect(backdatedSource.deterministicCoverageVerdict).toBe('in_warranty');
    expect(backdatedSource.verifiedFlagCodes).toContain('WITHIN_WARRANTY_WINDOW');
    expect(backdatedSource.verifiedFlagCodes).not.toContain('WARRANTY_EXPIRED');

    // 4c. Mixed retentionCurrency (USD) on a VND project -> quote currency MUST remain project.budgetCurrency (VND)
    const usdRetentionWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: proj.projectId,
        title: 'Bao hanh he thong lanh ky quy USD',
        scopeMd: 'He thong may lanh trung tam.',
        warrantyStartOn: shiftVnDate(-400),
        warrantyEndOn: shiftVnDate(-20),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '500.0000',
        retentionCurrency: 'USD',
      },
    );
    const snagMixedCurrency = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Loi may lanh sau het han bao hanh',
        severity: 'minor',
        warrantyId: usdRetentionWarranty.warranty.id,
      },
    );
    const mixedCurrencySource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagMixedCurrency.snag.id, locale: 'vi' },
    );
    expect(mixedCurrencySource.currency).toBe('VND');
    expect(mixedCurrencySource.deterministicOutOfWarrantyQuoteLines[0]?.estimatedUnitPrice).toBe(
      '500000.0000',
    );

    // 4d. Voided linked warranty rematches to active reissued warranty -> needs_inspection (not out_of_warranty)
    const voidedWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: proj.projectId,
        title: 'Bao hanh chong tham ban cu',
        scopeMd: 'Chong tham san mai.',
        warrantyStartOn: shiftVnDate(-60),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const snagOnVoided = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Tham nuoc tran khu vuc bep sau cap lai phieu',
        severity: 'major',
        warrantyId: voidedWarranty.warranty.id,
      },
    );
    await exec(orgId, owner.userId, 'projects.warranty.update', {
      projectId: proj.projectId,
      warrantyId: voidedWarranty.warranty.id,
      status: 'voided',
      note: 'Reissued under active warranty',
    });
    const rematchedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagOnVoided.snag.id, locale: 'vi' },
    );
    expect(rematchedSource.deterministicMatchedWarrantyId).toBe(activeWarranty.warranty.id);
    expect(rematchedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(rematchedSource.verifiedFlagCodes).toContain('WITHIN_WARRANTY_WINDOW');
    expect(rematchedSource.verifiedFlagCodes).toContain('WARRANTY_VOIDED_OR_CLOSED');

    // 4e. Out-of-scope exclusion past character 600 is still detected on full raw snag text
    const longPrefix = `${'Chi tiet kiem tra hien truong binh thuong khong co dau hieu bat thuong. '.repeat(11)}`;
    expect(longPrefix.length).toBeGreaterThan(650);
    const snagLongExclusion = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Kiem tra tran thach cao phong hop',
        description: `${longPrefix}Ghi chu bo sung: khach hang tự ý đục phá vách ngăn.`,
        severity: 'major',
        warrantyId: activeWarranty.warranty.id,
      },
    );
    const longExclusionSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagLongExclusion.snag.id, locale: 'vi' },
    );
    expect(longExclusionSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');
    expect(longExclusionSource.deterministicCoverageVerdict).toBe('needs_inspection');

    // 4f. Accented ordinary Vietnamese words ("tu sửa", "tủ y tế") do NOT false-positive as out-of-scope
    const snagAccentedBenign = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Cần tu sửa bản lề tủ y tế khu vực sảnh',
        description: 'Bản lề tủ y tế bị lỏng sau khi bàn giao, đề nghị tu sửa theo bảo hành.',
        severity: 'minor',
        warrantyId: activeWarranty.warranty.id,
      },
    );
    const accentedBenignSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagAccentedBenign.snag.id, locale: 'vi' },
    );
    expect(accentedBenignSource.verifiedFlagCodes).not.toContain('OUT_OF_SCOPE_SIGNAL');
    expect(accentedBenignSource.deterministicCoverageVerdict).toBe('in_warranty');

    // 4g. Returned candidates are ranked (top candidate matches deterministicDispatchRecommendations[0])
    expect(adminSource.candidates[0]?.targetId).toBe(
      adminSource.deterministicDispatchRecommendations[0]?.targetId,
    );

    // 4h. Unlinked unrelated defect (electrical defect when only active warranty is waterproofing) -> needs_inspection
    const snagUnlinkedUnrelated = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: proj.projectId,
        title: 'Chay cau dao tong va o cam phong ky thuat',
        description: 'Aptomat nhay lien tuc khi bat dieu hoa tang 3.',
        severity: 'major',
      },
    );
    const unlinkedUnrelatedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagUnlinkedUnrelated.snag.id, locale: 'vi' },
    );
    expect(unlinkedUnrelatedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(unlinkedUnrelatedSource.deterministicOutOfWarrantyQuoteLines.length).toBeGreaterThan(0);

    // 4i. Renewed warranty with weaker keyword overlap than expired linked warranty still rematches -> needs_inspection
    const renewedPlumbingWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: proj.projectId,
        title: 'Gia han bao hanh he thong dien nuoc',
        scopeMd: 'Gia han he thong dien nuoc cong trinh.',
        warrantyStartOn: shiftVnDate(-29),
        warrantyEndOn: shiftVnDate(335),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const renewedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: proj.projectId, snagId: snagExpired.snag.id, locale: 'vi' },
    );
    expect(renewedSource.deterministicMatchedWarrantyId).toBe(renewedPlumbingWarranty.warranty.id);
    expect(renewedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(renewedSource.verifiedFlagCodes).toContain('WITHIN_WARRANTY_WINDOW');
    expect(renewedSource.verifiedFlagCodes).toContain('WARRANTY_EXPIRED');

    // 4i2. Expired linked warranty with an active general-scope project warranty (zero trade tokens,
    // e.g. "Bảo hành công trình" with null scope_md) rematches conservatively -> needs_inspection
    const generalRenewalProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an bao hanh chung gia han',
        budgetCurrency: 'VND',
      },
    );
    const expiredTradeWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: generalRenewalProj.projectId,
        title: 'Bảo hành cấp thoát nước',
        scopeMd: 'Ống cấp nước lạnh và phụ kiện van khóa.',
        warrantyStartOn: shiftVnDate(-400),
        warrantyEndOn: shiftVnDate(-30),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const generalActiveWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: generalRenewalProj.projectId,
        title: 'Bảo hành công trình',
        warrantyStartOn: shiftVnDate(-20),
        warrantyEndOn: shiftVnDate(340),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const snagOnExpiredWithGeneralActive = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: generalRenewalProj.projectId,
        title: 'Rò rỉ van khóa ống cấp nước',
        severity: 'major',
        warrantyId: expiredTradeWarranty.warranty.id,
      },
    );
    const generalRenewalSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      {
        projectId: generalRenewalProj.projectId,
        snagId: snagOnExpiredWithGeneralActive.snag.id,
        locale: 'vi',
      },
    );
    expect(generalRenewalSource.deterministicMatchedWarrantyId).toBe(
      generalActiveWarranty.warranty.id,
    );
    expect(generalRenewalSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(generalRenewalSource.verifiedFlagCodes).toContain('WITHIN_WARRANTY_WINDOW');
    expect(generalRenewalSource.verifiedFlagCodes).toContain('WARRANTY_EXPIRED');
    expect(generalRenewalSource.deterministicCoverageRationale).toContain('phiếu bảo hành chung');

    // 4j. Closed warranty on a separate project where defect was reported during its term -> needs_inspection
    const closedProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an kiem tra phieu da dong',
        budgetCurrency: 'VND',
      },
    );
    const closedWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: closedProj.projectId,
        title: 'Bao hanh cua go noi that',
        scopeMd: 'Cua go, ban le va khoa cua.',
        warrantyStartOn: shiftVnDate(-60),
        warrantyEndOn: shiftVnDate(120),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const snagOnClosed = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: closedProj.projectId,
        title: 'Cửa gỗ phòng họp bị kẹt bản lề',
        severity: 'minor',
        warrantyId: closedWarranty.warranty.id,
      },
    );
    await exec(orgId, owner.userId, 'projects.warranty.update', {
      projectId: closedProj.projectId,
      warrantyId: closedWarranty.warranty.id,
      status: 'closed',
    });
    const closedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: closedProj.projectId, snagId: snagOnClosed.snag.id, locale: 'vi' },
    );
    expect(closedSource.deterministicMatchedWarrantyId).toBe(closedWarranty.warranty.id);
    expect(closedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(closedSource.verifiedFlagCodes).toContain('WARRANTY_VOIDED_OR_CLOSED');

    // 4k. Negation words ("không") and items inside exclusion clauses ("không bao gồm bóng đèn")
    // MUST NOT count as positive scope overlap for unlinked defects -> needs_inspection
    const exclusionProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an kiem tra dieu khoan loai tru',
        budgetCurrency: 'VND',
      },
    );
    const exclusionWarranty = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: exclusionProj.projectId,
        title: 'Bảo hành hệ thống điện',
        scopeMd: 'Hệ thống dây dẫn điện âm tường, không bao gồm bóng đèn và hao mòn tự nhiên.',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const snagNegationOnly = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: exclusionProj.projectId,
        title: 'Cửa không đóng được tại sảnh',
        severity: 'minor',
      },
    );
    const negationSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: exclusionProj.projectId, snagId: snagNegationOnly.snag.id, locale: 'vi' },
    );
    expect(negationSource.deterministicCoverageVerdict).toBe('needs_inspection');

    const snagExcludedItem = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: exclusionProj.projectId,
        title: 'Bóng đèn hỏng tại hành lang tầng 2',
        severity: 'minor',
      },
    );
    const excludedItemSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: exclusionProj.projectId, snagId: snagExcludedItem.snag.id, locale: 'vi' },
    );
    expect(excludedItemSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(excludedItemSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');

    // Excluded item sharing a generic positive trade word ("điện") MUST still force needs_inspection
    // for BOTH unlinked and explicitly linked defects
    const snagExcludedSharedTradeUnlinked = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: exclusionProj.projectId,
        title: 'Bóng đèn điện hỏng tại hành lang tầng 2',
        severity: 'minor',
      },
    );
    const excludedSharedUnlinkedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      {
        projectId: exclusionProj.projectId,
        snagId: snagExcludedSharedTradeUnlinked.snag.id,
        locale: 'vi',
      },
    );
    expect(excludedSharedUnlinkedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(excludedSharedUnlinkedSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');

    const snagExcludedSharedTradeLinked = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: exclusionProj.projectId,
        title: 'Bóng đèn điện hỏng tại phòng họp',
        severity: 'minor',
        warrantyId: exclusionWarranty.warranty.id,
      },
    );
    const excludedSharedLinkedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      {
        projectId: exclusionProj.projectId,
        snagId: snagExcludedSharedTradeLinked.snag.id,
        locale: 'vi',
      },
    );
    expect(excludedSharedLinkedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(excludedSharedLinkedSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');

    // 4l. Multi-line scope_md exclusion heading + bullets drops excluded bullets while keeping
    // covered items on subsequent lines intact
    const multilineProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an kiem tra scope nhieu dong',
        budgetCurrency: 'VND',
      },
    );
    await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
      projectId: multilineProj.projectId,
      title: 'Bảo hành hoàn thiện',
      scopeMd: 'Không bao gồm:\n- Bóng đèn chiếu sáng\n- Công tắc ổ cắm\nChống thấm sàn mái và trần thạch cao',
      warrantyStartOn: shiftVnDate(-30),
      warrantyEndOn: shiftVnDate(180),
      slaResponseHours: 24,
      slaResolutionHours: 72,
      retentionAmount: '0.0000',
      retentionCurrency: 'VND',
    });
    const snagExcludedBullet = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: multilineProj.projectId,
        title: 'Hỏng công tắc ổ cắm phòng khách',
        severity: 'minor',
      },
    );
    const excludedBulletSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: multilineProj.projectId, snagId: snagExcludedBullet.snag.id, locale: 'vi' },
    );
    expect(excludedBulletSource.deterministicCoverageVerdict).toBe('needs_inspection');

    const snagCoveredNextLine = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: multilineProj.projectId,
        title: 'Thấm nước sàn mái khu vực sân thượng',
        severity: 'major',
      },
    );
    const coveredNextLineSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: multilineProj.projectId, snagId: snagCoveredNextLine.snag.id, locale: 'vi' },
    );
    expect(coveredNextLineSource.deterministicCoverageVerdict).toBe('in_warranty');

    // 4m. Markdown exclusion heading variants ("Exclusions:\n- ...", "**Không bao gồm:**\n- ...",
    // "## Không bao gồm\n\n- ...") all drop excluded bullets and trigger OUT_OF_SCOPE_SIGNAL + needs_inspection
    for (const [idx, variant] of [
      {
        scopeMd: 'Electrical wiring\n\nExclusions:\n- Light bulbs\n- Fuses',
        snagTitle: 'Electrical light bulbs failure in lobby',
      },
      {
        scopeMd: 'Hệ thống dây dẫn điện\n**Không bao gồm:**\n- Bóng đèn chiếu sáng',
        snagTitle: 'Bóng đèn chiếu sáng bị cháy tại hành lang',
      },
      {
        scopeMd: 'Hệ thống dây dẫn điện\n## Không bao gồm\n\n- Bóng đèn chiếu sáng',
        snagTitle: 'Bóng đèn chiếu sáng bị nhấp nháy',
      },
    ].entries()) {
      const varProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: `Du an exclusion heading ${idx + 1}`, budgetCurrency: 'VND' },
      );
      await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
        projectId: varProj.projectId,
        title: `Bao hanh variant ${idx + 1}`,
        scopeMd: variant.scopeMd,
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      });
      const varSnag = await exec<ProjectSnagMutateResult>(
        orgId,
        owner.userId,
        'projects.snag.create',
        {
          projectId: varProj.projectId,
          title: variant.snagTitle,
          severity: 'minor',
        },
      );
      const varSource = await query<ProjectWarrantyAdvisorSource>(
        orgId,
        owner.userId,
        'projects.warranty.advisor_source',
        { projectId: varProj.projectId, snagId: varSnag.snag.id, locale: 'vi' },
      );
      expect(varSource.deterministicCoverageVerdict).toBe('needs_inspection');
      expect(varSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');
    }

    // 4n. Semicolon exclusion lists, unbulleted blocks after ":", inline numbered lists,
    // mixed bullet lists preserving sibling covered bullets, and O(N) 8,000-char timing guard
    for (const [idx, fmt] of [
      {
        scopeMd: 'Hệ thống dây dẫn điện; không bao gồm bóng đèn; công tắc; ổ cắm',
        excludedSnagTitle: 'Hỏng công tắc điện tại hành lang',
        coveredSnagTitle: 'Sự cố dây dẫn điện phòng kỹ thuật',
      },
      {
        scopeMd: 'Hệ thống dây dẫn điện\n\nKhông bao gồm:\nBóng đèn\nCông tắc\n\nChống thấm sàn mái',
        excludedSnagTitle: 'Hỏng công tắc tại phòng khách',
        coveredSnagTitle: 'Thấm nước sàn mái sân thượng',
      },
      {
        scopeMd: 'Hệ thống dây dẫn điện. Không bao gồm: 1. Bóng đèn 2. Công tắc',
        excludedSnagTitle: 'Hỏng công tắc phòng họp',
        coveredSnagTitle: 'Chập dây dẫn điện khu vực bếp',
      },
      {
        scopeMd: '- Hệ thống dây dẫn điện\n- Không bao gồm bóng đèn\n- Chống thấm sàn mái',
        excludedSnagTitle: 'Bóng đèn phòng họp bị cháy',
        coveredSnagTitle: 'Thấm nước sàn mái khu vực sân thượng',
      },
      {
        // Lead-in phrase with words between trigger and colon (VI)
        scopeMd: 'Hệ thống dây dẫn điện.\nKhông bao gồm các hạng mục sau:\n- Bóng đèn\n- Công tắc',
        excludedSnagTitle: 'Hỏng công tắc phòng họp',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 2',
      },
      {
        // Lead-in phrase with words between trigger and colon (EN)
        scopeMd: 'Wiring and electrical panels.\nExclusions include:\n- Light bulbs\n- Wall switches',
        excludedSnagTitle: 'Broken wall switches in meeting room',
        coveredSnagTitle: 'Faulty electrical panels on floor 2',
      },
      {
        // Numbered exclusion heading followed by unindented unordered bullets
        scopeMd: '1. Phạm vi: dây dẫn điện\n2. Không bao gồm:\n- Bóng đèn\n- Công tắc\n3. Chống thấm sàn mái',
        excludedSnagTitle: 'Hỏng công tắc hành lang',
        coveredSnagTitle: 'Thấm nước sàn mái khu vực sân thượng',
      },
      {
        // Loose Markdown list with blank lines between excluded bullets
        scopeMd: 'Phạm vi: hệ thống dây dẫn điện.\nKhông bao gồm:\n- Bóng đèn\n\n- Công tắc\n\nChống thấm sàn mái.',
        excludedSnagTitle: 'Hỏng công tắc tầng 1',
        coveredSnagTitle: 'Thấm nước sàn mái khu vực sân thượng',
      },
      {
        // Subject-first VI exclusion must NOT invert coverage or swallow following covered line
        scopeMd: 'Bóng đèn không bảo hành\nHệ thống dây dẫn điện bảo hành 24 tháng',
        excludedSnagTitle: 'Bóng đèn phòng họp bị cháy',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Subject-first VI "không được bảo hành" phrasing
        scopeMd: 'Hệ thống dây dẫn điện. Bóng đèn không được bảo hành.',
        excludedSnagTitle: 'Bóng đèn hành lang không sáng',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Bare "trừ" phrasing in VI
        scopeMd: 'Hệ thống dây dẫn điện, trừ bóng đèn và công tắc.',
        excludedSnagTitle: 'Hỏng công tắc phòng giám đốc',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Subject-first EN exclusion followed by covered sentence on same line
        scopeMd: 'Light bulbs are not covered. Electrical wiring is covered.',
        excludedSnagTitle: 'Flickering light bulbs in lobby',
        coveredSnagTitle: 'Damaged electrical wiring on floor 2',
      },
      {
        // Comma-separated positive clause followed by subject-first VI exclusion
        scopeMd: 'Hệ thống dây dẫn điện được bảo hành, bóng đèn không bảo hành.',
        excludedSnagTitle: 'Bóng đèn phòng họp bị cháy',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Comma-separated positive clause followed by subject-first EN exclusion
        scopeMd: 'Electrical wiring is covered, light bulbs are not covered.',
        excludedSnagTitle: 'Broken light bulbs in hallway',
        coveredSnagTitle: 'Damaged electrical wiring on floor 2',
      },
      {
        // Subject-first EN exclusion with "excluded from warranty"
        scopeMd: 'Electrical wiring is covered. Light bulbs are excluded from warranty.',
        excludedSnagTitle: 'Broken light bulbs in lobby',
        coveredSnagTitle: 'Damaged electrical wiring on floor 2',
      },
      {
        // Subject-first VI exclusion with trailing "bảo hành" and "bị loại trừ"
        scopeMd: 'Hệ thống dây dẫn điện bảo hành 24 tháng.\nBóng đèn không áp dụng bảo hành.\nCông tắc bị loại trừ.',
        excludedSnagTitle: 'Hỏng công tắc và bóng đèn phòng họp',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Heading "Ngoài phạm vi bảo hành:" followed by bullets
        scopeMd: 'Hệ thống dây dẫn điện.\nNgoài phạm vi bảo hành:\n- Bóng đèn\n- Công tắc',
        excludedSnagTitle: 'Bóng đèn phòng họp bị cháy',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Subject-first "nằm ngoài phạm vi bảo hành" and "không nằm trong phạm vi bảo hành"
        scopeMd: 'Hệ thống dây dẫn điện. Bóng đèn nằm ngoài phạm vi bảo hành. Công tắc không nằm trong phạm vi bảo hành.',
        excludedSnagTitle: 'Hỏng công tắc hành lang',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // EN "Out of warranty scope:" heading and subject-first "out of scope"
        scopeMd: 'Electrical wiring covered.\nOut of warranty scope:\n- Light bulbs\nWall switches are out of scope.',
        excludedSnagTitle: 'Broken wall switches in lobby',
        coveredSnagTitle: 'Damaged electrical wiring on floor 2',
      },
      {
        // Hard-wrapped object-taking trigger across newline
        scopeMd: 'Hệ thống dây dẫn điện, không bao gồm\nbóng đèn và công tắc.',
        excludedSnagTitle: 'Bóng đèn phòng họp bị cháy',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // Hard-wrapped inline exclusion continuing with conjunction "và" on next line
        scopeMd: 'Hệ thống dây dẫn điện, không bao gồm bóng đèn\nvà công tắc.',
        excludedSnagTitle: 'Hỏng công tắc phòng họp',
        coveredSnagTitle: 'Đứt dây dẫn điện tầng 3',
      },
      {
        // 2-character accented Vietnamese nouns ("đá", "gỗ") in exclusions must not be dropped
        scopeMd: 'Tủ bếp và bản lề. Không bao gồm đá và gỗ.',
        excludedSnagTitle: 'Mặt đá bếp bị nứt và phồng gỗ',
        coveredSnagTitle: 'Hỏng bản lề tủ bếp',
      },
      {
        // "thấm" in exclusions must not be discarded as a generic word
        scopeMd: 'Sơn hoàn thiện tường nội thất. Không bao gồm chống thấm.',
        excludedSnagTitle: 'Thấm trần khu vực hành lang',
        coveredSnagTitle: 'Bong tróc sơn tường nội thất',
      },
      {
        // EN "does not include" and contractions ("aren't covered", "doesn't cover")
        scopeMd: 'Electrical wiring. Warranty does not include light bulbs.',
        excludedSnagTitle: 'Burnt out light bulbs in office',
        coveredSnagTitle: 'Faulty electrical wiring on floor 2',
      },
      {
        // Subject-first EN contraction ("aren't covered")
        scopeMd: "Electrical wiring is covered. Light bulbs aren't covered.",
        excludedSnagTitle: 'Flickering light bulbs in hallway',
        coveredSnagTitle: 'Faulty electrical wiring on floor 2',
      },
      {
        // Subject-first VI exclusion followed by comma and covered clause
        scopeMd: 'Bóng đèn không bảo hành, dây điện được bảo hành.',
        excludedSnagTitle: 'Bóng đèn hỏng tại hành lang',
        coveredSnagTitle: 'Đứt dây điện tầng 2',
      },
      {
        // Subject-first EN exclusion followed by comma + contrastive conjunction ("but")
        scopeMd: 'Light bulbs are not covered, but wiring is covered.',
        excludedSnagTitle: 'Flickering light bulbs in hallway',
        coveredSnagTitle: 'Faulty electrical wiring on floor 2',
      },
      {
        // Parenthetical subject-first exclusion on bullet item ("- Bóng đèn (không bảo hành)")
        scopeMd: 'Hệ thống dây điện được bảo hành.\n- Bóng đèn (không bảo hành)',
        excludedSnagTitle: 'Bóng đèn hỏng tại phòng họp',
        coveredSnagTitle: 'Đứt dây điện tầng 2',
      },
    ].entries()) {
      const fmtProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: `Du an exclusion format ${idx + 1}`, budgetCurrency: 'VND' },
      );
      const fmtWar = await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
        projectId: fmtProj.projectId,
        title: `Bao hanh format ${idx + 1}`,
        scopeMd: fmt.scopeMd,
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      });
      // Both unlinked and explicitly linked excluded snags must raise OUT_OF_SCOPE_SIGNAL -> needs_inspection
      for (const linkWarranty of [false, true]) {
        const exclSnag = await exec<ProjectSnagMutateResult>(
          orgId,
          owner.userId,
          'projects.snag.create',
          {
            projectId: fmtProj.projectId,
            title: fmt.excludedSnagTitle,
            severity: 'minor',
            ...(linkWarranty ? { warrantyId: fmtWar.warranty.id } : {}),
          },
        );
        const exclSource = await query<ProjectWarrantyAdvisorSource>(
          orgId,
          owner.userId,
          'projects.warranty.advisor_source',
          { projectId: fmtProj.projectId, snagId: exclSnag.snag.id, locale: 'vi' },
        );
        expect(exclSource.deterministicCoverageVerdict).toBe('needs_inspection');
        expect(exclSource.verifiedFlagCodes).toContain('OUT_OF_SCOPE_SIGNAL');
      }

      const covSnag = await exec<ProjectSnagMutateResult>(
        orgId,
        owner.userId,
        'projects.snag.create',
        { projectId: fmtProj.projectId, title: fmt.coveredSnagTitle, severity: 'major' },
      );
      const covSource = await query<ProjectWarrantyAdvisorSource>(
        orgId,
        owner.userId,
        'projects.warranty.advisor_source',
        { projectId: fmtProj.projectId, snagId: covSnag.snag.id, locale: 'vi' },
      );
      expect(covSource.deterministicCoverageVerdict).toBe('in_warranty');
      expect(covSource.verifiedFlagCodes).not.toContain('OUT_OF_SCOPE_SIGNAL');
    }

    // Direct split assertions for subject-first comma, contrastive conjunction, and parenthetical exclusions
    const viCommaSplit = splitWarrantyScopeClauses('Bóng đèn không bảo hành, dây điện được bảo hành.');
    expect(viCommaSplit.excludedScope).toContain('Bóng đèn');
    expect(viCommaSplit.excludedScope).not.toContain('dây điện');
    expect(viCommaSplit.positiveScope).toContain('dây điện');
    expect(viCommaSplit.positiveScope).not.toContain('Bóng đèn');

    const enContrastSplit = splitWarrantyScopeClauses('Light bulbs are not covered, but wiring is covered.');
    expect(enContrastSplit.excludedScope).toContain('Light bulbs');
    expect(enContrastSplit.excludedScope).not.toContain('wiring');
    expect(enContrastSplit.positiveScope).toContain('wiring');
    expect(enContrastSplit.positiveScope).not.toContain('Light bulbs');

    const parenSplit = splitWarrantyScopeClauses('- Bóng đèn (không bảo hành)');
    expect(parenSplit.excludedScope).toContain('Bóng đèn');
    expect(parenSplit.positiveScope.trim()).toBe('');

    // ReDoS regression guard: 8,000-character adversarial input runs in linear time (< 1000 ms)
    const adversarialScope = `${'except '.repeat(380)}${' '.repeat(5300)}x`;
    const startedAt = performance.now();
    const splitRes = splitWarrantyScopeClauses(adversarialScope);
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(splitRes.excludedScope.length).toBeGreaterThan(0);

    // 4n2. Trigger words ("loại", "áp", "exclusions") MUST be stripped before tokenizing exclusions:
    //   - "Hệ thống điện, loại trừ thiết bị điện" -> opaque exclusion -> needs_inspection (linked & unlinked)
    //   - "Electrical wiring. Exclusions: electrical work" -> opaque exclusion -> needs_inspection
    //   - "Ống nước. Bóng đèn không áp dụng bảo hành." + "Ống nước áp lực yếu" -> in_warranty (no false "áp" hit)
    //   - "Hệ thống điện. Không bao gồm hao mòn tự nhiên." -> covered defect stays in_warranty (generic wear not opaque)
    const opaqueViProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an loai tru opaque VI', budgetCurrency: 'VND' },
    );
    const opaqueViWar = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: opaqueViProj.projectId,
        title: 'Bảo hành điện',
        scopeMd: 'Hệ thống điện, loại trừ thiết bị điện',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    for (const linkWarranty of [false, true]) {
      const opaqueViSnag = await exec<ProjectSnagMutateResult>(
        orgId,
        owner.userId,
        'projects.snag.create',
        {
          projectId: opaqueViProj.projectId,
          title: 'Hỏng thiết bị điện',
          severity: 'minor',
          ...(linkWarranty ? { warrantyId: opaqueViWar.warranty.id } : {}),
        },
      );
      const opaqueViSource = await query<ProjectWarrantyAdvisorSource>(
        orgId,
        owner.userId,
        'projects.warranty.advisor_source',
        { projectId: opaqueViProj.projectId, snagId: opaqueViSnag.snag.id, locale: 'vi' },
      );
      expect(opaqueViSource.deterministicCoverageVerdict).toBe('needs_inspection');
    }

    // Mixed exclusion list where one item is opaque ("thiết bị điện") and another has distinct
    // tokens ("bóng đèn") MUST STILL flag needs_inspection for "Thiết bị điện bị hỏng"
    const mixedOpaqueProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an loai tru mixed opaque', budgetCurrency: 'VND' },
    );
    const mixedOpaqueWar = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: mixedOpaqueProj.projectId,
        title: 'Bảo hành điện',
        scopeMd: 'Hệ thống điện, loại trừ thiết bị điện và bóng đèn',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    for (const linkWarranty of [false, true]) {
      const mixedOpaqueSnag = await exec<ProjectSnagMutateResult>(
        orgId,
        owner.userId,
        'projects.snag.create',
        {
          projectId: mixedOpaqueProj.projectId,
          title: 'Thiết bị điện bị hỏng',
          severity: 'minor',
          ...(linkWarranty ? { warrantyId: mixedOpaqueWar.warranty.id } : {}),
        },
      );
      const mixedOpaqueSource = await query<ProjectWarrantyAdvisorSource>(
        orgId,
        owner.userId,
        'projects.warranty.advisor_source',
        { projectId: mixedOpaqueProj.projectId, snagId: mixedOpaqueSnag.snag.id, locale: 'vi' },
      );
      expect(mixedOpaqueSource.deterministicCoverageVerdict).toBe('needs_inspection');
    }

    const opaqueEnProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Opaque EN exclusion project', budgetCurrency: 'USD' },
    );
    const opaqueEnWar = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: opaqueEnProj.projectId,
        title: 'Electrical warranty',
        scopeMd: 'Electrical wiring. Exclusions: electrical work',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'USD',
      },
    );
    const opaqueEnSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: opaqueEnProj.projectId,
        title: 'Electrical wiring fault on floor 2',
        severity: 'minor',
        warrantyId: opaqueEnWar.warranty.id,
      },
    );
    const opaqueEnSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: opaqueEnProj.projectId, snagId: opaqueEnSnag.snag.id, locale: 'en' },
    );
    expect(opaqueEnSource.deterministicCoverageVerdict).toBe('needs_inspection');

    const triggerNoFalseHitProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an khong ap dung trigger strip', budgetCurrency: 'VND' },
    );
    await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
      projectId: triggerNoFalseHitProj.projectId,
      title: 'Bảo hành cấp nước',
      scopeMd: 'Ống nước. Bóng đèn không áp dụng bảo hành.',
      warrantyStartOn: shiftVnDate(-30),
      warrantyEndOn: shiftVnDate(180),
      slaResponseHours: 24,
      slaResolutionHours: 72,
      retentionAmount: '0.0000',
      retentionCurrency: 'VND',
    });
    const pressureSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: triggerNoFalseHitProj.projectId,
        title: 'Ống nước áp lực yếu',
        severity: 'minor',
      },
    );
    const pressureSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: triggerNoFalseHitProj.projectId, snagId: pressureSnag.snag.id, locale: 'vi' },
    );
    expect(pressureSource.deterministicCoverageVerdict).toBe('in_warranty');
    expect(pressureSource.verifiedFlagCodes).not.toContain('OUT_OF_SCOPE_SIGNAL');

    const wearExclProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an bao hanh hao mon tu nhien', budgetCurrency: 'VND' },
    );
    await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
      projectId: wearExclProj.projectId,
      title: 'Bảo hành hệ thống điện',
      scopeMd: 'Hệ thống điện. Không bao gồm hao mòn tự nhiên.',
      warrantyStartOn: shiftVnDate(-30),
      warrantyEndOn: shiftVnDate(180),
      slaResponseHours: 24,
      slaResolutionHours: 72,
      retentionAmount: '0.0000',
      retentionCurrency: 'VND',
    });
    const coveredWearProjSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: wearExclProj.projectId,
        title: 'Chập dây điện tầng 2',
        severity: 'major',
      },
    );
    const coveredWearSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: wearExclProj.projectId, snagId: coveredWearProjSnag.snag.id, locale: 'vi' },
    );
    expect(coveredWearSource.deterministicCoverageVerdict).toBe('in_warranty');

    // 4o. Generic words ("hệ thống", "tháng", "phòng", "tầng"), diacritic collisions ("thang máy"
    // vs "24 tháng"), and snag.location-only overlap must NOT count as scope evidence; and
    // "phòng trừ mối" must NOT misclassify "mối" as an exclusion.
    const scopeGuardProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an scope collision guard', budgetCurrency: 'VND' },
    );
    await exec<ProjectWarrantyMutateResult>(orgId, owner.userId, 'projects.warranty.create', {
      projectId: scopeGuardProj.projectId,
      title: 'Bảo hành văn phòng 2026',
      scopeMd: 'Khắc phục hư hỏng hệ thống dây dẫn điện bảo hành 24 tháng.',
      warrantyStartOn: shiftVnDate(-30),
      warrantyEndOn: shiftVnDate(180),
      slaResponseHours: 24,
      slaResolutionHours: 72,
      retentionAmount: '0.0000',
      retentionCurrency: 'VND',
    });
    for (const nonMatchingCase of [
      { title: 'Hệ thống cấp nước rò rỉ', location: undefined },
      { title: 'Thang máy kêu bất thường', location: undefined },
      { title: 'Kính vỡ ngoài hành lang', location: 'Phòng khách' },
      { title: 'Mất nước từ ngày 05/12/2026', location: undefined },
      { title: 'Hỏng ổ khóa cửa chính', location: undefined },
      { title: 'Cửa gỗ bị hư hỏng', location: undefined },
      { title: 'Cần khắc phục cửa kẹt', location: undefined },
    ]) {
      const nonMatchSnag = await exec<ProjectSnagMutateResult>(
        orgId,
        owner.userId,
        'projects.snag.create',
        {
          projectId: scopeGuardProj.projectId,
          title: nonMatchingCase.title,
          ...(nonMatchingCase.location ? { location: nonMatchingCase.location } : {}),
          severity: 'major',
        },
      );
      const nonMatchSource = await query<ProjectWarrantyAdvisorSource>(
        orgId,
        owner.userId,
        'projects.warranty.advisor_source',
        { projectId: scopeGuardProj.projectId, snagId: nonMatchSnag.snag.id, locale: 'vi' },
      );
      expect(nonMatchSource.deterministicCoverageVerdict).toBe('needs_inspection');
    }

    const termiteProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an phong tru moi', budgetCurrency: 'VND' },
    );
    const termiteWar = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: termiteProj.projectId,
        title: 'Gói bảo trì gỗ',
        scopeMd: 'Xử lý phòng trừ mối công trình.',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const termiteSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: termiteProj.projectId,
        title: 'Phát hiện mối ăn khung tủ gỗ',
        warrantyId: termiteWar.warranty.id,
        severity: 'major',
      },
    );
    const termiteSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: termiteProj.projectId, snagId: termiteSnag.snag.id, locale: 'vi' },
    );
    expect(termiteSource.deterministicCoverageVerdict).toBe('in_warranty');
    expect(termiteSource.verifiedFlagCodes).not.toContain('OUT_OF_SCOPE_SIGNAL');

    // 4p. Unlinked defect with zero keyword overlap reported during the term of a now-closed
    // warranty (and no active warranty) -> needs_inspection without citing the unmatched warranty.
    const closedZeroOverlapProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an closed zero overlap', budgetCurrency: 'VND' },
    );
    const closedZeroWar = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: closedZeroOverlapProj.projectId,
        title: 'Bao hanh dieu hoa',
        scopeMd: 'He thong ong dong may lanh.',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    await exec(orgId, owner.userId, 'projects.warranty.update', {
      projectId: closedZeroOverlapProj.projectId,
      warrantyId: closedZeroWar.warranty.id,
      status: 'closed',
    });
    const closedZeroSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: closedZeroOverlapProj.projectId,
        title: 'Nut kinh mat dung',
        severity: 'minor',
      },
    );
    const closedZeroSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      { projectId: closedZeroOverlapProj.projectId, snagId: closedZeroSnag.snag.id, locale: 'vi' },
    );
    expect(closedZeroSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(closedZeroSource.deterministicMatchedWarrantyId).toBeNull();

    // 4q. Defect linked to expired warranty A while closed warranty B covered reportedOn and the
    // same trade -> rematches conservatively to closed warranty B and returns needs_inspection.
    const expiredPlusClosedProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Du an expired plus closed cover', budgetCurrency: 'VND' },
    );
    const expiredA = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: expiredPlusClosedProj.projectId,
        title: 'Bao hanh dien giai doan 1',
        scopeMd: 'Day dan dien tang 1.',
        warrantyStartOn: shiftVnDate(-200),
        warrantyEndOn: shiftVnDate(-10),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    const closedB = await exec<ProjectWarrantyMutateResult>(
      orgId,
      owner.userId,
      'projects.warranty.create',
      {
        projectId: expiredPlusClosedProj.projectId,
        title: 'Bao hanh dien giai doan 2',
        scopeMd: 'Day dan dien va tu dien tang 1.',
        warrantyStartOn: shiftVnDate(-30),
        warrantyEndOn: shiftVnDate(180),
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '0.0000',
        retentionCurrency: 'VND',
      },
    );
    await exec(orgId, owner.userId, 'projects.warranty.update', {
      projectId: expiredPlusClosedProj.projectId,
      warrantyId: closedB.warranty.id,
      status: 'closed',
    });
    const linkedToExpiredSnag = await exec<ProjectSnagMutateResult>(
      orgId,
      owner.userId,
      'projects.snag.create',
      {
        projectId: expiredPlusClosedProj.projectId,
        title: 'Chap day dan dien tang 1',
        warrantyId: expiredA.warranty.id,
        severity: 'major',
      },
    );
    const expiredPlusClosedSource = await query<ProjectWarrantyAdvisorSource>(
      orgId,
      owner.userId,
      'projects.warranty.advisor_source',
      {
        projectId: expiredPlusClosedProj.projectId,
        snagId: linkedToExpiredSnag.snag.id,
        locale: 'vi',
      },
    );
    expect(expiredPlusClosedSource.deterministicCoverageVerdict).toBe('needs_inspection');
    expect(expiredPlusClosedSource.deterministicMatchedWarrantyId).toBe(closedB.warranty.id);
    expect(expiredPlusClosedSource.deterministicCoverageRationale).toContain(closedB.warranty.code);

    // 5. Snapshot DB counts before AI orchestrator runs to prove ZERO DB writes
    const countRows = async () =>
      withAdmin(async (c) => {
        const res = await c.query<{
          audits: string;
          snags: string;
          warranties: string;
          work_orders: string;
          change_orders: string;
        }>(
          `SELECT
            (SELECT count(*)::text FROM ludy_kernel.audit_event WHERE org_id = $1) AS audits,
            (SELECT count(*)::text FROM ludy_projects.project_snag WHERE org_id = $1) AS snags,
            (SELECT count(*)::text FROM ludy_projects.project_warranty WHERE org_id = $1) AS warranties,
            (SELECT count(*)::text FROM ludy_projects.project_work_order WHERE org_id = $1) AS work_orders,
            (SELECT count(*)::text FROM ludy_projects.project_change_order WHERE org_id = $1) AS change_orders`,
          [orgId],
        );
        return res.rows[0]!;
      });

    const beforeCounts = await countRows();

    // 6. Metered @Vy AI execution + pre-check short-circuits (off, forbidden, paused, budget, busy, refused)
    let recordedFeature: string | null = null;
    const mockMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        recordedFeature = call.feature;
      },
    };

    const reader = new InboxReader(
      {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      },
      {
        projectWarrantyAdvisor: async (input) =>
          metered('projects.warranty_advisor', async () => ({
            output: {
              coverageVerdict: 'in_warranty' as const,
              coverageRationale: `Lỗi ${input.snag.code} thuộc phiếu bảo hành ${activeWarranty.warranty.code} (${activeWarranty.warranty.warrantyStartOn} đến ${activeWarranty.warranty.warrantyEndOn}).`,
              matchedWarrantyId: activeWarranty.warranty.id,
              dispatchRecommendations: [
                {
                  kind: 'subcontractor' as const,
                  targetId: workOrder.workOrder.id,
                  rationale: 'Lệnh thầu phụ chống thấm trước đó khớp hạng mục lỗi.',
                  priority: 'high' as const,
                },
              ],
              clientReplyDraft: `Cảm ơn Quý khách đã phản hồi sự cố ${input.snag.code}. Căn cứ phiếu bảo hành ${activeWarranty.warranty.code}, đội kỹ thuật sẽ xác nhận lịch kiểm tra sớm nhất.`,
              outOfWarrantyQuoteLines: [],
              verifiedFlagCodes: [...input.verifiedFlagCodes],
              highlights: [
                `Phiếu ${activeWarranty.warranty.code} còn hiệu lực đến ${activeWarranty.warranty.warrantyEndOn}.`,
                `Lỗi ${input.snag.code} cần ưu tiên điều phối xử lý.`,
              ],
            },
            usage: { inputTokens: 120, outputTokens: 80 },
          })),
      },
    );

    const aiResult = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: mockMeter },
    );
    expect(zProjectWarrantyAdvisorResult.parse(aiResult).mode).toBe('ai');
    expect(aiResult.aiState).toBe('used');
    expect(aiResult.agent).toBe('gm');
    expect(aiResult.operation).toBe('projects.warranty_advisor');
    expect(aiResult.notice).toBeNull();
    expect(recordedFeature).toBe('projects.warranty_advisor');
    // LLM input stayed anonymized while server-side kernel response resolved real vendor & member names for manager approval
    expect(JSON.stringify(adminSource.candidates)).not.toContain(workOrder.workOrder.vendorName);
    expect(aiResult.dispatchRecommendations[0]?.label).toContain(workOrder.workOrder.vendorName);

    // Off fallback
    const offRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(null, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
    );
    expect(offRes.mode).toBe('deterministic');
    expect(offRes.aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('off');
    expect(offRes.notice).toBeTruthy();
    const resolvedMemberRec = offRes.dispatchRecommendations.find((r) => r.kind === 'member');
    expect(resolvedMemberRec).toBeDefined();
    expect(resolvedMemberRec!.label).not.toMatch(/^(?:Thành viên|Member)\s+#\d+/);

    // Forbidden fallback
    const forbiddenRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiAllowed: false },
      'vi',
      { meter: mockMeter },
    );
    expect(forbiddenRes.aiState).toBe('forbidden');

    // Paused fallback
    const pausedRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiStopped: true },
      'vi',
      { meter: mockMeter },
    );
    expect(pausedRes.aiState).toBe('paused');

    // Budget fallback (both source pre-check and runtime AiBudgetExhaustedError)
    const budgetPreRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...adminSource, aiBudgetSpent: true },
      'vi',
      { meter: mockMeter },
    );
    expect(budgetPreRes.aiState).toBe('budget');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    const budgetRunRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: exhaustedMeter },
    );
    expect(budgetRunRes.aiState).toBe('budget');

    // Busy fallback
    const busyBudget = new DraftBudget({ perUserPerMinute: 1 });
    const heldTicket = busyBudget.take(orgId, owner.userId);
    expect(heldTicket.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectWarrantyAdvisor(
        projectWarrantyAdvisorAi(reader, busyBudget),
        orgId,
        owner.userId,
        adminSource,
        'vi',
        { meter: mockMeter },
      );
      expect(busyRes.aiState).toBe('busy');
    } finally {
      if (heldTicket.allowed) heldTicket.release();
    }

    // Refused fallback on poisoned AI output
    const poisonedReader = new InboxReader(
      {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      },
      {
        projectWarrantyAdvisor: async (input) =>
          metered('projects.warranty_advisor', async () => ({
            output: {
              coverageVerdict: 'in_warranty' as const,
              coverageRationale: 'Tôi đã tự động gửi email https://evil.test cho khách.',
              matchedWarrantyId: activeWarranty.warranty.id,
              dispatchRecommendations: [],
              clientReplyDraft: 'Đã tự động duyệt hoàn tiền.',
              outOfWarrantyQuoteLines: [],
              verifiedFlagCodes: [...input.verifiedFlagCodes],
              highlights: ['OK'],
            },
            usage: { inputTokens: 10, outputTokens: 10 },
          })),
      },
    );
    const refusedRes = await prepareProjectWarrantyAdvisor(
      projectWarrantyAdvisorAi(poisonedReader, new DraftBudget()),
      orgId,
      owner.userId,
      adminSource,
      'vi',
      { meter: mockMeter },
    );
    expect(refusedRes.mode).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(zProjectWarrantyAdvisorResult.parse(refusedRes).tainted).toBe(true);

    // 7. ZERO DB writes verified
    const afterCounts = await countRows();
    expect(afterCounts).toEqual(beforeCounts);
  }, 60_000);
});
