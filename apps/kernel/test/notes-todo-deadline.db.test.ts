// SPDX-License-Identifier: AGPL-3.0-only
// Personal to-do hard deadline (deadline_date / Han chot) separate from scheduled date (due_on / Ngay lam)
// on PostgreSQL 17 (Wave 14C Slice 1, issue #6949). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL)
// to a superuser URL; the run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  type MyWork,
  type NotesExport,
  type Todo,
  type TodoCompleteResult,
  type TodoSummary,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const VN = 'Asia/Ho_Chi_Minh';
const suite = ADMIN ? describe : describe.skip;

suite('personal to-do deadline_date separate from due_on on PostgreSQL (#6949)', () => {
  const dbName = `ludy_test_todo_deadline_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function org() {
    const tag = randomUUID().slice(0, 8);
    const user = (name: string) =>
      upsertIdentity(createDb(pools[0] as pg.Pool), {
        issuer: 'todo-deadline',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@deadline.test`,
        name: null,
      });
    const owner = await user('owner');
    const adminUser = await user('admin');
    const mine = await user('mine');
    const other = await user('other');
    const viewer = await user('viewer');
    const { orgId } = await createOrg(app, asUser(owner), `Han chot ${tag}`);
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    app = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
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

  it('creates, reads, updates, preserves, and clears deadlineDate independently of dueOn across all read surfaces', async () => {
    const o = await org();

    // 1. Create with both dueOn and deadlineDate
    const both = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Nop to khai thue quy 4',
      dueOn: '2027-06-10',
      deadlineDate: '2027-06-20',
      timeZone: VN,
    });
    expect(both.revision).toBe(1);

    // 2. Create with deadlineDate only (no dueOn)
    const deadlineOnly = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Gia han hop dong thue van phong',
      deadlineDate: '2027-06-30',
      timeZone: VN,
    });

    // 3. Create without deadlineDate (defaults to null)
    const plain = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Goi dien cho khach hang',
      dueOn: '2027-06-12',
      timeZone: VN,
    });

    // Verify via notes.todo.get
    const bothFull = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: both.todoId });
    expect(bothFull).toMatchObject({ dueOn: '2027-06-10', deadlineDate: '2027-06-20' });

    const deadlineOnlyFull = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: deadlineOnly.todoId });
    expect(deadlineOnlyFull).toMatchObject({ dueOn: null, deadlineDate: '2027-06-30' });

    const plainFull = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: plain.todoId });
    expect(plainFull).toMatchObject({ dueOn: '2027-06-12', deadlineDate: null });

    // Verify via notes.todo.list
    const listed = await o.query<TodoSummary[]>(o.mine, 'notes.todo.list', { view: 'open' });
    const byId = new Map(listed.map((t) => [t.id, t]));
    expect(byId.get(both.todoId)?.deadlineDate).toBe('2027-06-20');
    expect(byId.get(deadlineOnly.todoId)?.deadlineDate).toBe('2027-06-30');
    expect(byId.get(plain.todoId)?.deadlineDate).toBeNull();

    // Verify via notes.my_work
    const myWork = await o.query<MyWork>(o.mine, 'notes.my_work', { timeZone: VN });
    const myWorkById = new Map(myWork.todos.map((t) => [t.id, t]));
    expect(myWorkById.get(both.todoId)?.deadlineDate).toBe('2027-06-20');
    expect(myWorkById.get(deadlineOnly.todoId)?.deadlineDate).toBe('2027-06-30');
    expect(myWorkById.get(plain.todoId)?.deadlineDate).toBeNull();

    // Verify via notes.mine.export
    const exported = await o.query<NotesExport>(o.mine, 'notes.mine.export', {});
    const exportedById = new Map(exported.todos.map((t) => [t.id, t]));
    expect(exportedById.get(both.todoId)?.deadlineDate).toBe('2027-06-20');
    expect(exportedById.get(deadlineOnly.todoId)?.deadlineDate).toBe('2027-06-30');
    expect(exportedById.get(plain.todoId)?.deadlineDate).toBeNull();

    // 4. Update dueOn while omitting deadlineDate -> preserves existing deadlineDate
    const rev2 = await o.exec<TodoWritten>(o.mine, 'notes.todo.update', {
      todoId: both.todoId,
      revision: 1,
      title: 'Nop to khai thue quy 4',
      details: '',
      checklist: [],
      dueOn: '2027-06-15',
      dueTime: null,
      timeZone: VN,
    });
    expect(rev2.revision).toBe(2);
    expect(await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: both.todoId })).toMatchObject({
      dueOn: '2027-06-15',
      deadlineDate: '2027-06-20',
    });

    // 5. Update deadlineDate independently while keeping dueOn unchanged
    const rev3 = await o.exec<TodoWritten>(o.mine, 'notes.todo.update', {
      todoId: both.todoId,
      revision: 2,
      title: 'Nop to khai thue quy 4',
      details: '',
      checklist: [],
      dueOn: '2027-06-15',
      dueTime: null,
      deadlineDate: '2027-06-25',
      timeZone: VN,
    });
    expect(rev3.revision).toBe(3);
    expect(await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: both.todoId })).toMatchObject({
      dueOn: '2027-06-15',
      deadlineDate: '2027-06-25',
    });

    // 6. Clear deadlineDate with null while keeping dueOn intact
    const rev4 = await o.exec<TodoWritten>(o.mine, 'notes.todo.update', {
      todoId: both.todoId,
      revision: 3,
      title: 'Nop to khai thue quy 4',
      details: '',
      checklist: [],
      dueOn: '2027-06-15',
      dueTime: null,
      deadlineDate: null,
      timeZone: VN,
    });
    expect(rev4.revision).toBe(4);
    expect(await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: both.todoId })).toMatchObject({
      dueOn: '2027-06-15',
      deadlineDate: null,
    });

    // 7. Reject malformed deadlineDate values
    await expect(
      o.exec(o.mine, 'notes.todo.create', {
        title: 'Ngay sai',
        deadlineDate: '2027-02-31',
        timeZone: VN,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      o.exec(o.mine, 'notes.todo.update', {
        todoId: both.todoId,
        revision: 4,
        title: 'Nop to khai thue quy 4',
        details: '',
        checklist: [],
        dueOn: '2027-06-15',
        dueTime: null,
        deadlineDate: 'not-a-date',
        timeZone: VN,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('enforces member-private RLS on deadlineDate reads and updates across other members, admin, owner, and viewer', async () => {
    const o = await org();
    const { todoId } = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Viec rieng co han chot',
      dueOn: '2027-07-01',
      deadlineDate: '2027-07-05',
      timeZone: VN,
    });

    for (const outsider of [o.other, o.admin, o.owner]) {
      await expect(o.query(outsider, 'notes.todo.get', { todoId })).rejects.toMatchObject({ code: 'TODO_NOT_FOUND' });
      expect(await o.query<TodoSummary[]>(outsider, 'notes.todo.list', { view: 'open' })).toEqual([]);
      expect((await o.query<MyWork>(outsider, 'notes.my_work', { timeZone: VN })).todos).toEqual([]);
      await expect(
        o.exec(outsider, 'notes.todo.update', {
          todoId,
          revision: 1,
          title: 'Bi sua trai phep',
          details: '',
          checklist: [],
          dueOn: '2027-07-01',
          dueTime: null,
          deadlineDate: '2027-07-10',
          timeZone: VN,
        }),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND' });
    }

    await expect(
      o.exec(o.viewer, 'notes.todo.create', {
        title: 'Viewer khong duoc tao',
        deadlineDate: '2027-07-05',
        timeZone: VN,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owner's deadlineDate remains untouched
    expect(await o.query<Todo>(o.mine, 'notes.todo.get', { todoId })).toMatchObject({
      dueOn: '2027-07-01',
      deadlineDate: '2027-07-05',
    });
  });

  it('does not copy stale deadlineDate onto the spawned next occurrence on recurring completion', async () => {
    const o = await org();
    const created = await o.exec<TodoWritten>(o.mine, 'notes.todo.create', {
      title: 'Gui bao cao doanh thu hang tuan',
      dueOn: '2027-08-02',
      deadlineDate: '2027-08-05',
      timeZone: VN,
      recurrence: { freq: 'weekly', interval: 1 },
    });

    const completed = await o.exec<TodoCompleteResult>(o.mine, 'notes.todo.complete', { todoId: created.todoId });
    expect(completed.nextTodoId).toBeTruthy();
    expect(completed.nextDueOn).toBe('2027-08-09');

    // Completed occurrence retains its historical deadlineDate
    const doneRow = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: created.todoId });
    expect(doneRow).toMatchObject({
      status: 'done',
      dueOn: '2027-08-02',
      deadlineDate: '2027-08-05',
    });

    // Next occurrence gets shifted dueOn and cleared deadlineDate (null)
    const nextRow = await o.query<Todo>(o.mine, 'notes.todo.get', { todoId: completed.nextTodoId as string });
    expect(nextRow).toMatchObject({
      status: 'open',
      dueOn: '2027-08-09',
      deadlineDate: null,
    });
  });
});
