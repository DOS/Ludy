// SPDX-License-Identifier: AGPL-3.0-only
// Stage 14B HR recruiting DB tests (#6972, S14-2):
// 1. Additive migration `source_channel`, CHECK constraint, and partial index on `ludy_hr.candidate`.
// 2. Filtering by `sourceChannel`, `inferSuggestedSourceChannel` granular channel inference, and R3 PDPL erasure clearing `source_channel = null`.
// 3. `hr.recruiting.analytics` `channelMetrics` ROI breakdown with `decimal.js`, legacy `source` coalesce, and erased-candidate exclusion.
// 4. Deterministic JD-CV criteria matcher (`evaluateCandidateJdScreen`) + `hr.recruiting.screen_read` / `screen_audit`, `422` on erased candidate, and tenant/RBAC isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCandidateHireResult,
  HrCandidateView,
  HrCandidateWritten,
  HrOpeningWritten,
  HrRecruitingAnalyticsResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  evaluateCandidateJdScreen,
  hrCommands,
  hrManifest,
  hrQueries,
  inferSuggestedSourceChannel,
  type HrRecruitingScreenSnapshot,
} from '../src/index.ts';
import { scrubCandidateNotesPii } from '../src/recruiting-screen.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('HR Stage 14B candidate screen & channel ROI (#6972)', () => {
  const dbName = `ludy_test_hr_stage14b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function org(namePrefix = 'Tuyen dung 14B') {
    const tag = randomUUID().slice(0, 8);
    const person = (role: string) =>
      upsertIdentity(createDb(appPool), {
        issuer: 'hr',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr.test`,
        name: null,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const created = await createOrg(rt, asUser(owner), `${namePrefix} ${tag}`);
    const orgId = created.orgId;
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );
    const defaultEntityRow = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`,
      [orgId],
    );
    const defaultEntityId = defaultEntityRow.rows[0]?.id as string;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: Parameters<Runtime['execute']>[2]['actor'] = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: Parameters<Runtime['query']>[2]['actor'] = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return { orgId, defaultEntityId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: [kernelManifest.tables, hrManifest.tables],
      subjectVault: new SubjectVault(
        new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
      ),
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('infers granular channels deterministically and evaluates JD-CV criteria without PII', () => {
    expect(inferSuggestedSourceChannel('Hồ sơ tải từ https://www.topcv.vn/viec-lam/123')).toBe('topcv');
    expect(inferSuggestedSourceChannel('Profile: https://www.linkedin.com/in/example')).toBe('linkedin');
    expect(inferSuggestedSourceChannel('Ứng tuyển qua VietnamWorks')).toBe('vietnamworks');
    expect(inferSuggestedSourceChannel('CV from ITviec developer board')).toBe('itviec');
    expect(inferSuggestedSourceChannel('Nộp qua https://careerviet.vn/vi/tim-viec')).toBe('careerviet');
    expect(inferSuggestedSourceChannel('Nộp hồ sơ trực tiếp không ghi nguồn')).toBeNull();

    const match = evaluateCandidateJdScreen({
      lang: 'vi',
      openingTitle: 'Kế toán tổng hợp',
      openingRequiredSkills: ['MISA AMIS', 'Excel', 'Thuế GTGT', 'HR'],
      openingDescription:
        'Yêu cầu: 2 năm kinh nghiệm kế toán SME.\n- Quyết toán thuế\nQuyền lợi:\n- Thưởng lễ Tết\n- BHXH đầy đủ',
      budgetMinWage: '12000000',
      budgetMaxWage: '18000000',
      candidateYearsExperience: 3,
      candidateMatchedSkills: ['MISA', 'Excel', 'Chrome', 'Email'],
      candidateExpectedWage: '15000000',
    });

    expect(match.matchedCriteria).toEqual(['Excel']);
    expect(match.missingCriteria).toEqual(['Thuế GTGT', 'HR', 'Quyết toán thuế']);
    expect(match.criteria.find((c) => c.criterion === 'MISA AMIS')?.status).toBe('partial');
    expect(match.criteria.find((c) => c.criterion === 'HR')?.status).toBe('missing');
    expect(match.criteria.find((c) => c.criterion === 'Quyết toán thuế')?.status).toBe('missing');
    expect(match.criteria.some((c) => c.criterion.includes('Thưởng lễ Tết'))).toBe(false);
    expect(match.experienceStatus).toBe('meets');
    expect(match.wageComparison).toBe('within_budget');
    expect(match.scorePct).toBe('41.7');

    const matchWithoutMinYears = evaluateCandidateJdScreen({
      lang: 'vi',
      openingTitle: 'Kế toán tổng hợp',
      openingRequiredSkills: ['MISA AMIS', 'Excel', 'AI', 'Kế toán'],
      openingDescription: 'Yêu cầu: Đọc hiểu báo cáo tài chính.',
      budgetMinWage: null,
      budgetMaxWage: null,
      candidateYearsExperience: 3,
      candidateMatchedSkills: ['MISA', 'Excel', 'Email', 'toán học'],
      candidateExpectedWage: null,
    });
    expect(matchWithoutMinYears.experienceStatus).toBe('not_specified');
    expect(matchWithoutMinYears.minYearsRequired).toBeNull();
    expect(matchWithoutMinYears.criteria.find((c) => c.criterion === 'AI')?.status).toBe('missing');
    expect(matchWithoutMinYears.criteria.find((c) => c.criterion === 'Kế toán')?.status).toBe('missing');

    const phraseMatch = evaluateCandidateJdScreen({
      lang: 'vi',
      openingTitle: 'Kế toán tổng hợp',
      openingRequiredSkills: ['Kế toán'],
      openingDescription: null,
      budgetMinWage: null,
      budgetMaxWage: null,
      candidateYearsExperience: null,
      candidateMatchedSkills: ['Kế toán tổng hợp'],
      candidateExpectedWage: null,
    });
    expect(phraseMatch.criteria.find((c) => c.criterion === 'Kế toán')?.status).toBe('partial');

    const safeSkills =
      'tiếng anh giao tiếp tốt, ứng viên giỏi excel và kế toán tổng hợp, kinh doanh phần mềm b2b, không gian làm việc nhóm';
    expect(scrubCandidateNotesPii(safeSkills)).toBe(safeSkills);

    const scrubbedMix = scrubCandidateNotesPii(
      'Đặng Thị Bích, Đỗ Minh Quân, NGUYỄN THỊ LAN ANH, ĐẶNG THỊ BÍCH, CCCD số 079 201 012 345, (028) 3822 1234, ngày sinh 12.05.1996, Passport: B1234567, Hộ chiếu: K0123456, Người giới thiệu: Lê Văn Hải, giỏi Excel.',
    );
    expect(scrubbedMix).not.toContain('Đặng Thị Bích');
    expect(scrubbedMix).not.toContain('Đỗ Minh Quân');
    expect(scrubbedMix).not.toContain('NGUYỄN THỊ LAN ANH');
    expect(scrubbedMix).not.toContain('ĐẶNG THỊ BÍCH');
    expect(scrubbedMix).not.toContain('079 201 012 345');
    expect(scrubbedMix).not.toContain('345');
    expect(scrubbedMix).not.toContain('3822 1234');
    expect(scrubbedMix).not.toContain('12.05.1996');
    expect(scrubbedMix).not.toContain('B1234567');
    expect(scrubbedMix).not.toContain('K0123456');
    expect(scrubbedMix).not.toContain('Lê Văn Hải');
    expect(scrubbedMix).toContain('giỏi Excel');

    expect(scrubCandidateNotesPii('ten.nguoi [at] congty [dot] vn')).toBe('[redacted]');
    expect(scrubCandidateNotesPii('congty [dot] vn')).toBe('[redacted]');

    const redosStart = performance.now();
    for (const sample of [
      `${'a.'.repeat(999)}zz`,
      `${'a-dot-'.repeat(333)}zz`,
      `${'a [dot] '.repeat(250)}zz`,
      `${'a (dot) '.repeat(250)}zz`,
      `${'Nguyễn Văn '.repeat(180)}zz`,
    ]) {
      expect(scrubCandidateNotesPii(sample).length).toBeLessThanOrEqual(500);
    }
    expect(performance.now() - redosStart).toBeLessThan(100);
  });

  it('persists source_channel, computes channelMetrics ROI, clears source_channel on R3 erase, and enforces RBAC + 422 on erased screen', async () => {
    const o = await org();
    const otherOrg = await org('Cty Khac');

    const colCheck = await adminPool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_hr' AND table_name = 'candidate' AND column_name = 'source_channel'`,
    );
    expect(colCheck.rows).toHaveLength(1);

    const opening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      title: 'Chuyên viên kế toán',
      contractType: 'indefinite',
      region: 'I',
      budgetMinWage: '12000000',
      budgetMaxWage: '20000000',
      requiredSkills: ['MISA AMIS', 'Excel'],
      publicDescription: 'Yêu cầu 2 năm kinh nghiệm kế toán.',
    });

    const topcvCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      sourceChannel: 'topcv',
      displayName: 'Nguyễn Minh TopCV',
      email: 'topcv@hr.test',
      phone: '0901234567',
      yearsExperience: 3,
      matchedSkills: ['MISA AMIS', 'Excel'],
      expectedWage: '16000000',
      notes: 'Ứng viên Nguyễn Thị Lan Anh, SĐT 0912345678, CCCD 079201012345, ngày sinh 12/05/1996, giỏi Excel.',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: topcvCand.candidateId,
      toStage: 'screening',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.schedule_interview', {
      candidateId: topcvCand.candidateId,
      startsAt: '2027-06-01T02:00:00.000Z',
      endsAt: '2027-06-01T03:00:00.000Z',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: topcvCand.candidateId,
      toStage: 'offer',
      agreedWage: '17000000',
      plannedStartOn: '2027-06-15',
    });
    const hiredTopcv = await o.exec<HrCandidateHireResult>(o.admin, 'hr.recruiting.candidate.hire', {
      candidateId: topcvCand.candidateId,
      effectiveFrom: '2027-06-15',
      baseWage: '17000000',
    });

    const linkedinCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      sourceChannel: 'linkedin',
      displayName: 'Trần Thị LinkedIn',
      email: 'linkedin@hr.test',
      yearsExperience: 1,
      matchedSkills: ['Excel'],
      expectedWage: '22000000',
    });

    const erasedCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      sourceChannel: 'itviec',
      displayName: 'Lê Văn Erased',
      email: 'erased@hr.test',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.move_stage', {
      candidateId: erasedCand.candidateId,
      toStage: 'rejected',
    });
    await o.exec(
      o.owner,
      'hr.recruiting.candidate.erase',
      { candidateId: erasedCand.candidateId },
      asMfa(o.owner),
    );

    const erasedRow = await adminPool.query<{ source_channel: string | null }>(
      `SELECT source_channel FROM ludy_hr.candidate WHERE org_id = $1 AND id = $2`,
      [o.orgId, erasedCand.candidateId],
    );
    expect(erasedRow.rows[0]?.source_channel).toBeNull();

    // Filter by sourceChannel
    const linkedinList = await o.query<HrCandidateView[]>(o.admin, 'hr.recruiting.candidate.list', {
      sourceChannel: 'linkedin',
    });
    expect(linkedinList.map((c) => c.id)).toEqual([linkedinCand.candidateId]);
    expect(linkedinList[0]?.sourceChannel).toBe('linkedin');

    // Channel ROI analytics excludes erased candidate (itviec = 0) and tracks interview/offer/hired counts accurately
    const analytics = await o.query<HrRecruitingAnalyticsResult>(o.admin, 'hr.recruiting.analytics', {
      openingId: opening.openingId,
    });
    expect(analytics.erasedExcludedCount).toBe(1);
    const topcvMetric = analytics.channelMetrics?.find((m) => m.channel === 'topcv');
    expect(topcvMetric).toEqual({
      channel: 'topcv',
      count: 1,
      sharePct: '50.0',
      interviewCount: 1,
      offerCount: 1,
      hiredCount: 1,
      hireRatePct: '100.0',
    });
    const linkedinMetric = analytics.channelMetrics?.find((m) => m.channel === 'linkedin');
    expect(linkedinMetric).toEqual({
      channel: 'linkedin',
      count: 1,
      sharePct: '50.0',
      interviewCount: 0,
      offerCount: 0,
      hiredCount: 0,
      hireRatePct: '0.0',
    });
    const itviecMetric = analytics.channelMetrics?.find((m) => m.channel === 'itviec');
    expect(itviecMetric?.count).toBe(0);

    // screen_read builds PII-free snapshot + forbidden list and keeps deterministic fields invariant across includeNotes
    const screenSnap = await o.query<HrRecruitingScreenSnapshot>(o.admin, 'hr.recruiting.screen_read', {
      candidateId: topcvCand.candidateId,
      lang: 'vi',
      includeNotes: true,
    });
    const screenSnapNoNotes = await o.query<HrRecruitingScreenSnapshot>(o.admin, 'hr.recruiting.screen_read', {
      candidateId: topcvCand.candidateId,
      lang: 'vi',
      includeNotes: false,
    });
    expect(screenSnapNoNotes.deterministic).toEqual(screenSnap.deterministic);
    expect(screenSnapNoNotes.notes).toEqual([]);
    expect(screenSnap.notes).toHaveLength(1);
    expect(screenSnap.notes[0]).not.toContain('Nguyễn Thị Lan Anh');
    expect(screenSnap.notes[0]).not.toContain('0912345678');
    expect(screenSnap.notes[0]).not.toContain('079201012345');
    expect(screenSnap.notes[0]).not.toContain('12/05/1996');
    expect(screenSnap.notes[0]).toContain('giỏi Excel');
    expect(screenSnap.deterministic.scorePct).toBe('100.0');
    expect(screenSnap.forbidden).toContain('Nguyễn Minh TopCV');
    expect(screenSnap.forbidden).toContain('topcv@hr.test');
    expect(screenSnap.forbidden).toContain('0901234567');

    await o.exec(o.admin, 'hr.recruiting.screen_audit', {
      candidateId: topcvCand.candidateId,
      criteriaCount: screenSnap.deterministic.criteria.length,
      scorePct: screenSnap.deterministic.scorePct,
      includeNotes: true,
      aiReason: 'off',
    });

    // Clearing sourceChannel to null when source was derived from it resets derived source to 'direct'
    const clearChannelCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      sourceChannel: 'vietnamworks',
      displayName: 'Phạm Thị ClearChannel',
      email: 'clear@hr.test',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.edit', {
      candidateId: clearChannelCand.candidateId,
      sourceChannel: null,
    });
    const clearedRow = await adminPool.query<{ source: string; source_channel: string | null }>(
      `SELECT source, source_channel FROM ludy_hr.candidate WHERE org_id = $1 AND id = $2`,
      [o.orgId, clearChannelCand.candidateId],
    );
    expect(clearedRow.rows[0]).toEqual({ source: 'direct', source_channel: null });

    // Adding a referrer on a direct/careers_site candidate upgrades both source and source_channel to 'referral'
    const careersCand = await o.exec<HrCandidateWritten>(o.admin, 'hr.recruiting.candidate.add', {
      openingId: opening.openingId,
      source: 'direct',
      sourceChannel: 'careers_site',
      displayName: 'Hoàng Thị Careers',
      email: 'careers@hr.test',
    });
    await o.exec(o.admin, 'hr.recruiting.candidate.edit', {
      candidateId: careersCand.candidateId,
      referredByEmployeeId: hiredTopcv.employeeId,
    });
    const referredRow = await adminPool.query<{ source: string; source_channel: string | null }>(
      `SELECT source, source_channel FROM ludy_hr.candidate WHERE org_id = $1 AND id = $2`,
      [o.orgId, careersCand.candidateId],
    );
    expect(referredRow.rows[0]).toEqual({ source: 'referral', source_channel: 'referral' });

    // Editing source explicitly to another channel keeps source_channel synchronized
    await o.exec(o.admin, 'hr.recruiting.candidate.edit', {
      candidateId: careersCand.candidateId,
      source: 'zalo_oa',
    });
    const zaloRow = await adminPool.query<{ source: string; source_channel: string | null }>(
      `SELECT source, source_channel FROM ludy_hr.candidate WHERE org_id = $1 AND id = $2`,
      [o.orgId, careersCand.candidateId],
    );
    expect(zaloRow.rows[0]).toEqual({ source: 'zalo_oa', source_channel: 'zalo_oa' });

    await expect(
      o.query(o.admin, 'hr.recruiting.screen_read', { candidateId: erasedCand.candidateId, lang: 'vi' }),
    ).rejects.toMatchObject({ status: 422 });

    // RBAC & cross-org tenant isolation
    await expect(
      o.query(o.member, 'hr.recruiting.screen_read', { candidateId: linkedinCand.candidateId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.recruiting.screen_read', { candidateId: linkedinCand.candidateId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      otherOrg.query(otherOrg.owner, 'hr.recruiting.screen_read', { candidateId: linkedinCand.candidateId }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
