// SPDX-License-Identifier: AGPL-3.0-only
// To-do timeblocking, calendar privacy (ADR-0037), offboarding exclusion, lifecycle cleanup, and Vy free-window
// planning on PostgreSQL 17 (Wave 14A Slice 2, issue #6751). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL)
// to a superuser URL; the run makes its own database.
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
  weekdayOf,
  zonedDate,
  zonedInstant,
  type CalendarEventView,
  type MyCalendar,
  type Todo,
  type TodoCompleteResult,
  type TodoPlanFreeWindow,
  type TodoSummary,
  type TodoTimeblocked,
  type TodoUntimeblocked,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const suite = ADMIN ? describe : describe.skip;

function nextWorkday(): string {
  let date = zonedDate(VN, Date.now() + 2 * DAY_MS);
  while (weekdayOf(date) !== 1 || isVietnamHoliday(date)) {
    date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY_MS);
  }
  return date;
}

suite('personal to-do timeblocking and calendar overlay on PostgreSQL (#6751)', () => {
  const dbName = `ludy_test_todo_timeblock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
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

  async function org() {
    const tag = randomUUID().slice(0, 8);
    const user = (name: string) =>
      upsertIdentity(createDb(pools[0] as pg.Pool), {
        issuer: 'timeblock',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@timeblock.test`,
        name: null,
      });
    const owner = await user('owner');
    const adminUser = await user('admin');
    const mine = await user('mine');
    const other = await user('other');
    const viewer = await user('viewer');
    const { orgId } = await createOrg(app, asUser(owner), `Lịch việc ${tag}`);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, adminUser, mine, other, viewer],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}) => app.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) => app.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, owner, admin: adminUser, mine, other, viewer, exec, query };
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
    const runtimeFor = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      const pool = createPool({ connectionString: url.toString(), max: 4 });
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...notesCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
      });
    };
    app = runtimeFor('ludy_app', 'test-app-pw');
    worker = runtimeFor('ludy_worker', 'test-worker-pw');
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('timeblocks with opaque title: null, preserves isolation, updates calendar slots, and strips PII from audit', async () => {
    const o = await org();
    const day = nextWorkday();
    const secretTitle = 'Chốt thưởng riêng giám đốc';
    const { todoId } = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: secretTitle,
      details: 'Không được lộ ra calendar_event hoặc audit',
      tags: ['bi_mat'],
    });

    const tb = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId,
      revision: 1,
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: VN,
    });
    expect(tb).toMatchObject({ todoId, revision: 2, durationMinutes: 60 });
    expect(tb.calendarEventId).toBeTruthy();

    const full = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId });
    expect(full).toMatchObject({
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      calendarEventId: tb.calendarEventId,
      revision: 2,
    });
    const list = await o.query<TodoSummary[]>(o.mine, 'notes.todo.list', { view: 'open' });
    expect(list.find((x) => x.id === todoId)).toMatchObject({
      dueOn: day,
      dueTime: '09:00',
      durationMinutes: 60,
      calendarEventId: tb.calendarEventId,
    });

    // Re-timeblocking reuses the existing calendar_event row instead of leaking duplicates.
    const tb2 = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId,
      revision: 2,
      dueOn: day,
      dueTime: '10:00',
      durationMinutes: 30,
      timeZone: VN,
    });
    expect(tb2.calendarEventId).toBe(tb.calendarEventId);
    expect(tb2.revision).toBe(3);

    // Calendar event is strictly opaque (title IS NULL) in Postgres and rejected if title is inserted for kind = 'todo'.
    const evRows = await admin((c) =>
      c.query<{ kind: string; title: string | null; status: string }>(
        'SELECT kind, title, status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, tb.calendarEventId],
      ),
    );
    expect(evRows.rows).toEqual([{ kind: 'todo', title: null, status: 'active' }]);

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
           VALUES ($1, $2, $3, $4, $5, 'Leaked', 'todo', $2)`,
          [o.orgId, o.mine, new Date(zonedInstant(VN, day, 840)).toISOString(), new Date(zonedInstant(VN, day, 870)).toISOString(), VN],
        ),
      ),
    ).rejects.toThrow(/calendar_event_todo_no_title/);

    // Audit entries for timeblock must never contain title, details, or tags.
    const auditRows = await admin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.todo.timeblock'",
        [o.orgId],
      ),
    );
    expect(auditRows.rows.length).toBe(2);
    for (const row of auditRows.rows) {
      const text = JSON.stringify(row.detail);
      expect(text).not.toContain(secretTitle);
      expect(text).not.toContain('bi_mat');
      expect(row.detail).toHaveProperty('durationMinutes');
      expect(row.detail).toHaveProperty('calendarEventId');
    }

    // Other members / owner / admin cannot timeblock or untimeblock someone else's to-do; viewers are forbidden.
    for (const actorId of [o.other, o.owner, o.admin]) {
      await expect(
        o.exec(actorId, 'notes.todo.timeblock', { todoId, dueOn: day, dueTime: '11:00', durationMinutes: 30 }),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', status: 404 });
      await expect(o.exec(actorId, 'notes.todo.untimeblock', { todoId })).rejects.toMatchObject({
        code: 'TODO_NOT_FOUND',
        status: 404,
      });
    }
    await expect(
      o.exec(o.viewer, 'notes.todo.timeblock', { todoId, dueOn: day, dueTime: '11:00', durationMinutes: 30 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // kernel.calendar.get returns the opaque event, kernel.calendar.slots excludes 10:00-10:30, and direct event.cancel refuses kind='todo'.
    const from = new Date(zonedInstant(VN, day, 0)).toISOString();
    const to = new Date(zonedInstant(VN, addTodoLocalDays(day, 1), 0)).toISOString();
    const cal = await o.query<MyCalendar>(o.mine, 'kernel.calendar.get', { from, to });
    expect(cal.events.find((e) => e.id === tb.calendarEventId)).toMatchObject({ kind: 'todo', title: null });

    await o.exec(o.mine, 'kernel.calendar.hours.save', {
      timeZone: VN,
      windows: [{ weekday: 1, start: 480, end: 720 }],
    });

    const slots = await o.query<{ start: string; end: string }[]>(o.mine, 'kernel.calendar.slots', {
      from: new Date(zonedInstant(VN, day, 570)).toISOString(), // 09:30
      to: new Date(zonedInstant(VN, day, 660)).toISOString(), // 11:00
      durationMin: 30,
    });
    expect(slots.map((s) => s.start)).toContain(new Date(zonedInstant(VN, day, 570)).toISOString());
    expect(slots.map((s) => s.start)).not.toContain(new Date(zonedInstant(VN, day, 600)).toISOString());

    await expect(o.exec(o.mine, 'kernel.calendar.event.cancel', { eventId: tb.calendarEventId })).rejects.toMatchObject({
      code: 'CALENDAR_EVENT_IS_TODO',
      status: 409,
    });

    // Untimeblock cancels the calendar event and frees the 10:00 slot again.
    const cleared = await o.exec<TodoUntimeblocked>(o.mine, 'notes.todo.untimeblock', {
      todoId,
      revision: 3,
      clearDueTime: true,
    });
    expect(cleared).toEqual({ todoId, revision: 4, clearedDueTime: true });
    const afterUntime = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId });
    expect(afterUntime).toMatchObject({ dueOn: day, dueTime: null, durationMinutes: null, calendarEventId: null });
    const slotsAfter = await o.query<{ start: string; end: string }[]>(o.mine, 'kernel.calendar.slots', {
      from: new Date(zonedInstant(VN, day, 570)).toISOString(),
      to: new Date(zonedInstant(VN, day, 660)).toISOString(),
      durationMin: 30,
    });
    expect(slotsAfter.map((s) => s.start)).toContain(new Date(zonedInstant(VN, day, 600)).toISOString());

    // Calling untimeblock (even with clearDueTime: true) on an un-timeblocked to-do with a manual dueTime is a no-op and preserves dueTime.
    const manualTimed = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Việc hẹn giờ thủ công',
      dueOn: day,
      dueTime: '11:30',
      timeZone: VN,
    });
    const noopUntime = await o.exec<TodoUntimeblocked>(o.mine, 'notes.todo.untimeblock', {
      todoId: manualTimed.todoId,
      clearDueTime: true,
    });
    expect(noopUntime).toEqual({ todoId: manualTimed.todoId, revision: 1, clearedDueTime: false });
    const manualAfter = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: manualTimed.todoId });
    expect(manualAfter).toMatchObject({ dueOn: day, dueTime: '11:30', durationMinutes: null, calendarEventId: null });
  });

  it('excludes kind = todo from org offboarding calendar_event snapshot while preserving manual events', async () => {
    const o = await org();
    const day = nextWorkday();
    const manual = await o.exec<CalendarEventView>(o.mine, 'kernel.calendar.event.add', {
      startsAt: new Date(zonedInstant(VN, day, 480)).toISOString(),
      endsAt: new Date(zonedInstant(VN, day, 540)).toISOString(),
      timeZone: VN,
      title: 'Họp tổ chức',
      kind: 'manual',
    });
    const { todoId } = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', { title: 'Việc cá nhân bí mật' });
    const tb = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId,
      dueOn: day,
      dueTime: '14:00',
      durationMinutes: 60,
      timeZone: VN,
    });

    const exportedIds: string[] = [];
    await worker.stream(
      'kernel.org.export.snapshot',
      { table: 'kernel.calendar_event' },
      { actor: { type: 'system', component: 'org-export' }, orgId: o.orgId },
      async (batch) => {
        for (const line of (batch as { lines: string[] }).lines) {
          const parsed = JSON.parse(line) as { id: string; kind: string };
          exportedIds.push(parsed.id);
          expect(parsed.kind).not.toBe('todo');
        }
      },
    );

    expect(exportedIds).toContain(manual.id);
    expect(exportedIds).not.toContain(tb.calendarEventId);
  });

  it('cleans up linked calendar events on reschedule, update, complete (recurring), trash, and hard delete trigger', async () => {
    const o = await org();
    const day1 = nextWorkday();
    const day2 = addTodoLocalDays(day1, 1);

    // 1. Reschedule & update shift linked calendar_event; clearing due clears calendar_event.
    const t1 = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', { title: 'Việc dời lịch' });
    const tb1 = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId: t1.todoId,
      dueOn: day1,
      dueTime: '09:00',
      durationMinutes: 45,
      timeZone: VN,
    });
    await o.exec(o.mine, 'notes.todo.reschedule', { todoIds: [t1.todoId], dueOn: day2, expectedRevision: 2 });
    const evAfterResched = await admin((c) =>
      c.query<{ starts_at: Date; ends_at: Date; status: string }>(
        'SELECT starts_at, ends_at, status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, tb1.calendarEventId],
      ),
    );
    expect(evAfterResched.rows[0]?.status).toBe('active');
    expect(evAfterResched.rows[0]?.starts_at.toISOString()).toBe(new Date(zonedInstant(VN, day2, 540)).toISOString());
    expect(evAfterResched.rows[0]?.ends_at.toISOString()).toBe(new Date(zonedInstant(VN, day2, 585)).toISOString());

    await o.exec(o.mine, 'notes.todo.update', {
      todoId: t1.todoId,
      revision: 3,
      title: 'Việc dời lịch',
      details: '',
      checklist: [],
      dueOn: null,
      dueTime: null,
      timeZone: VN,
    });
    const todo1AfterClear = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: t1.todoId });
    expect(todo1AfterClear).toMatchObject({ calendarEventId: null, durationMinutes: null });
    const ev1Cancelled = await admin((c) =>
      c.query<{ status: string }>('SELECT status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [o.orgId, tb1.calendarEventId]),
    );
    expect(ev1Cancelled.rows[0]?.status).toBe('cancelled');

    // 2. Recurring complete cancels completed todo's event and spawns next occurrence with calendarEventId: null.
    const tRec = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Họp đầu tuần',
      recurrence: { freq: 'weekly', interval: 1 },
    });
    const tbRec = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId: tRec.todoId,
      dueOn: day1,
      dueTime: '08:30',
      durationMinutes: 30,
      timeZone: VN,
    });
    const comp = await o.exec<TodoCompleteResult>(o.mine, 'notes.todo.complete', { todoId: tRec.todoId });
    expect(comp.nextTodoId).toBeTruthy();
    const evRecAfterComp = await admin((c) =>
      c.query<{ status: string }>('SELECT status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [o.orgId, tbRec.calendarEventId]),
    );
    expect(evRecAfterComp.rows[0]?.status).toBe('cancelled');
    const nextTodo = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: comp.nextTodoId! });
    expect(nextTodo.calendarEventId).toBeNull();
    expect(nextTodo.durationMinutes).toBeNull();

    // 3. Soft-delete to trash cancels event; BEFORE DELETE trigger cancels any still-active event on hard delete.
    const tDel = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', { title: 'Việc xóa thẳng' });
    const tbDel = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId: tDel.todoId,
      dueOn: day1,
      dueTime: '15:00',
      durationMinutes: 60,
      timeZone: VN,
    });
    await o.exec(o.mine, 'notes.todo.delete', { todoId: tDel.todoId });
    const evDelSoft = await admin((c) =>
      c.query<{ status: string }>('SELECT status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [o.orgId, tbDel.calendarEventId]),
    );
    expect(evDelSoft.rows[0]?.status).toBe('cancelled');

    const tPurge = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', { title: 'Việc kích hoạt trigger xóa' });
    const tbPurge = await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId: tPurge.todoId,
      dueOn: day1,
      dueTime: '16:00',
      durationMinutes: 30,
      timeZone: VN,
    });
    // Hard DELETE directly on ludy_notes.todo tests the BEFORE DELETE trigger independent of soft-trash.
    await admin((c) => c.query('DELETE FROM ludy_notes.todo WHERE org_id = $1 AND id = $2', [o.orgId, tPurge.todoId]));
    const evPurge = await admin((c) =>
      c.query<{ status: string }>('SELECT status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2', [o.orgId, tbPurge.calendarEventId]),
    );
    expect(evPurge.rows[0]?.status).toBe('cancelled');
  });

  it('computes freeWindows in notes.vy.plan_inputs and rejects timeblock when notes module is off', async () => {
    const o = await org();
    const day = nextWorkday();

    // Save custom hours 08:00-12:00 on Monday, plus a 09:00-10:00 manual event and a 10:30-11:00 timeblocked to-do.
    await o.exec(o.mine, 'kernel.calendar.hours.save', {
      timeZone: VN,
      windows: [{ weekday: 1, start: 480, end: 720 }],
    });
    await o.exec(o.mine, 'kernel.calendar.event.add', {
      startsAt: new Date(zonedInstant(VN, day, 540)).toISOString(),
      endsAt: new Date(zonedInstant(VN, day, 600)).toISOString(),
      timeZone: VN,
      title: 'Họp giao ban',
      kind: 'manual',
    });
    const { todoId } = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', { title: 'Làm báo cáo' });
    await o.exec<TodoTimeblocked>(o.mine, 'notes.todo.timeblock', {
      todoId,
      dueOn: day,
      dueTime: '10:30',
      durationMinutes: 30,
      timeZone: VN,
    });

    const inputs = await o.query<{
      freeWindows: TodoPlanFreeWindow[];
      todos: Array<{ id: string; durationMinutes: number | null }>;
    }>(o.mine, 'notes.vy.plan_inputs', { timeZone: VN, date: day });

    expect(inputs.freeWindows).toEqual([
      { startMinute: 480, endMinute: 540, startTime: '08:00', endTime: '09:00', minutes: 60 },
      { startMinute: 600, endMinute: 630, startTime: '10:00', endTime: '10:30', minutes: 30 },
      { startMinute: 660, endMinute: 720, startTime: '11:00', endTime: '12:00', minutes: 60 },
    ]);
    expect(inputs.todos.find((x) => x.id === todoId)?.durationMinutes).toBe(30);

    // Disabling notes module refuses timeblock/untimeblock with MODULE_OFF.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'notes', enabled: false });
    await expect(
      o.exec(o.mine, 'notes.todo.timeblock', { todoId, dueOn: day, dueTime: '08:00', durationMinutes: 30 }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404, details: { module: 'notes' } });
    await expect(o.exec(o.mine, 'notes.todo.untimeblock', { todoId })).rejects.toMatchObject({
      code: 'MODULE_OFF',
      status: 404,
      details: { module: 'notes' },
    });
  });
});
