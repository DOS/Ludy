// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & redaction tests for Wave 25 Slice 3 (#9542, Refs #9538):
// 1) Executive weekly report as manager unites delivery counts, aligned OKRs, and cumulative budget + cost/margin/runway.
// 2) Client weekly report STRICTLY omits laborCostAmount, expenseTotalAmount, totalActualCostAmount, grossMarginAmount,
//    grossMarginPct, weeklyBurnRateAmount, estimatedRunwayWeeks, costBurnPct, costAlertTier, marginStatus, expenseCount,
//    and hasCostData from API payload, @Vy prompt, and deterministicSummary.
// 3) Non-manager member & viewer calling executive mode also get strict server-side omission of internal cost/margin fields.
// 4) projects.portal.status_draft_source exposes safe budget % & hours when hasBudget with ZERO internal cost/margin fields.
// 5) Human-approved Portal Update draft save (projects.portal.update.save_draft) and client-safe weekly mail handoff.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InboxReader, PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries } from '@ludy/kernel';
import {
  zProjectWeeklyStatus,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalUpdateMutateResult,
  type ProjectWeeklyStatus,
} from '@ludy/kernel-contract';
import { CredentialVault, LocalDiskStore, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries, type ProjectPortalStatusDraftSource } from '@ludy/mod-projects';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-wave25-s3-weekly-report-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const newAccount = (tag: string): Account => ({
  subject: `sub-${tag}-${randomUUID()}`,
  email: `${tag}-${randomUUID().slice(0, 8)}@weekly-w25.test`,
  session: randomUUID(),
  userId: '',
});

function vnRecentDate(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

const completion = (sentences: readonly string[]) => ({
  id: 'cmp-w25-s3',
  object: 'chat.completion',
  created: 1,
  model: 'test',
  choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ sentences }) }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 140, completion_tokens: 65, total_tokens: 205 },
});

suite('Wave 25 Slice 3: @Vy unified executive & client-safe weekly report (#9542)', () => {
  const dbName = `ludy_test_w25_weekly_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let dir = '';

  const owner = newAccount('owner');
  const member = newAccount('member');
  const viewer = newAccount('viewer');

  let org = { orgId: '', slug: '' };
  let apps: {
    on: ReturnType<typeof createHttpApp>;
    off: ReturnType<typeof createHttpApp>;
  };

  let projectId = '';
  let portalLinkId = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    sessionId: randomUUID(),
    aal: 'aal1' as const,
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

  async function tokenFor(who: Account): Promise<string> {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    path: string,
    who: Account,
    input: unknown,
    options: { slug?: string | null; app?: keyof typeof apps } = {},
  ) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${await tokenFor(who)}`,
    };
    if (slug) headers['x-ludy-org'] = slug;
    const response = await apps[options.app ?? 'on'].request(`/api/rpc/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  function stubModel(sentences: readonly string[]) {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(completion(sentences)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    return bodies;
  }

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

    dir = await mkdtemp(join(tmpdir(), 'ludy-w25-weekly-'));
    const store = new LocalDiskStore(dir);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const reader = new InboxReader({ baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test', maxRetries: 0 });
    const meterFor = (actor: Parameters<typeof memberMeter>[1]) =>
      memberMeter(rt, actor, { price: { inputPerMTok: '100', outputPerMTok: '200' } });

    apps = {
      on: createHttpApp({
        config,
        runtime: rt,
        store,
        authenticate: createAuthenticator(config, db),
        pool,
        aiEnabled: true,
        aiMeter: meterFor,
        conversationReader: reader,
        channels: { broker: vault, sandbox: false },
      }),
      off: createHttpApp({
        config,
        runtime: rt,
        store,
        authenticate: createAuthenticator(config, db),
        pool,
        aiEnabled: false,
        aiMeter: meterFor,
        channels: { broker: vault, sandbox: false },
      }),
    };

    for (const acc of [owner, member, viewer]) {
      const me = await rpc('me/get', acc, undefined, { slug: null });
      expect(me.status).toBe(200);
      acc.userId = me.body.userId as string;
    }

    const createdOrg = await createOrg(rt, asUser(owner.userId), 'Agency Báo Cáo W25');
    org = { orgId: createdOrg.orgId, slug: createdOrg.slug };

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [org.orgId, member.userId, viewer.userId],
      );
    });

    // Project with 10,000,000 VND cap, 40h budget, 200,000 VND/h internal cost rate.
    const proj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Chiến dịch Ra mắt W25',
        billingMode: 'fixed_fee',
        budgetAmount: '10000000',
        budgetCurrency: 'VND',
        budgetHours: '40',
        defaultHourlyCostRate: '200000',
        memberUserIds: [member.userId, viewer.userId],
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    projectId = proj.projectId;

    // Create task and complete it this week so counts.totalVisible > 0.
    const taskRes = await rt.execute<{ taskId: string }>(
      'projects.task.create',
      { projectId, title: 'Hoàn thiện trang giới thiệu', assigneePositionId: null },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.task.set_status',
      { id: taskRes.taskId, status: 'done' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Log 10h billable at 450,000 VND/h -> 4,500,000 VND billable spent (45%), 2,000,000 VND internal labor cost.
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await rt.execute(
      'projects.time.log',
      {
        projectId,
        taskId: taskRes.taskId,
        startedAt,
        durationMinutes: 600,
        billable: true,
        hourlyRate: '450000',
        note: 'Thi công tuần này',
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Add non-labor expense of 6,500,000 VND -> total actual cost = 8,500,000 VND, gross margin = 1,500,000 VND (15%).
    await rt.execute(
      'projects.expense.create',
      {
        projectId,
        category: 'contractor',
        title: 'Thuê quay dựng TVC',
        amount: '6500000',
        currency: 'VND',
        incurredOn: vnRecentDate(),
        billable: false,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Create a live Client Portal link for Portal draft tests.
    const linkRes = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Cổng tiến độ W25',
        tokenHash: createHash('sha256').update('w25-portal-secret-token').digest('hex'),
        expiresInDays: 30,
        allowClientFeedback: true,
        showDueDate: true,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    portalLinkId = linkRes.link.id;
  }, 120_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await pool?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('returns executive cost/margin telemetry to managers and strictly omits all internal financial fields in client mode and for non-managers', async () => {
    // 1) Owner in executive mode (AI on): receives full cost/margin telemetry in payload, @Vy prompt, and deterministicSummary.
    const execPrompts = stubModel([
      'Tuần này dự án Chiến dịch Ra mắt W25 hoàn thành 1 việc là Hoàn thiện trang giới thiệu.',
      'Ngân sách dự án đã dùng 45% với 10 giờ trên 40 giờ dự kiến.',
      'Tổng chi phí thực tế đạt 8.500.000 VND và biên lợi nhuận gộp còn 1.500.000 VND (15%).',
    ]);
    const execRes = await rpc('projects/weeklyStatus', owner, { projectId, language: 'vi', audience: 'executive' });
    expect(execRes.status).toBe(200);
    const execParsed: ProjectWeeklyStatus = zProjectWeeklyStatus.parse(execRes.body);
    expect(execParsed.ai).toBe('used');
    expect(execParsed.audience).toBe('executive');
    expect(execParsed.budgetHealth).toMatchObject({
      hasBudget: true,
      burnPct: '45.0',
      laborCostAmount: '2000000.0000',
      expenseTotalAmount: '6500000.0000',
      totalActualCostAmount: '8500000.0000',
      grossMarginAmount: '1500000.0000',
      grossMarginPct: '15.0',
      marginStatus: 'thin',
      hasCostData: true,
    });
    expect(execParsed.deterministicSummary).toContain('8.500.000 VND');
    expect(execParsed.deterministicSummary).toContain('1.500.000 VND');
    expect(execPrompts[0]).toContain('Total actual cost (VND): 8.500.000');
    expect(execPrompts[0]).toContain('Gross margin (VND): 1.500.000');

    // 2) Owner in client mode (AI on): STRICT SERVER-SIDE OMISSION from payload, @Vy prompt, and deterministicSummary.
    const clientPrompts = stubModel([
      'Tuần này dự án Chiến dịch Ra mắt W25 đã hoàn thành 1 việc là Hoàn thiện trang giới thiệu.',
      'Hiện chưa có việc quá hạn hoặc đang chờ nào cần xử lý gấp.',
      'Tiến độ ngân sách đạt 45% với 10 giờ thực hiện trên tổng 40 giờ dự kiến.',
    ]);
    const clientRes = await rpc('projects/weeklyStatus', owner, { projectId, language: 'vi', audience: 'client' });
    expect(clientRes.status).toBe(200);
    const clientParsed: ProjectWeeklyStatus = zProjectWeeklyStatus.parse(clientRes.body);
    expect(clientParsed.ai).toBe('used');
    expect(clientParsed.audience).toBe('client');
    expect(clientParsed.budgetHealth?.hasBudget).toBe(true);
    expect(clientParsed.budgetHealth?.burnPct).toBe('45.0');
    for (const key of PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(clientParsed.budgetHealth, key)).toBe(false);
    }
    const clientJson = JSON.stringify(clientRes.body);
    for (const forbidden of [
      ...PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS,
      '2000000',
      '6500000',
      '8500000',
      '1500000',
      '8.500.000',
      '6.500.000',
      '2.000.000',
      '1.500.000',
    ]) {
      expect(clientJson, `client payload leaked ${forbidden}`).not.toContain(forbidden);
      expect(clientPrompts[0], `client prompt leaked ${forbidden}`).not.toContain(forbidden);
    }
    expect(clientParsed.deterministicSummary).toContain('45%');
    expect(clientParsed.deterministicSummary).not.toContain('lợi nhuận');

    // 3) Non-manager member & viewer in executive mode: internal cost/margin fields STRICTLY OMITTED server-side.
    const memberPrompts = stubModel([
      'Tuần này dự án Chiến dịch Ra mắt W25 đã hoàn thành 1 việc là Hoàn thiện trang giới thiệu.',
      'Hiện không có việc quá hạn và không có việc đang chờ.',
      'Ngân sách dự án hiện đã sử dụng 45% với 10 giờ trên 40 giờ.',
    ]);
    const memberExecRes = await rpc('projects/weeklyStatus', member, { projectId, language: 'vi', audience: 'executive' });
    expect(memberExecRes.status).toBe(200);
    const memberParsed = zProjectWeeklyStatus.parse(memberExecRes.body);
    expect(memberParsed.budgetHealth?.burnPct).toBe('45.0');
    for (const key of PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(memberParsed.budgetHealth, key)).toBe(false);
    }
    expect(JSON.stringify(memberExecRes.body)).not.toContain('8500000');
    expect(memberPrompts[0]).not.toContain('8.500.000');
    expect(memberPrompts[0]).not.toContain('Gross margin');

    const viewerExecRes = await rpc('projects/weeklyStatus', viewer, { projectId, language: 'vi', audience: 'executive' });
    expect(viewerExecRes.status).toBe(200);
    const viewerParsed = zProjectWeeklyStatus.parse(viewerExecRes.body);
    expect(viewerParsed.ai).toBe('forbidden');
    for (const key of PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(viewerParsed.budgetHealth, key)).toBe(false);
    }
    expect(JSON.stringify(viewerExecRes.body)).not.toContain('8500000');

    // 4) AI-off mode still returns clean deterministic summary for both audiences.
    const offClientRes = await rpc(
      'projects/weeklyStatus',
      owner,
      { projectId, language: 'vi', audience: 'client' },
      { app: 'off' },
    );
    expect(offClientRes.status).toBe(200);
    const offClientParsed = zProjectWeeklyStatus.parse(offClientRes.body);
    expect(offClientParsed.ai).toBe('off');
    expect(offClientParsed.sentences).toEqual([]);
    expect(offClientParsed.deterministicSummary).toContain('45%');
    expect(offClientParsed.deterministicSummary).not.toContain('8.500.000');

    // 5) projects.portal.status_draft_source exposes safe budget % & hours ONLY, zero internal cost/margin fields.
    const portalSource = await rt.query<ProjectPortalStatusDraftSource>(
      'projects.portal.status_draft_source',
      { portalLinkId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(portalSource.budgetHealth).toEqual({
      burnPct: '45.0',
      hoursBurnPct: '25.0',
      budgetHours: '40.00',
      hoursUsed: '10.00',
      status: 'healthy',
    });
    const portalSourceJson = JSON.stringify(portalSource);
    for (const forbidden of [...PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS, '8500000', '6500000', '2000000', '1500000']) {
      expect(portalSourceJson).not.toContain(forbidden);
    }

    // 6) Human-approved Portal Update draft save saves as status='draft' (never auto-publishes) with client-safe summary.
    const savedDraft = await rt.execute<ProjectPortalUpdateMutateResult>(
      'projects.portal.update.save_draft',
      {
        portalLinkId,
        title: 'Báo cáo tuần khách hàng: Chiến dịch Ra mắt W25',
        bodyMd: offClientParsed.deterministicSummary!,
        aiAssisted: false,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(savedDraft.update.status).toBe('draft');
    expect(savedDraft.update.publishedAt).toBeNull();
    expect(savedDraft.update.bodyMd).toContain('45%');
    expect(savedDraft.update.bodyMd).not.toContain('8.500.000');

    // 7) Unpriced budgeted project (hasBudget: true, hasCostData: false) never reports fabricated 0 VND cost or 100% margin.
    const unpricedProj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Dự án Chưa Giá Vốn W25',
        billingMode: 'fixed_fee',
        budgetAmount: '15000000',
        budgetCurrency: 'VND',
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const unpricedRes = await rpc(
      'projects/weeklyStatus',
      owner,
      { projectId: unpricedProj.projectId, language: 'vi', audience: 'executive' },
      { app: 'off' },
    );
    expect(unpricedRes.status).toBe(200);
    const unpricedParsed = zProjectWeeklyStatus.parse(unpricedRes.body);
    expect(unpricedParsed.budgetHealth?.hasBudget).toBe(true);
    for (const key of PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(unpricedParsed.budgetHealth, key)).toBe(false);
    }
    expect(unpricedParsed.deterministicSummary).not.toContain('100%');
    expect(unpricedParsed.deterministicSummary).not.toContain('biên lợi nhuận');
  });
});
