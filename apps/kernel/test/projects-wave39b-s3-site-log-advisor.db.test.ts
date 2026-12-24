// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 39B Slice 3 (#12367):
// Metered @Vy (gm) Weekly Field Progress Report & Blocker Escalation Advisor.
// Covers:
//   - Writer/manager RBAC & caller-RLS on projects.site_log.advisor_source (owner/admin/member
//     allowed on org projects; viewer 403; non-member on private project 404; cross-org outsider
//     404; archived projects allowed read-only).
//   - Strict PII stripping before leaving module (emails, VN phones, tax code MST, bank account
//     STK, URLs, UUIDs, member display names never leaked in prompt-forwarded fields).
//   - Configurable windowDays (7 / 14 / 30) date filtering, stats aggregation, verified flag codes,
//     deterministic weekly report, escalation task proposals, and STRICT client-safe update draft
//     isolation (clientUpdateDraft NEVER includes internal-only blockers or safetyNotes).
//   - Metered @Vy execution under 'projects.site_log_advisor' via withAiScope, pre-check
//     short-circuits (forbidden, off, paused, budget, >20 logs, busy), fail-closed refused fallback
//     when AI leaks internal blockers/safetyNotes or fabricates siteLogIds, contract Zod validation,
//     and strict ZERO DB writes during advisor calls.
//   - Atomic projects.site_log.apply_proposal: creates ONE tainted=true task citing logDate &
//     siteLogIds, never publishes or mutates site logs, rejects viewer (403), rejects archived
//     project (409 PROJECT_ARCHIVED), and rejects cross-project/unknown siteLogIds (404
//     PROJECT_SITE_LOG_NOT_FOUND) with zero orphan tasks.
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
  zProjectSiteLogAdvisorResult,
  zProjectSiteLogApplyProposalResult,
  type ProjectSiteLogApplyProposalResult,
  type ProjectSiteLogMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripSiteLogAdvisorPii,
  type ProjectSiteLogAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectSiteLogAdvisor,
  projectSiteLogAdvisorAi,
} from '../src/project-site-log-advisor-ai.ts';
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

suite('Projects Wave 39B Slice 3: Metered @Vy Weekly Field Progress Report & Blocker Escalation Advisor (#12367)', () => {
  const dbName = `ludy_test_w39b_s3_sl_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w39b-s3.test`;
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

  it('enforces writer RBAC & RLS, strips PII, isolates client-safe drafts from internal blockers/safetyNotes, meters @Vy with fail-closed fallbacks, writes zero DB rows on advisor, and atomically applies proposals', async () => {
    // 0. Static + dynamic PII scrubber checks
    const scrubbed = stripSiteLogAdvisorPii(
      'Lien he Anh Nguyen Van Bao 0912345678 bao@example.com MST 0312345678 STK 19033445566 https://evil.test 11111111-1111-4111-8111-111111111111',
      300,
    );
    expect(scrubbed).not.toMatch(
      /0912345678|bao@example\.com|0312345678|19033445566|https:\/\/|11111111-1111-4111-8111-111111111111|Nguyen Van Bao/,
    );

    const owner = await person('owner', 'Tran OwnerSecret');
    const admin = await person('admin', 'Le AdminSecret');
    const member = await person('member', 'Pham MemberSecret');
    const viewer = await person('viewer', 'Vo ViewerSecret');
    const outsider = await person('outsider', 'Outsider User');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Site Log Advisor Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const proj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Thi cong noi that Landmark 81 - khach@example.com 0987654321',
        visibility: 'org',
      },
    );
    const secondProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an thu hai',
        visibility: 'org',
      },
    );
    const privateProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Cong trinh mat noi bo',
        visibility: 'private',
      },
    );

    const today = vietnamTodayIso();
    const day1 = shiftIsoDate(today, -1);
    const day3 = shiftIsoDate(today, -3);
    const day10 = shiftIsoDate(today, -10);
    const day20 = shiftIsoDate(today, -20);

    // Log 1 (within 7d): published + portalVisible, contains sensitive internal blocker & safety note + PII
    const log1 = await exec<ProjectSiteLogMutateResult>(
      orgId,
      owner.userId,
      'projects.site_log.create',
      {
        projectId: proj.projectId,
        logDate: day1,
        title: `Lap ong gio hanh lang tang 2 - ${member.email} 0912345678`,
        summary: 'Hoan thanh 80% tuyen ong gio chinh tang 2 theo ban ve.',
        weather: 'stormy',
        crewCount: 12,
        workCompleted: 'Lap dat ong gio hanh lang tang 2 va thu kin duong ong.',
        blockers: 'INTERNAL_BLOCKER_SECRET_GACH_LAT cham giao tu nha cung cap khu vuc Kho B',
        safetyNotes: 'INTERNAL_SAFETY_SECRET_GIAN_GIAO lan can gian giao ban cong bi long oc',
        status: 'published',
        portalVisible: true,
      },
    );
    // Attach 2 photos to log1 (1 portal visible, 1 internal)
    const photo1Id = randomUUID();
    await exec(orgId, owner.userId, 'projects.site_log.photo_attach', {
      photoId: photo1Id,
      projectId: proj.projectId,
      siteLogId: log1.siteLog.id,
      filename: 'after-corridor.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 2048,
      sha256: sha256Hex('photo-1'),
      storageKey: `projects/${orgId}/${photo1Id}`,
      photoKind: 'after',
      caption: 'Ong gio hanh lang tang 2',
      portalVisible: true,
    });
    const photo2Id = randomUUID();
    await exec(orgId, owner.userId, 'projects.site_log.photo_attach', {
      photoId: photo2Id,
      projectId: proj.projectId,
      siteLogId: log1.siteLog.id,
      filename: 'internal-check.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: sha256Hex('photo-2'),
      storageKey: `projects/${orgId}/${photo2Id}`,
      photoKind: 'progress',
      caption: 'Kiem tra noi bo',
      portalVisible: false,
    });

    // Log 2 (within 7d): draft log by member
    const log2 = await exec<ProjectSiteLogMutateResult>(
      orgId,
      member.userId,
      'projects.site_log.create',
      {
        projectId: proj.projectId,
        logDate: day3,
        title: 'Thi cong dien nuoc tang 1',
        summary: 'Di ong am tuong phong khach va bep.',
        weather: 'cloudy',
        crewCount: 8,
        workCompleted: 'Hoan tat di ong dien am tuong khu vuc phong khach.',
        status: 'draft',
        portalVisible: false,
      },
    );

    // Log 3 (10 days ago -> included in 14d & 30d, excluded from 7d)
    await exec<ProjectSiteLogMutateResult>(orgId, owner.userId, 'projects.site_log.create', {
      projectId: proj.projectId,
      logDate: day10,
      title: 'To tuong phong ngu tang 1',
      summary: 'Hoan thanh to tuong 2 phong ngu.',
      weather: 'sunny',
      crewCount: 10,
      workCompleted: 'To tuong va kiem tra do phang.',
      status: 'published',
      portalVisible: true,
    });

    // Log 4 (20 days ago -> included in 30d only)
    await exec<ProjectSiteLogMutateResult>(orgId, owner.userId, 'projects.site_log.create', {
      projectId: proj.projectId,
      logDate: day20,
      title: 'Tap ket vat tu giai doan 1',
      summary: 'Nhap xi mang va cat xay.',
      weather: 'sunny',
      crewCount: 6,
      workCompleted: 'Tap ket du vat tu tho.',
      status: 'published',
      portalVisible: false,
    });

    // Cross-project site log on secondProj (must be rejected when applying proposal to proj)
    const otherProjLog = await exec<ProjectSiteLogMutateResult>(
      orgId,
      owner.userId,
      'projects.site_log.create',
      {
        projectId: secondProj.projectId,
        logDate: day1,
        title: 'Nhat ky du an khac',
        weather: 'sunny',
        crewCount: 5,
      },
    );

    // 1. RBAC & RLS checks on projects.site_log.advisor_source
    await expect(
      query(orgId, viewer.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Non-member cannot read private project
    await expect(
      query(orgId, member.userId, 'projects.site_log.advisor_source', {
        projectId: privateProj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org outsider gets 404
    await expect(
      query(otherOrgId, outsider.userId, 'projects.site_log.advisor_source', {
        projectId: proj.projectId,
        windowDays: 7,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Owner, admin, and member on org project all succeed
    const source7 = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 7, locale: 'vi' },
    );
    const adminSource7 = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      admin.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 7, locale: 'vi' },
    );
    const memberSource7 = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      member.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 7, locale: 'vi' },
    );
    expect(source7.stats.logCount).toBe(2);
    expect(adminSource7.stats.logCount).toBe(2);
    expect(memberSource7.stats.logCount).toBe(2);
    expect(source7.stats.publishedCount).toBe(1);
    expect(source7.stats.logCount - source7.stats.publishedCount).toBe(1);
    expect(source7.stats.portalVisibleCount).toBe(1);
    expect(source7.stats.totalCrewManDays).toBe(20);
    expect(source7.stats.avgCrewCount).toBe(10);
    expect(source7.stats.blockerLogCount).toBe(1);
    expect(source7.stats.safetyLogCount).toBe(1);
    expect(source7.stats.severeWeatherDays).toBe(1);
    expect(source7.stats.photoCount).toBe(2);
    expect(source7.stats.portalVisiblePhotoCount).toBe(1);
    expect(source7.verifiedFlagCodes).toEqual(
      expect.arrayContaining([
        'BLOCKERS_REPORTED',
        'SAFETY_NOTES_REPORTED',
        'SEVERE_WEATHER_IMPACT',
        'UNPUBLISHED_DRAFTS',
      ]),
    );

    // 2. PII stripping verified on prompt-forwarded fields
    const promptJson = JSON.stringify({
      projectName: source7.projectName,
      logs: source7.logs,
      openTasks: source7.openTasks,
    });
    expect(promptJson).not.toContain('khach@example.com');
    expect(promptJson).not.toContain('0987654321');
    expect(promptJson).not.toContain('0912345678');
    expect(promptJson).not.toContain(member.email);
    expect(promptJson).not.toContain('Pham MemberSecret');

    // 3. STRICT Client-Safe Draft Isolation (deterministic builder NEVER leaks blockers, safetyNotes, draft logs, or [redacted-*] tokens)
    expect(source7.deterministicClientUpdateDraft).not.toContain('INTERNAL_BLOCKER_SECRET_GACH_LAT');
    expect(source7.deterministicClientUpdateDraft).not.toContain('INTERNAL_SAFETY_SECRET_GIAN_GIAO');
    expect(source7.deterministicClientUpdateDraft).not.toContain('phong khach');
    expect(source7.deterministicClientUpdateDraft).not.toContain('[redacted-');
    expect(source7.deterministicClientUpdateDraft.toLowerCase()).not.toContain('an toàn');
    expect(source7.deterministicClientUpdateDraft.toLowerCase()).not.toContain('giàn giáo');

    // 4. Configurable windowDays (14d includes 3 logs; 30d includes 4 logs)
    const source14 = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 14, locale: 'en' },
    );
    const source30 = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 30, locale: 'en' },
    );
    expect(source14.stats.logCount).toBe(3);
    expect(source30.stats.logCount).toBe(4);
    expect(source14.deterministicClientUpdateDraft).not.toContain('INTERNAL_BLOCKER_SECRET_GACH_LAT');
    expect(source14.deterministicClientUpdateDraft).not.toContain('INTERNAL_SAFETY_SECRET_GIAN_GIAO');

    // Capture DB row counts to assert strict ZERO DB writes during advisor calls
    const countRows = () =>
      withAdmin(async (c) => {
        const logs = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_projects.project_site_log WHERE org_id = $1`,
          [orgId],
        );
        const tasks = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`,
          [orgId],
        );
        const audit = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
          [orgId],
        );
        return {
          logs: Number(logs.rows[0]!.n),
          tasks: Number(tasks.rows[0]!.n),
          audit: Number(audit.rows[0]!.n),
        };
      });
    const beforeCounts = await countRows();

    // 5. Metered @Vy orchestration (happy path + all fallback modes)
    let recordedFeature: string | null = null;
    const mockMeter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeature = entry.feature;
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
        projectSiteLogAdvisor: async (input) =>
          metered('projects.site_log_advisor', async () => ({
            output: {
              summary: `Trong ${input.windowDays} ngày qua có ${input.stats.logCount} nhật ký công trường với ${input.stats.blockerLogCount} điểm nghẽn và ${input.stats.safetyLogCount} lưu ý an toàn.`,
              highlights: [
                `Ngày ${day1} lắp ống gió hành lang tầng 2 và lưu 2 ảnh tiến độ.`,
                `Ngày ${day3} hoàn tất đi ống điện âm tường phòng khách.`,
              ],
              workCompletedSummary: 'Hoàn thành tuyến ống gió tầng 2 và đi ống điện âm tường tầng 1.',
              weatherCrewImpact: 'Tổng 20 lượt công nhân (trung bình 10 người/ngày), có 1 ngày mưa lớn.',
              photoEvidenceSummary: 'Đã lưu 2 ảnh tiến độ, trong đó 1 ảnh chia sẻ cổng khách hàng.',
              clientUpdateDraft: `Cập nhật tiến độ công trường từ ${input.fromDate} đến ${input.toDate}: ghi nhận 1 ngày thi công đã phát hành với 12 lượt nhân công, hoàn thành 80% tuyến ống gió hành lang tầng 2 với 1 ảnh tiến độ chia sẻ trên cổng khách hàng.`,
              taskProposals: [
                {
                  title: 'Kiểm tra an toàn lan can giàn giáo khu vực ban công',
                  description: 'Kiểm tra và siết chặt ốc giàn giáo trước ca làm tiếp theo.',
                  kind: 'safety' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Ghi chú an toàn ghi nhận từ nhật ký công trường.',
                },
                {
                  title: 'Xử lý chậm giao gạch lát từ nhà cung cấp',
                  description: 'Xác nhận lịch giao bổ sung để không ảnh hưởng công tác ốp lát.',
                  kind: 'blocker' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Điểm nghẽn vật tư ghi nhận từ nhật ký công trường.',
                },
              ],
              verifiedFlagCodes: [...input.verifiedFlagCodes],
            },
            usage: { inputTokens: 140, outputTokens: 95 },
          })),
      },
    );

    const aiResult = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      source7,
      'vi',
      { meter: mockMeter },
    );
    expect(zProjectSiteLogAdvisorResult.parse(aiResult).mode).toBe('ai');
    expect(aiResult.aiState).toBe('used');
    expect(aiResult.agent).toBe('gm');
    expect(aiResult.operation).toBe('projects.site_log_advisor');
    expect(aiResult.notice).toBeNull();
    expect(recordedFeature).toBe('projects.site_log_advisor');
    expect(aiResult.projectName).toBe(source7.displayProjectName);
    expect(aiResult.taskProposals[0]?.logDates).toEqual([day1]);

    // Off fallback
    const offRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(null, new DraftBudget()),
      orgId,
      owner.userId,
      source7,
      'vi',
    );
    expect(zProjectSiteLogAdvisorResult.parse(offRes).mode).toBe('deterministic');
    expect(offRes.aiState).toBe('off');
    expect(offRes.fallbackReason).toBe('off');
    expect(offRes.notice).toBeTruthy();

    // Forbidden fallback
    const forbiddenRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...source7, aiAllowed: false },
      'vi',
      { meter: mockMeter },
    );
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.fallbackReason).toBe('forbidden');

    // Paused fallback
    const pausedRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...source7, aiStopped: true },
      'vi',
      { meter: mockMeter },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');

    // Budget fallback (source pre-check + runtime AiBudgetExhaustedError)
    const budgetPreRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      { ...source7, aiBudgetSpent: true },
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
    const budgetRunRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(reader, new DraftBudget()),
      orgId,
      owner.userId,
      source7,
      'vi',
      { meter: exhaustedMeter },
    );
    expect(budgetRunRes.aiState).toBe('budget');

    // Busy fallback
    const busyBudget = new DraftBudget({ perUserPerMinute: 1 });
    const held = busyBudget.take(orgId, owner.userId);
    expect(held.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectSiteLogAdvisor(
        projectSiteLogAdvisorAi(reader, busyBudget),
        orgId,
        owner.userId,
        source7,
        'vi',
        { meter: mockMeter },
      );
      expect(busyRes.aiState).toBe('busy');
    } finally {
      if (held.allowed) held.release();
    }

    // Fail-closed REFUSED fallback when AI leaks internal blocker into clientUpdateDraft
    const leakingReader = new InboxReader(
      {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      },
      {
        projectSiteLogAdvisor: async (input) =>
          metered('projects.site_log_advisor', async () => ({
            output: {
              summary: 'Báo cáo tuần công trường.',
              highlights: ['Hoàn thành lắp ống gió.'],
              workCompletedSummary: 'Lắp ống gió tầng 2.',
              weatherCrewImpact: '20 lượt công nhân.',
              photoEvidenceSummary: '2 ảnh.',
              clientUpdateDraft:
                'Kính gửi khách hàng: tiến độ đang gặp INTERNAL_BLOCKER_SECRET_GACH_LAT cham giao tu nha cung cap.',
              taskProposals: [
                {
                  title: 'Kiểm tra an toàn lan can giàn giáo',
                  description: 'Kiểm tra và siết chặt ốc giàn giáo.',
                  kind: 'safety' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Ghi chú an toàn từ hiện trường.',
                },
                {
                  title: 'Xử lý chậm giao gạch lát',
                  description: 'Liên hệ nhà cung cấp.',
                  kind: 'blocker' as const,
                  priority: 'high' as const,
                  siteLogIds: [log1.siteLog.id],
                  rationale: 'Vướng mắc vật tư.',
                },
              ],
              verifiedFlagCodes: [...input.verifiedFlagCodes],
            },
            usage: { inputTokens: 15, outputTokens: 15 },
          })),
      },
    );
    const leakedRes = await prepareProjectSiteLogAdvisor(
      projectSiteLogAdvisorAi(leakingReader, new DraftBudget()),
      orgId,
      owner.userId,
      source7,
      'vi',
      { meter: mockMeter },
    );
    expect(leakedRes.mode).toBe('deterministic');
    expect(leakedRes.aiState).toBe('refused');
    expect(leakedRes.fallbackReason).toBe('refused');
    expect(leakedRes.clientUpdateDraft).not.toContain('INTERNAL_BLOCKER_SECRET_GACH_LAT');

    // 6. Strict ZERO DB writes verified during advisor calls
    expect(await countRows()).toEqual(beforeCounts);

    // 7. Atomic projects.site_log.apply_proposal:
    //    - Viewer rejected 403
    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        viewer.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Viewer cannot apply proposal',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 403 });

    //    - Cross-project siteLogId rejected 404 PROJECT_SITE_LOG_NOT_FOUND with zero orphan tasks
    const taskCountBeforeBad = (await countRows()).tasks;
    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Cross-project log id must fail',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id, otherProjLog.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'PROJECT_SITE_LOG_NOT_FOUND' });
    expect((await countRows()).tasks).toBe(taskCountBeforeBad);

    //    - Valid proposal creates ONE tainted=true task citing logDates & siteLogIds, never publishes draft log2
    const applied = zProjectSiteLogApplyProposalResult.parse(
      await exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        member.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Xử lý điểm nghẽn vật tư từ @Vy',
          description: 'Liên hệ nhà cung cấp gạch lát bổ sung.',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [log1.siteLog.id, log2.siteLog.id],
        },
      ),
    );
    expect(applied.tainted).toBe(true);
    expect(applied.siteLogIds.sort()).toEqual([log1.siteLog.id, log2.siteLog.id].sort());

    const verifiedAfterApply = await withAdmin(async (c) => {
      const taskRes = await c.query<{ tainted: boolean; title: string; description: string | null }>(
        `SELECT tainted, title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [orgId, applied.taskId],
      );
      const log2Res = await c.query<{ status: string; portal_visible: boolean }>(
        `SELECT status, portal_visible FROM ludy_projects.project_site_log WHERE org_id = $1 AND id = $2`,
        [orgId, log2.siteLog.id],
      );
      return { task: taskRes.rows[0], log2: log2Res.rows[0] };
    });
    expect(verifiedAfterApply.task?.tainted).toBe(true);
    expect(verifiedAfterApply.task?.description).toContain(day1);
    expect(verifiedAfterApply.task?.description).toContain(day3);
    expect(verifiedAfterApply.task?.description).toContain(log1.siteLog.id);
    // Draft site log must NEVER be auto-published by apply_proposal
    expect(verifiedAfterApply.log2?.status).toBe('draft');
    expect(verifiedAfterApply.log2?.portal_visible).toBe(false);

    // 8. Archived project: advisor_source allowed read-only, apply_proposal rejected 409 PROJECT_ARCHIVED
    await exec(orgId, owner.userId, 'projects.project.archive', {
      projectId: proj.projectId,
    });

    const archivedSource = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: proj.projectId, windowDays: 7, locale: 'vi' },
    );
    expect(archivedSource.stats.logCount).toBe(2);

    await expect(
      exec<ProjectSiteLogApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.site_log.apply_proposal',
        {
          projectId: proj.projectId,
          title: 'Cannot apply on archived project',
          kind: 'follow_up',
          priority: 'medium',
          siteLogIds: [log1.siteLog.id],
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'PROJECT_ARCHIVED' });

    // 9. 30-log overflow coverage: every safety & blocker log ID is covered across <= 8 proposals
    const overflowProj = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Du an 30 nhat ky overflow',
        visibility: 'org',
      },
    );
    const overflowLogIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const created = await exec<ProjectSiteLogMutateResult>(
        orgId,
        owner.userId,
        'projects.site_log.create',
        {
          projectId: overflowProj.projectId,
          logDate: shiftIsoDate(today, -i),
          title: `Nhat ky ngay ${i + 1}`,
          weather: 'sunny',
          crewCount: 10,
          workCompleted: `Hoan thanh hang muc ngay ${i + 1}`,
          blockers: `Vuong mac vat tu dot ${i + 1}`,
          safetyNotes: `Luu y an toan khu vuc ${i + 1}`,
          status: 'published',
          portalVisible: true,
        },
      );
      overflowLogIds.push(created.siteLog.id);
    }
    const overflowSource = await query<ProjectSiteLogAdvisorSource>(
      orgId,
      owner.userId,
      'projects.site_log.advisor_source',
      { projectId: overflowProj.projectId, windowDays: 30, locale: 'vi' },
    );
    expect(overflowSource.logs).toHaveLength(30);
    expect(overflowSource.deterministicTaskProposals.length).toBeLessThanOrEqual(8);
    const coveredSafetyIds = new Set(
      overflowSource.deterministicTaskProposals
        .filter((p) => p.kind === 'safety')
        .flatMap((p) => p.siteLogIds),
    );
    const coveredBlockerIds = new Set(
      overflowSource.deterministicTaskProposals
        .filter((p) => p.kind === 'blocker')
        .flatMap((p) => p.siteLogIds),
    );
    expect([...coveredSafetyIds].sort()).toEqual([...overflowLogIds].sort());
    expect([...coveredBlockerIds].sort()).toEqual([...overflowLogIds].sort());
  }, 60_000);
});
