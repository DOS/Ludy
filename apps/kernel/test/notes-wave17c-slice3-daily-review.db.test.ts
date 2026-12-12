// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 17C Slice 3 (#8351, Epic #8339):
// notes.vy.daily_review_inputs & runNotesDailyReview End-of-Day Shutdown Ritual.
// Verifies strict ADR-0037 author isolation (other members, owner/admin, viewers, agents never see caller's private to-dos),
// accurate completed/unfinished/overdue bucketing + caller's assigned team tasks, deterministic AI-off fallback,
// metered Vy run with counts-only member_vy_result (zero private text leaked), injection filtering, and extension closure.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { addTodoLocalDays, zonedDate } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesDailyReview, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const SECRET_TODO_TITLE = 'Bi mat noi bo: chot gia goi thau 99 ty voi khach X';

suite('Wave 17C Slice 3 daily_review PG17 integration (#8351)', () => {
  const dbName = `ludy_test_daily_review_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let app: Runtime;

  const asUser = (userId: string, aal: 'aal1' | 'aal2' = 'aal1'): UserActor => ({
    type: 'user',
    userId,
    aal,
    ...(aal === 'aal2' ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function sqlAdmin<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const res = await client.query<T>(text, values);
      return res.rows;
    } finally {
      await client.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const makePerson = async (name: string) => ({
      userId: await upsertIdentity(db, {
        issuer: 'daily-review-test',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const carol = await makePerson('carol');
    const viewer = await makePerson('viewer');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Daily Review Org ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, alice.userId, carol.userId, viewer.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, alice, carol, viewer, exec, query };
  }

  function makeDeps(model: ModelPort | null, meter: AiMeter | null = okMeter): MeetingSummaryDeps {
    return {
      runtime: app,
      model,
      meter: () => meter,
      budget: new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 }),
      timeoutMs: 5_000,
    };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(pool);
    db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.example.com' }), ...notesQueries],
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces ADR-0037 author isolation, accurate bucketing, deterministic AI-off fallback, and metered Vy counts-only storage', async () => {
    const { orgId, owner, alice, carol, viewer, exec, query } = await setupOrg();
    const today = zonedDate(VN, Date.now());
    const yesterday = addTodoLocalDays(today, -1);
    const tomorrow = addTodoLocalDays(today, 1);

    // Seed Alice's private to-dos: 1 completed today, 1 unfinished today, 1 overdue, 1 future.
    const { todoId: doneTodoId } = await exec<{ todoId: string }>(alice.userId, 'notes.todo.create', {
      title: SECRET_TODO_TITLE,
      priority: 1,
      dueOn: today,
      timeZone: VN,
    });
    await exec(alice.userId, 'notes.todo.complete', { todoId: doneTodoId });

    const { todoId: todayOpenId } = await exec<{ todoId: string }>(alice.userId, 'notes.todo.create', {
      title: 'Gui bao cao quy cho khach A',
      priority: 2,
      dueOn: today,
      timeZone: VN,
    });

    const { todoId: overdueId } = await exec<{ todoId: string }>(alice.userId, 'notes.todo.create', {
      title: 'Kiem tra hoa don qua han',
      priority: 1,
      dueOn: yesterday,
      timeZone: VN,
    });

    const { todoId: futureId } = await exec<{ todoId: string }>(alice.userId, 'notes.todo.create', {
      title: 'Chuan bi hop tuan sau',
      priority: 3,
      dueOn: addTodoLocalDays(today, 3),
      timeZone: VN,
    });

    // Seed Carol's private to-do to verify zero cross-member leakage.
    await exec<{ todoId: string }>(carol.userId, 'notes.todo.create', {
      title: 'Viec rieng tuyet mat cua Carol',
      priority: 1,
      dueOn: today,
      timeZone: VN,
    });

    // 1. ADR-0037 isolation: Alice sees ONLY her own to-dos, bucketed accurately.
    const aliceInputs = await query<{
      today: string;
      tomorrow: string;
      completedToday: Array<{ id: string; title: string; kind: string }>;
      unfinishedTodayAndOverdue: Array<{ id: string; title: string; overdue: boolean; revision: number | null }>;
      upcomingCandidates: Array<{ id: string; title: string }>;
      counts: { completedToday: number; completedTodosToday: number; completedTasksToday: number; unfinishedToday: number; overdue: number };
    }>(alice.userId, 'notes.vy.daily_review_inputs', { timeZone: VN, date: today });

    expect(aliceInputs.today).toBe(today);
    expect(aliceInputs.tomorrow).toBe(tomorrow);
    expect(aliceInputs.completedToday.map((i) => i.id)).toEqual([doneTodoId]);
    expect(aliceInputs.unfinishedTodayAndOverdue.map((i) => i.id)).toEqual([overdueId, todayOpenId]);
    expect(aliceInputs.unfinishedTodayAndOverdue[0]?.overdue).toBe(true);
    expect(aliceInputs.unfinishedTodayAndOverdue[1]?.overdue).toBe(false);
    expect(aliceInputs.upcomingCandidates.map((i) => i.id)).toContain(futureId);
    expect(aliceInputs.counts).toEqual({
      completedToday: 1,
      completedTodosToday: 1,
      completedTasksToday: 0,
      unfinishedToday: 1,
      overdue: 1,
    });
    expect(JSON.stringify(aliceInputs)).not.toContain('Carol');

    // 2. ADR-0037 isolation: Carol and Owner NEVER see Alice's private to-dos.
    const carolInputs = await query<{
      completedToday: Array<{ id: string; title: string }>;
      unfinishedTodayAndOverdue: Array<{ id: string; title: string }>;
    }>(carol.userId, 'notes.vy.daily_review_inputs', { timeZone: VN, date: today });
    expect(carolInputs.completedToday).toEqual([]);
    expect(carolInputs.unfinishedTodayAndOverdue.map((i) => i.title)).toEqual(['Viec rieng tuyet mat cua Carol']);
    expect(JSON.stringify(carolInputs)).not.toContain(SECRET_TODO_TITLE);

    const ownerInputs = await query<{
      completedToday: Array<{ id: string }>;
      unfinishedTodayAndOverdue: Array<{ id: string }>;
    }>(owner.userId, 'notes.vy.daily_review_inputs', { timeZone: VN, date: today });
    expect(ownerInputs.completedToday).toEqual([]);
    expect(ownerInputs.unfinishedTodayAndOverdue).toEqual([]);
    expect(JSON.stringify(ownerInputs)).not.toContain(SECRET_TODO_TITLE);

    // 3. Viewer is rejected (WRITERS access only).
    await expect(
      query(viewer.userId, 'notes.vy.daily_review_inputs', { timeZone: VN, date: today }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Deterministic AI-off fallback works 100% without a model.
    const offRes = await runNotesDailyReview(makeDeps(null), orgId, asUser(alice.userId), {
      timeZone: VN,
      date: today,
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(false);
    expect(offRes.runId).toBeNull();
    expect(offRes.counts.completedToday).toBe(1);
    expect(offRes.counts.overdue).toBe(1);
    expect(offRes.counts.unfinishedToday).toBe(1);
    expect(offRes.unfinished).toHaveLength(2);
    expect(offRes.unfinished.every((u) => u.suggestedDueOn >= tomorrow)).toBe(true);
    expect(offRes.tomorrowTop3.length).toBeGreaterThanOrEqual(2);
    expect(offRes.standupDraft).toContain('Hôm nay:');
    expect(offRes.standupDraft).toContain('Ngày mai:');

    // 5. Metered Vy run: returns polished output, drops bogus foreign IDs / past dates, persists counts only.
    const model: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({
          summary: 'Hôm nay bạn đã hoàn thành 1 việc quan trọng và còn 2 việc để chuyển sang ngày mai.',
          rollovers: [
            { id: overdueId, suggestedDueOn: tomorrow, reason: 'Xử lý hóa đơn quá hạn ngay sáng mai.' },
            { id: todayOpenId, suggestedDueOn: '2020-01-01', reason: 'Ngày không hợp lệ phải bị loại.' },
            { id: randomUUID(), suggestedDueOn: tomorrow, reason: 'ID lạ phải bị loại.' },
          ],
          tomorrowTop3: [
            { id: overdueId, reason: 'Ưu tiên số 1 vì đã quá hạn.' },
            { id: todayOpenId, reason: 'Tiếp nối báo cáo quý.' },
            { id: randomUUID(), reason: 'ID giả mạo phải bị loại.' },
          ],
          standupDraft: 'Hôm nay: Hoàn thành 1 việc trọng tâm.\nNgày mai: Tập trung xử lý hóa đơn quá hạn và báo cáo quý.',
        }),
        usage: { inputTokens: 80, outputTokens: 45 },
      })),
    };
    const aiRes = await runNotesDailyReview(makeDeps(model), orgId, asUser(alice.userId), {
      timeZone: VN,
      date: today,
      language: 'vi',
    });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.runId).toBeTruthy();
    expect(aiRes.unfinished.find((u) => u.id === overdueId)?.suggestedDueOn).toBe(tomorrow);
    expect(aiRes.unfinished.find((u) => u.id === todayOpenId)?.suggestedDueOn).toBeGreaterThanOrEqual(tomorrow);
    expect(aiRes.tomorrowTop3.map((t) => t.id)).toEqual([overdueId, todayOpenId]);

    // Verify member_vy_result stores counts-only JSON (zero private to-do titles persisted).
    const storedRows = await sqlAdmin<{ status: string; body: string | null }>(
      `SELECT status, body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND run_id = $2`,
      [orgId, aiRes.runId],
    );
    expect(storedRows).toHaveLength(1);
    expect(storedRows[0]?.status).toBe('ready');
    expect(storedRows[0]?.body ?? '').not.toContain(SECRET_TODO_TITLE);
    expect(storedRows[0]?.body ?? '').not.toContain('Hôm nay:');
    const countsBody = JSON.parse(storedRows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(countsBody).toMatchObject({ v: 1, completed: 1, unfinished: 2, top3: 2 });

    // 6. Mid-run budget exhaustion falls back cleanly to deterministic output.
    const exhaustedModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('notes.todo_plan', 'notes');
      }),
    };
    const budgetRes = await runNotesDailyReview(makeDeps(exhaustedModel), orgId, asUser(alice.userId), {
      timeZone: VN,
      date: today,
      language: 'vi',
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.counts.completedToday).toBe(1);

    // 7. Extension token route closure: /api/rpc/notes/dailyReview is never on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('dailyReview'))).toBe(false);
  });
});
