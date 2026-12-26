// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration & security tests for Wave 40B Slice 3 (#12480):
// Metered @Vy (gm) Subcontract Payment Certificate Audit Advisor.
// Covers:
//   - PII stripping on prompt-forwarded subcontract/cert/site-log fields.
//   - All 5 deterministic audit categories with decimal.js money precision:
//     (1) Missing, draft, and 0-photo Daily Site Log evidence on pending certificates;
//     (2) Over-contract claim & near-contract ceiling (>= 90%);
//     (3) Manual retention anomaly (0 or < 95% of expected retention when retentionPercent > 0);
//     (4) BOQ budget-line risks (BOQ_LINE_ARCHIVED, BOQ_UNALLOCATED, BOQ_HEADROOM_EXCEEDED);
//     (5) Stale submitted certificate (> 7 days) & incomplete cert period/work summary.
//   - Metered @Vy execution under 'projects.subcontract_advisor' via withAiScope, plus fail-closed
//     deterministic fallbacks (off, forbidden, paused, budget, busy) & strict Zod contract validation.
//   - Strict human-approval & money boundary: tainted=true & humanApprovalRequired=true;
//     projects.subcontract.apply_proposal creates a tainted=true project task and NEVER approves
//     or rejects certificates, mutates money columns, or creates project_expense rows.
//   - RBAC & tenancy: non-manager org members (member, viewer) get 403 FORBIDDEN on both
//     advisor_source and apply_proposal; cross-tenant project/subcontract/cert IDs return 404.
//   - Archived project: advisor_source works read-only; apply_proposal fails cleanly.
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
  zProjectSubcontractAdvisorResult,
  zProjectSubcontractApplyProposalResult,
  type ProjectSiteLogMutateResult,
  type ProjectSubcontractApplyProposalResult,
  type ProjectSubcontractCertMutateResult,
  type ProjectSubcontractMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripSubcontractAdvisorPii,
  type ProjectSubcontractAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectSubcontractAdvisor,
  projectSubcontractAdvisorAi,
} from '../src/project-subcontracts-advisor-ai.ts';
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

suite('Projects Wave 40B Slice 3: Metered @Vy Subcontract Payment Certificate Audit Advisor (#12480)', () => {
  const dbName = `ludy_test_w40b_s3_sc_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w40b-s3.test`;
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

  it('audits all deterministic risk rules, runs metered @Vy + fallbacks, enforces money boundary on applyProposal, and enforces RBAC & tenancy', async () => {
    // 0. PII scrubber check
    const scrubbed = stripSubcontractAdvisorPii(
      'Lien he Anh Nguyen Van Minh 0912345678 minh@vendor.test MST 0312345678 STK 19033445566 https://vendor.test 11111111-1111-4111-8111-111111111111',
      300,
    );
    expect(scrubbed).not.toMatch(
      /0912345678|minh@vendor\.test|0312345678|19033445566|https:\/\/|11111111-1111-4111-8111-111111111111|Nguyen Van Minh/,
    );

    const owner = await person('owner', 'Tran Owner');
    const member = await person('member', 'Pham Member');
    const viewer = await person('viewer', 'Le Viewer');
    const otherOwner = await person('other-owner', 'Vo Other');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Subcontract Advisor Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { orgId: otherOrgId } = await createOrg(
      rt,
      asUser(otherOwner.userId),
      'Other Tenant Org',
    );

    const proj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Cao oc W40B S3 - owner@example.com 0987654321',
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

    // Create 2 BOQ lines (one active with small headroom, one later archived)
    const boqTight = await exec<{ line: { id: string } }>(
      orgId,
      owner.userId,
      'projects.budget_line.create',
      {
        projectId: proj.projectId,
        code: 'MEP-01',
        name: 'He thong MEP tang 1',
        category: 'subcontractor',
        plannedAmount: '40000000',
      },
    );
    const boqToArchive = await exec<{ line: { id: string } }>(
      orgId,
      owner.userId,
      'projects.budget_line.create',
      {
        projectId: proj.projectId,
        code: 'ARC-02',
        name: 'Hang muc da huy',
        category: 'subcontractor',
        plannedAmount: '30000000',
      },
    );

    // Create 3 Daily Site Logs on distinct dates (unique per project+date): draft, published 0-photo, published with photo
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
        title: 'Nhat ky nhap cho dot 1',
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
        title: 'Nhat ky da phat hanh nhung thieu anh',
        summary: 'Khong dinh kem anh hien truong',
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
        title: 'Nhat ky du anh',
        summary: 'Da co anh nghiem thu',
        status: 'published',
      },
    );
    const photoId = randomUUID();
    await exec(orgId, owner.userId, 'projects.site_log.photo_attach', {
      photoId,
      projectId: proj.projectId,
      siteLogId: publishedWithPhotoLog.siteLog.id,
      filename: 'evidence.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: sha256Hex('w40b-s3-photo'),
      storageKey: `projects/${orgId}/${photoId}`,
      photoKind: 'after',
      caption: 'Anh nghiem thu',
      portalVisible: false,
    });

    // Package 1: linked to active BOQ MEP-01 (planned 40M), contract 50M, retention 5%
    const pkg1 = await exec<ProjectSubcontractMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create',
      {
        projectId: proj.projectId,
        code: 'SC-001',
        vendorName: 'Nha thau Hoang Long - 0912345678',
        title: 'Thi cong MEP tang 1',
        budgetLineId: boqTight.line.id,
        contractAmount: '50000000.00',
        retentionPercent: '5.00',
        status: 'active',
      },
    );

    // Cert 1A (approved 30M with expense handoff -> BOQ remaining becomes 40M - 28.5M = 11.5M)
    const cert1Approved = await exec<ProjectSubcontractCertMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create_cert',
      {
        projectId: proj.projectId,
        subcontractId: pkg1.subcontract.id,
        siteLogId: publishedWithPhotoLog.siteLog.id,
        periodFrom: today,
        periodTo: today,
        claimedAmount: '30000000.00',
        certifiedAmount: '30000000.00',
        status: 'submitted',
        workSummary: 'Dot 1 da nghiem thu',
      },
    );
    await exec(orgId, owner.userId, 'projects.subcontract.decide_cert', {
      projectId: proj.projectId,
      subcontractId: pkg1.subcontract.id,
      certId: cert1Approved.cert.id,
      decision: 'approve',
      recordExpense: true,
      expectedUpdatedAt: cert1Approved.cert.updatedAt,
    });

    // Cert 1B (submitted 25M -> over-contract 55M > 50M, missing site log, manual 0 retention,
    // exceeds BOQ headroom 25M > 11.5M, missing period dates -> incomplete period, and aged 10 days -> stale)
    const cert1Pending = await exec<ProjectSubcontractCertMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create_cert',
      {
        projectId: proj.projectId,
        subcontractId: pkg1.subcontract.id,
        claimedAmount: '25000000.00',
        certifiedAmount: '25000000.00',
        retentionHeld: '0.00',
        status: 'submitted',
        workSummary: '',
      },
    );
    // Age cert1Pending by 10 days via admin SQL so STALE_SUBMITTED_CERT triggers deterministically
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_subcontract_cert
           SET updated_at = now() - interval '10 days', created_at = now() - interval '10 days'
         WHERE org_id = $1 AND id = $2`,
        [orgId, cert1Pending.cert.id],
      );
    });

    // Package 2: linked to boqToArchive, then archive that BOQ line -> BOQ_LINE_ARCHIVED; cert linked to draftLog
    const pkg2 = await exec<ProjectSubcontractMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create',
      {
        projectId: proj.projectId,
        code: 'SC-002',
        vendorName: 'Nha thau Son Nuoc',
        title: 'Hoan thien son nuoc',
        budgetLineId: boqToArchive.line.id,
        contractAmount: '20000000.00',
        retentionPercent: '5.00',
        status: 'active',
      },
    );
    await exec(orgId, owner.userId, 'projects.budget_line.update', {
      projectId: proj.projectId,
      budgetLineId: boqToArchive.line.id,
      status: 'archived',
    });
    await exec<ProjectSubcontractCertMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create_cert',
      {
        projectId: proj.projectId,
        subcontractId: pkg2.subcontract.id,
        siteLogId: draftLog.siteLog.id,
        periodFrom: today,
        periodTo: today,
        claimedAmount: '18500000.00',
        certifiedAmount: '18500000.00',
        status: 'submitted',
        workSummary: 'Dot 1 son nuoc dat 92.5% hop dong',
      },
    );

    // Package 3: no BOQ line while active BOQ lines exist -> BOQ_UNALLOCATED; cert linked to publishedNoPhotoLog -> SITE_LOG_NO_PHOTOS
    const pkg3 = await exec<ProjectSubcontractMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create',
      {
        projectId: proj.projectId,
        code: 'SC-003',
        vendorName: 'Nha thau Tran Thach Cao',
        title: 'Lap tran thach cao',
        contractAmount: '10000000.00',
        retentionPercent: '0.00',
        status: 'active',
      },
    );
    await exec<ProjectSubcontractCertMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create_cert',
      {
        projectId: proj.projectId,
        subcontractId: pkg3.subcontract.id,
        siteLogId: publishedNoPhotoLog.siteLog.id,
        periodFrom: today,
        periodTo: today,
        claimedAmount: '4000000.00',
        certifiedAmount: '4000000.00',
        status: 'submitted',
        workSummary: 'Lap khung xuong tang 1',
      },
    );

    // 1. Query deterministic advisor source as manager (owner)
    const source = await query<ProjectSubcontractAdvisorSource>(
      orgId,
      owner.userId,
      'projects.subcontract.advisor_source',
      { projectId: proj.projectId, locale: 'vi' },
    );

    expect(source.projectName).not.toMatch(/owner@example\.com|0987654321/);
    expect(source.deterministicClarificationChecklist).not.toMatch(/owner@example\.com|0987654321/);
    const pkg1Source = source.packages.find((p) => p.code === 'SC-001');
    expect(pkg1Source).toBeDefined();
    expect(pkg1Source?.vendorName).not.toContain('0912345678');
    expect(source.verifiedFlagCodes).toEqual(
      expect.arrayContaining([
        'OVER_CONTRACT_CLAIM',
        'NEAR_CONTRACT_CEILING',
        'MISSING_SITE_LOG',
        'DRAFT_SITE_LOG',
        'SITE_LOG_NO_PHOTOS',
        'RETENTION_BELOW_CONTRACT',
        'BOQ_LINE_ARCHIVED',
        'BOQ_UNALLOCATED',
        'BOQ_HEADROOM_EXCEEDED',
        'STALE_SUBMITTED_CERT',
        'INCOMPLETE_CERT_PERIOD',
      ]),
    );
    expect(source.stats.scannedPackageCount).toBe(3);
    expect(source.stats.pendingCertCount).toBe(3);
    expect(source.deterministicFindings.length).toBeGreaterThanOrEqual(8);
    expect(source.deterministicProposals.length).toBeGreaterThanOrEqual(1);
    for (const p of source.deterministicProposals) {
      expect(p.tainted).toBe(true);
      expect(p.humanApprovalRequired).toBe(true);
    }

    // 2. Scoped query for single subcontract & certificate
    const scopedSource = await query<ProjectSubcontractAdvisorSource>(
      orgId,
      owner.userId,
      'projects.subcontract.advisor_source',
      {
        projectId: proj.projectId,
        subcontractId: pkg1.subcontract.id,
        certificateId: cert1Pending.cert.id,
        locale: 'en',
      },
    );
    expect(scopedSource.subcontractId).toBe(pkg1.subcontract.id);
    expect(scopedSource.certificateId).toBe(cert1Pending.cert.id);
    expect(scopedSource.packages).toHaveLength(1);
    expect(scopedSource.certs).toHaveLength(1);
    expect(scopedSource.verifiedFlagCodes).toContain('OVER_CONTRACT_CLAIM');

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
      projectSubcontractAdvisor: async (input) =>
        metered('projects.subcontract_advisor', async () => ({
          output: {
            summary:
              `Rà soát ${input.stats.scannedPackageCount} gói thầu phụ (${input.stats.pendingCertCount} đợt chờ duyệt) phát hiện ${input.stats.criticalCount} điểm nghiêm trọng và ${input.stats.warnCount} cảnh báo cần xác minh trước khi duyệt.`,
            highlights: [
              `Ghi nhận ${input.stats.overContractCertCount} đợt vượt trần hợp đồng và ${input.stats.missingEvidenceCertCount} đợt thiếu bằng chứng hiện trường.`,
              `Có ${input.stats.boqRiskCount} rủi ro dự toán BOQ cần xử lý trước khi ghi nhận chi phí.`,
            ],
            clarificationChecklistDraft:
              `Danh mục làm rõ hồ sơ nghiệm thu ngày ${input.asOfDate}: đề nghị bổ sung nhật ký công trường cho ${input.stats.missingEvidenceCertCount} đợt và đối chiếu ${input.stats.criticalCount} điểm nghiêm trọng trước khi duyệt.`,
            proposals: input.deterministicProposals.map((p) => ({
              kind: p.kind,
              priority: p.priority,
              subcontractId: p.subcontractId,
              certificateId: p.certificateId,
              title:
                p.certNo !== null
                  ? `Xác minh hồ sơ nghiệm thu ${p.subcontractCode} #${p.certNo}`
                  : `Kiểm tra phân bổ BOQ cho gói ${p.subcontractCode}`,
              description:
                p.certNo !== null
                  ? `Kiểm tra nhật ký công trường, mức giữ lại và đối soát BOQ cho ${p.subcontractCode} #${p.certNo} trước khi quản lý quyết định.`
                  : `Rà soát hạng mục BOQ của gói ${p.subcontractCode} trước khi duyệt nghiệm thu.`,
              rationale: `Cần xác minh ${p.subcontractCode} trước khi người quản lý phê duyệt.`,
              flagCodes: p.flagCodes,
            })),
            verifiedFlagCodes: input.verifiedFlagCodes,
          },
          usage: { inputTokens: 180, outputTokens: 120 },
        })),
    });

    const aiOk = await prepareProjectSubcontractAdvisor(
      projectSubcontractAdvisorAi(fakeReader, new DraftBudget()),
      orgId,
      owner.userId,
      source,
      'vi',
      { meter: mockMeter },
    );
    expect(zProjectSubcontractAdvisorResult.parse(aiOk).mode).toBe('ai');
    expect(aiOk.aiState).toBe('used');
    expect(aiOk.tainted).toBe(true);
    expect(aiOk.humanApprovalRequired).toBe(true);
    expect(meteredOps).toEqual(['projects.subcontract_advisor']);

    // Off fallback
    const offRes = await prepareProjectSubcontractAdvisor(
      projectSubcontractAdvisorAi(null, new DraftBudget()),
      orgId,
      owner.userId,
      source,
      'en',
      { meter: mockMeter },
    );
    expect(zProjectSubcontractAdvisorResult.parse(offRes).mode).toBe('deterministic');
    expect(offRes.aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('off');
    expect(offRes.notice).toBeTruthy();

    // Forbidden & paused fallbacks
    const forbiddenRes = await prepareProjectSubcontractAdvisor(
      projectSubcontractAdvisorAi(fakeReader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...source, aiAllowed: false },
      'vi',
      { meter: mockMeter },
    );
    expect(forbiddenRes.aiState).toBe('forbidden');

    const pausedRes = await prepareProjectSubcontractAdvisor(
      projectSubcontractAdvisorAi(fakeReader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...source, aiStopped: true },
      'vi',
      { meter: mockMeter },
    );
    expect(pausedRes.aiState).toBe('paused');

    // Budget exhausted fallback
    const budgetReader = new InboxReader(testAiConfig, {
      projectSubcontractAdvisor: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    });
    const budgetRes = await prepareProjectSubcontractAdvisor(
      projectSubcontractAdvisorAi(budgetReader, new DraftBudget()),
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
      const busyRes = await prepareProjectSubcontractAdvisor(
        projectSubcontractAdvisorAi(fakeReader, busyBudget),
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

    // 4. Apply proposal via Runtime.execute(): creates tainted=true task & NEVER mutates certs or expenses
    const expensesBefore = await withAdmin(async (c) => {
      const r = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1 AND project_id = $2`,
        [orgId, proj.projectId],
      );
      return Number(r.rows[0].cnt);
    });
    const proposal = aiOk.proposals[0]!;
    const proposalIdemKey = `w40b-s3-apply-${randomUUID()}`;
    const applied = await exec<ProjectSubcontractApplyProposalResult>(
      orgId,
      owner.userId,
      'projects.subcontract.apply_proposal',
      {
        projectId: proj.projectId,
        subcontractId: proposal.subcontractId,
        certificateId: proposal.certificateId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
      },
      proposalIdemKey,
    );
    expect(zProjectSubcontractApplyProposalResult.parse(applied).tainted).toBe(true);
    expect(applied.subcontractId).toBe(proposal.subcontractId);

    // Same idempotencyKey replay returns identical taskId without duplicating tasks
    const appliedReplay = await exec<ProjectSubcontractApplyProposalResult>(
      orgId,
      owner.userId,
      'projects.subcontract.apply_proposal',
      {
        projectId: proj.projectId,
        subcontractId: proposal.subcontractId,
        certificateId: proposal.certificateId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
      },
      proposalIdemKey,
    );
    expect(appliedReplay.taskId).toBe(applied.taskId);

    // Cross-package subcontractId + certificateId mismatch must return 404
    await expect(
      query(orgId, owner.userId, 'projects.subcontract.advisor_source', {
        projectId: proj.projectId,
        subcontractId: pkg2.subcontract.id,
        certificateId: cert1Pending.cert.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      exec(orgId, owner.userId, 'projects.subcontract.apply_proposal', {
        projectId: proj.projectId,
        subcontractId: pkg2.subcontract.id,
        certificateId: cert1Pending.cert.id,
        kind: 'create_verification_task',
        title: 'Mismatched cert and package',
        priority: 'high',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Verify task is tainted=true, replay did not duplicate task, certificate stays submitted with unchanged money, expense count unchanged
    await withAdmin(async (c) => {
      const taskRows = await c.query(
        `SELECT id, tainted, title FROM ludy_kernel.task WHERE org_id = $1 AND title = $2`,
        [orgId, proposal.title],
      );
      expect(taskRows.rows).toHaveLength(1);
      expect(taskRows.rows[0]?.id).toBe(applied.taskId);
      expect(taskRows.rows[0]?.tainted).toBe(true);

      const certRow = await c.query(
        `SELECT status, certified_amount, retention_held, net_payable, expense_id
         FROM ludy_projects.project_subcontract_cert
         WHERE org_id = $1 AND id = $2`,
        [orgId, cert1Pending.cert.id],
      );
      expect(certRow.rows[0]?.status).toBe('submitted');
      expect(Number(certRow.rows[0]?.certified_amount)).toBe(25_000_000);
      expect(Number(certRow.rows[0]?.retention_held)).toBe(0);
      expect(certRow.rows[0]?.expense_id).toBeNull();

      const expAfter = await c.query(
        `SELECT count(*)::int AS cnt FROM ludy_projects.project_expense WHERE org_id = $1 AND project_id = $2`,
        [orgId, proj.projectId],
      );
      expect(Number(expAfter.rows[0].cnt)).toBe(expensesBefore);
    });

    // 5. Strict RBAC: non-manager member & viewer get FORBIDDEN on both advisor_source and apply_proposal
    for (const nonMgr of [member, viewer]) {
      await expect(
        query(orgId, nonMgr.userId, 'projects.subcontract.advisor_source', {
          projectId: proj.projectId,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        exec(orgId, nonMgr.userId, 'projects.subcontract.apply_proposal', {
          projectId: proj.projectId,
          subcontractId: pkg1.subcontract.id,
          certificateId: cert1Pending.cert.id,
          kind: 'create_verification_task',
          title: 'Unauthorized apply',
          priority: 'high',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // 6. Cross-tenant isolation: otherOrgId cannot read or apply against orgId's project/subcontract/cert (404)
    await expect(
      query(otherOrgId, otherOwner.userId, 'projects.subcontract.advisor_source', {
        projectId: proj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      query(otherOrgId, otherOwner.userId, 'projects.subcontract.advisor_source', {
        projectId: otherProj.projectId,
        subcontractId: pkg1.subcontract.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      exec(otherOrgId, otherOwner.userId, 'projects.subcontract.apply_proposal', {
        projectId: otherProj.projectId,
        subcontractId: pkg1.subcontract.id,
        kind: 'create_verification_task',
        title: 'Cross-tenant hijack',
        priority: 'high',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 7. Archived project: read-only advisor_source succeeds, apply_proposal fails
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: proj.projectId });
    const archivedSource = await query<ProjectSubcontractAdvisorSource>(
      orgId,
      owner.userId,
      'projects.subcontract.advisor_source',
      { projectId: proj.projectId },
    );
    expect(archivedSource.stats.scannedPackageCount).toBe(3);

    await expect(
      exec(orgId, owner.userId, 'projects.subcontract.apply_proposal', {
        projectId: proj.projectId,
        subcontractId: pkg1.subcontract.id,
        kind: 'create_verification_task',
        title: 'Apply on archived project',
        priority: 'high',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  }, 120_000);
});
