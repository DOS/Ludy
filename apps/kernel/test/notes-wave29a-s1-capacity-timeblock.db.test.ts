// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29A Slice 1 (#9782, Epic #9780): PostgreSQL 17 integration tests for multi-day capacity engine,
// free windows, atomic batch timeblocking (notes.todo.timeblock_batch), and internal weekly Vy inputs
// (notes.vy.week_plan_inputs). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  addTodoLocalDays,
  isVietnamHoliday,
  vietnamHolidays,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type MyWorkWeekCapacityResult,
  type Todo,
  type TodoTimeblockBatchResult,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const suite = ADMIN ? describe : describe.skip;

function nextWorkweekMonday(): string {
  // Find a Monday whose Mon..Wed have no Vietnam public holidays so capacity math tests stay deterministic.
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

suite('Wave 29A Slice 1 (#9782): multi-day capacity engine & atomic batch timeblock on PostgreSQL', () => {
  const dbName = `ludy_test_wave29a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const mkUser = (name: string) =>
      upsertIdentity(createDb(pools[0] as pg.Pool), {
        issuer: 'wave29a-s1',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@wave29a.test`,
        name: `User ${name}`,
      });
    const owner = await mkUser('owner');
    const alice = await mkUser('alice');
    const bob = await mkUser('bob');
    const viewer = await mkUser('viewer');
    const { orgId } = await createOrg(app, asUser(owner), `Wave29A Org ${tag}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, alice, bob, viewer],
      ),
    );
    const aliceSeatId = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, status)
         VALUES ($1, 'Alice Seat', 'kernel', 'staff', $2, 'active') RETURNING id`,
        [orgId, alice],
      );
      return res.rows[0]!.id;
    });
    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, owner, alice, bob, viewer, aliceSeatId, exec, query };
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    app = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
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

  it('atomically batch timeblocks todos in Lock DAG order, handles revision/trash/done conflicts in skipped, enforces isolation and title = null', async () => {
    const o = await setupOrg();
    const mon = nextWorkweekMonday();
    const tue = addTodoLocalDays(mon, 1);

    const t1 = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Bi mat Luong Q4' });
    const t2 = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Chot hop dong VIP' });
    const tStale = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec cu revision' });
    const tDone = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec da xong' });
    const tTrashed = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec trong thung rac' });
    const bobTodo = await o.exec<TodoWritten>(o.bob, 'notes.todo.create', { title: 'Viec rieng cua Bob' });

    // Advance tStale to revision 2, complete tDone, trash tTrashed.
    await o.exec(o.alice, 'notes.todo.update', {
      todoId: tStale.todoId,
      revision: 1,
      title: 'Viec da sua',
      details: '',
      checklist: [],
      dueOn: null,
      dueTime: null,
      timeZone: VN,
    });
    await o.exec(o.alice, 'notes.todo.complete', { todoId: tDone.todoId });
    await o.exec(o.alice, 'notes.todo.delete', { todoId: tTrashed.todoId });

    // Pass t2 and t1 in reverse UUID order to verify Lock DAG sorting handles unsorted batches cleanly.
    const sortedPair = [t1.todoId, t2.todoId].sort();
    const reverseHigh = sortedPair[1]!;
    const reverseLow = sortedPair[0]!;
    const missingId = randomUUID();

    const batch1 = await o.exec<TodoTimeblockBatchResult>(o.alice, 'notes.todo.timeblock_batch', {
      items: [
        { todoId: reverseHigh, revision: 1, dueOn: mon, dueTime: '09:00', durationMinutes: 60, timeZone: VN },
        { todoId: reverseLow, revision: 1, dueOn: mon, dueTime: '10:30', durationMinutes: 45, timeZone: VN },
        { todoId: tStale.todoId, revision: 1, dueOn: mon, dueTime: '13:30', durationMinutes: 30, timeZone: VN },
        { todoId: tDone.todoId, dueOn: mon, dueTime: '14:00', durationMinutes: 30, timeZone: VN },
        { todoId: tTrashed.todoId, dueOn: mon, dueTime: '14:30', durationMinutes: 30, timeZone: VN },
        { todoId: bobTodo.todoId, dueOn: mon, dueTime: '15:00', durationMinutes: 30, timeZone: VN },
        { todoId: missingId, dueOn: mon, dueTime: '15:30', durationMinutes: 30, timeZone: VN },
      ],
    });

    expect(batch1.applied).toHaveLength(2);
    expect(batch1.createdFocusTodos).toEqual([]);
    expect(batch1.skipped).toEqual([
      { id: tStale.todoId, code: 'REVISION_CONFLICT' },
      { id: tDone.todoId, code: 'NOT_OPEN' },
      { id: tTrashed.todoId, code: 'IN_TRASH' },
      { id: bobTodo.todoId, code: 'NOT_FOUND' },
      { id: missingId, code: 'NOT_FOUND' },
    ]);

    const firstEventId = batch1.applied.find((a) => a.todoId === reverseHigh)!.calendarEventId;
    const secondEventId = batch1.applied.find((a) => a.todoId === reverseLow)!.calendarEventId;

    // Verify calendar_event rows in PG have kind = 'todo' and title === null (ADR-0037).
    const evRows = await admin((c) =>
      c.query<{ id: string; kind: string; title: string | null; status: string }>(
        'SELECT id, kind, title, status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
        [o.orgId, [firstEventId, secondEventId]],
      ),
    );
    expect(evRows.rows).toHaveLength(2);
    for (const ev of evRows.rows) {
      expect(ev.kind).toBe('todo');
      expect(ev.title).toBeNull();
      expect(ev.status).toBe('active');
    }

    // Re-timeblocking in batch reuses existing calendar_event rows without leaking duplicates.
    const batch2 = await o.exec<TodoTimeblockBatchResult>(o.alice, 'notes.todo.timeblock_batch', {
      items: [
        { todoId: reverseHigh, revision: 2, dueOn: tue, dueTime: '08:30', durationMinutes: 90, timeZone: VN },
        { todoId: reverseLow, revision: 2, dueOn: tue, dueTime: '10:30', durationMinutes: 60, timeZone: VN },
      ],
    });
    expect(batch2.applied.find((a) => a.todoId === reverseHigh)).toMatchObject({
      revision: 3,
      calendarEventId: firstEventId,
      dueOn: tue,
      dueTime: '08:30',
      durationMinutes: 90,
    });
    expect(batch2.applied.find((a) => a.todoId === reverseLow)).toMatchObject({
      revision: 3,
      calendarEventId: secondEventId,
      dueOn: tue,
      dueTime: '10:30',
      durationMinutes: 60,
    });

    // Cross-member isolation: Bob and Owner cannot timeblock Alice's todos; Viewer is forbidden.
    for (const actorId of [o.bob, o.owner]) {
      const attempt = await o.exec<TodoTimeblockBatchResult>(actorId, 'notes.todo.timeblock_batch', {
        items: [{ todoId: t1.todoId, dueOn: mon, dueTime: '08:00', durationMinutes: 30, timeZone: VN }],
      });
      expect(attempt.applied).toEqual([]);
      expect(attempt.skipped).toEqual([{ id: t1.todoId, code: 'NOT_FOUND' }]);
    }
    await expect(
      o.exec(o.viewer, 'notes.todo.timeblock_batch', {
        items: [{ todoId: t1.todoId, dueOn: mon, dueTime: '08:00', durationMinutes: 30, timeZone: VN }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Audit rows never leak PII text; successful batch rows record counts/ids only.
    const auditRows = await admin((c) =>
      c.query<{ outcome: string; detail: Record<string, unknown> }>(
        "SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.todo.timeblock_batch'",
        [o.orgId],
      ),
    );
    const okAuditRows = auditRows.rows.filter((r) => r.outcome === 'ok');
    expect(okAuditRows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      const text = JSON.stringify(row.detail);
      expect(text).not.toContain('Bi mat Luong Q4');
      expect(text).not.toContain('Chot hop dong VIP');
    }
    for (const row of okAuditRows) {
      expect(row.detail).toHaveProperty('appliedCount');
      expect(row.detail).toHaveProperty('skippedCount');
    }
  });

  it('creates private taskFocusBlocks only for caller-visible tasks under RLS and strips PII/taskId from audit', async () => {
    const o = await setupOrg();
    const mon = nextWorkweekMonday();

    // Create a visible org task and a private project task that Alice cannot read.
    const { taskId: visibleTaskId } = await o.exec<{ taskId: string }>(o.owner, 'kernel.task.create', {
      title: 'Hoan thien tai lieu du an',
      assigneePositionId: o.aliceSeatId,
    });
    const { projectId: privateProjId } = await o.exec<{ projectId: string }>(o.owner, 'projects.project.create', {
      name: 'Du an Bi mat Owner',
      visibility: 'private',
    });
    const { taskId: hiddenPrivateTaskId } = await o.exec<{ taskId: string }>(o.owner, 'projects.task.create', {
      projectId: privateProjId,
      title: 'Nhiem vu noi bo rieng',
      assigneePositionId: null,
    });
    const missingTaskId = randomUUID();

    const secretFocusTitle = 'Tap trung viet bao cao bi mat 123';
    const res = await o.exec<TodoTimeblockBatchResult>(o.alice, 'notes.todo.timeblock_batch', {
      taskFocusBlocks: [
        {
          taskId: visibleTaskId,
          title: secretFocusTitle,
          dueOn: mon,
          dueTime: '09:00',
          durationMinutes: 90,
          timeZone: VN,
        },
        {
          taskId: hiddenPrivateTaskId,
          title: 'Khong duoc tao',
          dueOn: mon,
          dueTime: '11:00',
          durationMinutes: 60,
          timeZone: VN,
        },
        {
          taskId: missingTaskId,
          title: 'Khong ton tai',
          dueOn: mon,
          dueTime: '14:00',
          durationMinutes: 30,
          timeZone: VN,
        },
      ],
    });

    expect(res.applied).toEqual([]);
    expect(res.createdFocusTodos).toHaveLength(1);
    expect(res.createdFocusTodos[0]).toMatchObject({
      taskId: visibleTaskId,
      revision: 1,
      dueOn: mon,
      dueTime: '09:00',
      durationMinutes: 90,
      timeZone: VN,
    });
    expect(res.skipped).toEqual([
      { id: hiddenPrivateTaskId, code: 'TASK_NOT_FOUND' },
      { id: missingTaskId, code: 'TASK_NOT_FOUND' },
    ]);

    const focusTodoId = res.createdFocusTodos[0]!.todoId;
    const focusEventId = res.createdFocusTodos[0]!.calendarEventId;

    // Alice reads her private focus todo; Owner and Bob cannot read it (ADR-0037).
    const aliceTodo = await o.query<Todo>(o.alice, 'notes.todo.get', { todoId: focusTodoId });
    expect(aliceTodo).toMatchObject({
      id: focusTodoId,
      title: secretFocusTitle,
      taskId: visibleTaskId,
      calendarEventId: focusEventId,
      durationMinutes: 90,
      status: 'open',
    });
    for (const actorId of [o.owner, o.bob]) {
      await expect(o.query(actorId, 'notes.todo.get', { todoId: focusTodoId })).rejects.toMatchObject({
        code: 'TODO_NOT_FOUND',
        status: 404,
      });
    }

    // Calendar event is strictly title === null, kind === 'todo', and no orphan events were left for skipped blocks.
    const evRows = await admin((c) =>
      c.query<{ id: string; kind: string; title: string | null }>(
        'SELECT id, kind, title FROM ludy_kernel.calendar_event WHERE org_id = $1 AND user_id = $2',
        [o.orgId, o.alice],
      ),
    );
    expect(evRows.rows).toEqual([{ id: focusEventId, kind: 'todo', title: null }]);

    // Audit row carries counts/ids only, zero PII text, and does not expose linked taskIds.
    const auditRows = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.todo.timeblock_batch'",
        [o.orgId],
      ),
    );
    const serialized = JSON.stringify(auditRows.rows[0]?.detail ?? {});
    expect(serialized).not.toContain(secretFocusTitle);
    expect(serialized).not.toContain(visibleTaskId);
    expect(serialized).not.toContain(hiddenPrivateTaskId);
  });

  it('computes notes.todo.week_capacity with VN holiday 0-capacity, external busy subtraction, overload math, and notes.vy.week_plan_inputs', async () => {
    const o = await setupOrg();
    const mon = nextWorkweekMonday();
    const tue = addTodoLocalDays(mon, 1);
    const holiday = nextWeekdayVietnamHoliday();

    // Save Alice's working hours: Mon-Fri 08:00-12:00 (240m/day) so overload math is easy to assert.
    await o.exec(o.alice, 'kernel.calendar.hours.save', {
      timeZone: VN,
      windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 8 * 60, end: 12 * 60 })),
    });

    // External meeting on Monday 08:30-09:30 (60m inside working hours) + after-hours manual event 18:00-19:00 (ignored).
    await o.exec(o.alice, 'kernel.calendar.event.add', {
      startsAt: new Date(zonedInstant(VN, mon, 8 * 60 + 30)).toISOString(),
      endsAt: new Date(zonedInstant(VN, mon, 9 * 60 + 30)).toISOString(),
      timeZone: VN,
      title: 'Hop khach hang',
      kind: 'manual',
    });
    await o.exec(o.alice, 'kernel.calendar.event.add', {
      startsAt: new Date(zonedInstant(VN, mon, 18 * 60)).toISOString(),
      endsAt: new Date(zonedInstant(VN, mon, 19 * 60)).toISOString(),
      timeZone: VN,
      title: 'An toi',
      kind: 'manual',
    });

    // External meeting on Tuesday 08:00-10:00 (120m), plus two 90m timeblocked todos on Tuesday (180m) -> 300/240 = 125% overloaded!
    await o.exec(o.alice, 'kernel.calendar.event.add', {
      startsAt: new Date(zonedInstant(VN, tue, 8 * 60)).toISOString(),
      endsAt: new Date(zonedInstant(VN, tue, 10 * 60)).toISOString(),
      timeZone: VN,
      title: 'Hop sprint',
      kind: 'manual',
    });

    const a1 = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec Mon 60p' });
    const a2 = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec Tue 1' });
    const a3 = await o.exec<TodoWritten>(o.alice, 'notes.todo.create', { title: 'Viec Tue 2' });

    await o.exec<TodoTimeblockBatchResult>(o.alice, 'notes.todo.timeblock_batch', {
      items: [
        { todoId: a1.todoId, dueOn: mon, dueTime: '10:00', durationMinutes: 60, timeZone: VN },
        { todoId: a2.todoId, dueOn: tue, dueTime: '10:00', durationMinutes: 90, timeZone: VN },
        { todoId: a3.todoId, dueOn: tue, dueTime: '10:30', durationMinutes: 90, timeZone: VN },
      ],
    });

    const cap = await o.query<MyWorkWeekCapacityResult>(o.alice, 'notes.todo.week_capacity', {
      fromDay: mon,
      days: 2,
      timeZone: VN,
      skipVietnamHolidays: true,
    });
    expect(cap.workingHoursSaved).toBe(true);
    expect(cap.days[0]).toMatchObject({
      day: mon,
      holidayName: null,
      workingMinutes: 240,
      externalBusyMinutes: 60,
      plannedTodoMinutes: 60,
      availableFocusMinutes: 120,
      utilizationPct: 50,
      status: 'balanced',
    });
    expect(cap.days[0]?.freeWindows).toEqual([
      { startMinute: 480, endMinute: 510, startTime: '08:00', endTime: '08:30', minutes: 30 },
      { startMinute: 570, endMinute: 600, startTime: '09:30', endTime: '10:00', minutes: 30 },
      { startMinute: 660, endMinute: 720, startTime: '11:00', endTime: '12:00', minutes: 60 },
    ]);

    expect(cap.days[1]).toMatchObject({
      day: tue,
      workingMinutes: 240,
      externalBusyMinutes: 120,
      plannedTodoMinutes: 180,
      availableFocusMinutes: 0,
      utilizationPct: 125,
      status: 'overloaded',
    });
    expect(cap.totals.overloadedDays).toBe(1);

    // VN public holiday yields 0-capacity off_day when skipVietnamHolidays: true, normal capacity when false.
    const holidayCap = await o.query<MyWorkWeekCapacityResult>(o.alice, 'notes.todo.week_capacity', {
      fromDay: holiday.date,
      days: 1,
      timeZone: VN,
      skipVietnamHolidays: true,
    });
    expect(holidayCap.days[0]).toMatchObject({
      day: holiday.date,
      holidayName: holiday.name,
      workingMinutes: 0,
      externalBusyMinutes: 0,
      availableFocusMinutes: 0,
      utilizationPct: 0,
      status: 'off_day',
      freeWindows: [],
    });

    // Viewer can read own week_capacity (ALL_MEMBERS) and sees none of Alice's events/todos.
    const viewerCap = await o.query<MyWorkWeekCapacityResult>(o.viewer, 'notes.todo.week_capacity', {
      fromDay: mon,
      days: 2,
      timeZone: VN,
    });
    expect(viewerCap.days[0]?.externalBusyMinutes).toBe(0);
    expect(viewerCap.days[0]?.plannedTodoMinutes).toBe(0);

    // notes.vy.week_plan_inputs: WRITERS only, includes assigned team tasks + dynamic project metadata.
    await expect(
      o.query(o.viewer, 'notes.vy.week_plan_inputs', { fromDay: mon, days: 5, timeZone: VN }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const { projectId } = await o.exec<{ projectId: string }>(o.owner, 'projects.project.create', {
      name: 'Du an Wave 29A',
    });
    const { taskId: assignedTaskId } = await o.exec<{ taskId: string }>(o.owner, 'projects.task.create', {
      projectId,
      title: 'Kiem thu nang luc tuan',
      assigneePositionId: o.aliceSeatId,
    });

    const vyInputs = await o.query<{
      projectsAvailable: boolean;
      capacity: MyWorkWeekCapacityResult;
      todos: Array<{ id: string }>;
      tasks: Array<{ id: string; projectId: string | null; projectName: string | null; hasFocusBlock: boolean }>;
    }>(o.alice, 'notes.vy.week_plan_inputs', { fromDay: mon, days: 2, timeZone: VN });
    expect(vyInputs.projectsAvailable).toBe(true);
    expect(vyInputs.capacity.days).toHaveLength(2);
    expect(vyInputs.todos.length).toBeGreaterThanOrEqual(3);
    expect(vyInputs.tasks.find((t) => t.id === assignedTaskId)).toMatchObject({
      id: assignedTaskId,
      projectId,
      projectName: 'Du an Wave 29A',
      hasFocusBlock: false,
    });

    // Add a focus block for assignedTaskId -> hasFocusBlock flips to true.
    await o.exec<TodoTimeblockBatchResult>(o.alice, 'notes.todo.timeblock_batch', {
      taskFocusBlocks: [
        { taskId: assignedTaskId, title: 'Focus kiem thu', dueOn: mon, dueTime: '11:00', durationMinutes: 30, timeZone: VN },
      ],
    });
    const vyInputsAfter = await o.query<{
      tasks: Array<{ id: string; hasFocusBlock: boolean }>;
    }>(o.alice, 'notes.vy.week_plan_inputs', { fromDay: mon, days: 2, timeZone: VN });
    expect(vyInputsAfter.tasks.find((t) => t.id === assignedTaskId)?.hasFocusBlock).toBe(true);

    // Turning off projects module degrades gracefully without static import coupling (including with 0 assigned tasks).
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'projects', enabled: false });
    const vyNoProjects = await o.query<{
      projectsAvailable: boolean;
      tasks: Array<{ id: string; projectId: string | null; projectName: string | null }>;
    }>(o.alice, 'notes.vy.week_plan_inputs', { fromDay: mon, days: 2, timeZone: VN });
    expect(vyNoProjects.projectsAvailable).toBe(false);
    expect(vyNoProjects.tasks.find((t) => t.id === assignedTaskId)).toMatchObject({
      id: assignedTaskId,
      projectId: null,
      projectName: null,
    });
    const bobNoProjects = await o.query<{ projectsAvailable: boolean; tasks: unknown[] }>(
      o.bob,
      'notes.vy.week_plan_inputs',
      { fromDay: mon, days: 2, timeZone: VN },
    );
    expect(bobNoProjects.tasks).toEqual([]);
    expect(bobNoProjects.projectsAvailable).toBe(false);
  });
});
