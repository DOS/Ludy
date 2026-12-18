// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 29A Slice 3 (#9784, Epic #9780):
// runNotesWeeklyFocusPlan: metered @Vy Weekly Focus Planner with 100% deterministic AI-off fallback,
// budget fallback, counts-only member_vy_result (zero PII/titles), TOCTOU re-verification, strict ADR-0037
// member privacy, extension route closure, and end-to-end atomic notes.todo.timeblock_batch apply.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  addTodoLocalDays,
  isVietnamHoliday,
  vietnamHolidays,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type TodoTimeblockBatchResult,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesWeeklyFocusPlan, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const SECRET_TITLE = 'Bi mat noi bo: dam phan gia hop dong 88 ty voi khach Y';

function nextCleanWorkweekMonday(): string {
  let date = zonedDate(VN, Date.now() + 7 * DAY_MS);
  for (let i = 0; i < 180; i += 1) {
    if (
      weekdayOf(date) === 1 &&
      !isVietnamHoliday(date) &&
      !isVietnamHoliday(addTodoLocalDays(date, 1)) &&
      !isVietnamHoliday(addTodoLocalDays(date, 2))
    ) {
      return date;
    }
    date = addTodoLocalDays(date, 1);
  }
  return date;
}

function nextWeekdayVietnamHoliday(): { date: string; name: string } {
  const year = Number(zonedDate(VN, Date.now()).slice(0, 4));
  const candidates = [...vietnamHolidays(year), ...vietnamHolidays(year + 1)];
  const found = candidates.find((h) => weekdayOf(h.date) <= 5);
  return found ?? { date: `${year}-04-30`, name: 'Ngày Giải phóng miền Nam' };
}

suite('Wave 29A Slice 3 notes.weeklyFocusPlan PG17 integration (#9784)', () => {
  const dbName = `ludy_test_weekly_focus_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let app: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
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
        issuer: 'weekly-focus-test',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: `User ${name}`,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const carol = await makePerson('carol');
    const viewer = await makePerson('viewer');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Weekly Focus Org ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, alice.userId, carol.userId, viewer.userId],
    );

    const aliceSeatId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, status)
         VALUES ($1, 'Alice Seat', 'kernel', 'staff', $2, 'active') RETURNING id`,
        [orgId, alice.userId],
      )
    )[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, alice, carol, viewer, aliceSeatId, exec };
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
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.example.com' }), ...notesQueries, ...projectsQueries],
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

  it('supports deterministic AI-off & budget fallback, metered counts-only storage, TOCTOU re-verification, privacy, and atomic batch apply', async () => {
    const { orgId, owner, alice, carol, viewer, aliceSeatId, exec } = await setupOrg();
    const mon = nextCleanWorkweekMonday();
    const tue = addTodoLocalDays(mon, 1);
    const yesterday = addTodoLocalDays(zonedDate(VN, Date.now()), -1);

    // Seed Alice's private to-dos + assigned project team task + Carol's private to-do.
    const t1 = await exec<TodoWritten>(alice.userId, 'notes.todo.create', {
      title: SECRET_TITLE,
      priority: 1,
      dueOn: yesterday,
      timeZone: VN,
    });
    const t2 = await exec<TodoWritten>(alice.userId, 'notes.todo.create', {
      title: 'Kiem tra ho so khach hang B',
      priority: 2,
      dueOn: tue,
      timeZone: VN,
    });
    const tToDeleteMidRun = await exec<TodoWritten>(alice.userId, 'notes.todo.create', {
      title: 'Viec se bi xoa giua luot chay',
      priority: 2,
      dueOn: mon,
      timeZone: VN,
    });
    const proj = await exec<{ projectId: string }>(owner.userId, 'projects.project.create', {
      name: 'Trien khai ERP',
    });
    const taskRes = await exec<{ taskId: string }>(owner.userId, 'projects.task.create', {
      projectId: proj.projectId,
      title: 'Hoan thien quy trinh kho',
      assigneePositionId: aliceSeatId,
      due: new Date(zonedInstant(VN, tue, 17 * 60)).toISOString(),
    });
    await exec<TodoWritten>(carol.userId, 'notes.todo.create', {
      title: 'Bi mat cua Carol khong duoc lo',
      priority: 1,
      dueOn: mon,
      timeZone: VN,
    });

    // 1. Viewer is forbidden (WRITERS only).
    await expect(
      runNotesWeeklyFocusPlan(makeDeps(null), orgId, asUser(viewer.userId), {
        startDay: mon,
        days: 5,
        timeZone: VN,
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Deterministic AI-off fallback (model === null) works 100% and never leaks Carol's todos.
    const offRes = await runNotesWeeklyFocusPlan(makeDeps(null), orgId, asUser(alice.userId), {
      startDay: mon,
      days: 5,
      timeZone: VN,
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(false);
    expect(offRes.runId).toBeNull();
    expect(offRes.days).toHaveLength(5);
    expect(offRes.blocks.some((b) => b.kind === 'todo' && b.id === t1.todoId)).toBe(true);
    expect(offRes.blocks.some((b) => b.kind === 'task' && b.id === taskRes.taskId && b.projectName === 'Trien khai ERP')).toBe(true);
    // t1 is placed in blocks so it is not duplicated in reschedules.
    expect(offRes.reschedules.some((r) => r.todoId === t1.todoId)).toBe(false);
    expect(JSON.stringify(offRes)).not.toContain('Carol');

    // Carol and Owner never see Alice's SECRET_TITLE.
    const carolOff = await runNotesWeeklyFocusPlan(makeDeps(null), orgId, asUser(carol.userId), {
      startDay: mon,
      days: 5,
      timeZone: VN,
      language: 'vi',
    });
    expect(JSON.stringify(carolOff)).not.toContain(SECRET_TITLE);
    const ownerOff = await runNotesWeeklyFocusPlan(makeDeps(null), orgId, asUser(owner.userId), {
      startDay: mon,
      days: 5,
      timeZone: VN,
      language: 'vi',
    });
    expect(JSON.stringify(ownerOff)).not.toContain(SECRET_TITLE);

    // 3. Vietnam holiday skipping in deterministic mode.
    const holiday = nextWeekdayVietnamHoliday();
    const holidayRes = await runNotesWeeklyFocusPlan(makeDeps(null), orgId, asUser(alice.userId), {
      startDay: holiday.date,
      days: 3,
      timeZone: VN,
      language: 'vi',
      skipVietnamHolidays: true,
    });
    expect(holidayRes.blocks.some((b) => b.day === holiday.date)).toBe(false);

    // 4. Budget-exhausted meter falls back deterministically with ai: 'budget'.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('monthly cap reached');
      },
      record: async () => {},
    };
    const budgetModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('monthly cap reached');
      }),
    };
    const budgetRes = await runNotesWeeklyFocusPlan(makeDeps(budgetModel, exhaustedMeter), orgId, asUser(alice.userId), {
      startDay: mon,
      days: 5,
      timeZone: VN,
      language: 'vi',
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.runId).toBeNull();
    expect(budgetRes.blocks.length).toBeGreaterThan(0);

    // 5. Metered Vy run + TOCTOU re-verification + counts-only member_vy_result (zero PII/titles).
    const toctouModel: ModelPort = {
      generate: vi.fn(async () => {
        // Simulate concurrent mid-run mutations BEFORE model finishes:
        // (a) Alice deletes tToDeleteMidRun
        await exec(alice.userId, 'notes.todo.delete', { todoId: tToDeleteMidRun.todoId });
        // (b) A calendar event is added on mon 10:00..11:00, invalidating a proposed 10:00..11:00 block for t2!
        await exec(alice.userId, 'kernel.calendar.event.add', {
          title: 'Hop dot xuat',
          kind: 'manual',
          startsAt: new Date(zonedInstant(VN, mon, 10 * 60)).toISOString(),
          endsAt: new Date(zonedInstant(VN, mon, 11 * 60)).toISOString(),
          timeZone: VN,
        });
        return {
          text: JSON.stringify({
            summary: 'Đã xếp khung giờ tập trung cho tuần mới.',
            blocks: [
              // Valid slot on mon 08:30..09:30
              { kind: 'todo', id: t1.todoId, day: mon, startTime: '08:30', durationMinutes: 60, reason: 'Ưu tiên việc quá hạn.' },
              // Deleted mid-run -> MUST BE DROPPED BY TOCTOU
              { kind: 'todo', id: tToDeleteMidRun.todoId, day: tue, startTime: '09:00', durationMinutes: 30, reason: 'Đã bị xóa.' },
              // Window vanished mid-run (mon 10:00..11:00 now occupied by meeting) -> MUST BE DROPPED BY TOCTOU
              { kind: 'todo', id: t2.todoId, day: mon, startTime: '10:00', durationMinutes: 60, reason: 'Trùng họp đột xuất.' },
              // Valid team task slot on tue 10:00..11:00
              { kind: 'task', id: taskRes.taskId, day: tue, startTime: '10:00', durationMinutes: 60, reason: 'Dành 1 giờ cho việc nhóm.' },
            ],
            reschedules: [
              { todoId: t1.todoId, dueOn: mon, reason: 'Đồng bộ với khung giờ thứ Hai.' },
            ],
          }),
          usage: { inputTokens: 320, outputTokens: 140 },
        };
      }),
    };

    const vyRes = await runNotesWeeklyFocusPlan(makeDeps(toctouModel), orgId, asUser(alice.userId), {
      startDay: mon,
      days: 5,
      timeZone: VN,
      language: 'vi',
    });
    expect(vyRes.ai).toBe('vy');
    expect(vyRes.tainted).toBe(true);
    expect(vyRes.runId).toBeTruthy();
    // Only t1 (mon 08:30) and taskRes (tue 10:00) survive TOCTOU; tToDeleteMidRun and t2 were dropped!
    expect(vyRes.blocks.map((b) => `${b.kind}:${b.id}`)).toEqual([`todo:${t1.todoId}`, `task:${taskRes.taskId}`]);
    expect(vyRes.dropped).toBe(2);

    // Verify member_vy_result stores counts-only JSON with ZERO PII or titles.
    const storedRows = await sqlAdmin<{ body: string | null }>(
      `SELECT body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND run_id = $2`,
      [orgId, vyRes.runId],
    );
    expect(storedRows).toHaveLength(1);
    const storedBody = storedRows[0]!.body ?? '';
    expect(storedBody).not.toContain(SECRET_TITLE);
    expect(storedBody).not.toContain('Hoan thien quy trinh kho');
    expect(storedBody).not.toContain('Trien khai ERP');
    const parsedCounts = JSON.parse(storedBody) as { v: number; days: number; blocks: number; taskBlocks: number; reschedules: number; dropped: number };
    expect(parsedCounts).toEqual({
      v: 1,
      days: 5,
      blocks: 2,
      taskBlocks: 1,
      reschedules: 0,
      dropped: 2,
    });

    // 6. End-to-end atomic batch apply via notes.todo.timeblock_batch succeeds cleanly.
    const batchRes = await exec<TodoTimeblockBatchResult>(alice.userId, 'notes.todo.timeblock_batch', {
      items: vyRes.blocks
        .filter((b) => b.kind === 'todo')
        .map((b) => ({
          todoId: b.id,
          ...(b.revision !== null ? { revision: b.revision } : {}),
          dueOn: b.day,
          dueTime: b.startTime,
          durationMinutes: b.durationMinutes,
          timeZone: VN,
        })),
      taskFocusBlocks: vyRes.blocks
        .filter((b) => b.kind === 'task')
        .map((b) => ({
          taskId: b.id,
          title: b.title,
          dueOn: b.day,
          dueTime: b.startTime,
          durationMinutes: b.durationMinutes,
          timeZone: VN,
        })),
    });
    expect(batchRes.applied).toHaveLength(1);
    expect(batchRes.createdFocusTodos).toHaveLength(1);
    expect(batchRes.skipped).toEqual([]);

    // 7. Extension route closure: weeklyFocusPlan is never on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('weeklyFocusPlan'))).toBe(false);
  });
});
