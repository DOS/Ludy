// SPDX-License-Identifier: AGPL-3.0-only
// Author-only saved smart filters on My Work on PostgreSQL 17 (Wave 17C Slice 2, #8350, Refs #8339; ADR-0037):
// - CRUD lifecycle, criteria normalization, 50-filter per-owner cap, optimistic locking on revision.
// - Strict ADR-0037 author isolation across other members, owners, admins, viewers, agents, system, and cross-org.
// - PII-free audit ({ filterId, pinned } only, never raw filter name/query/tags) and zero outbox events.
// - PDPL find / 24h notice / erase, former-member cleanup (member_items_purge), and cumulative org_purge.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  PersonalDataErasure,
  PersonalDataNotice,
  PersonalDataResult,
  TodoFilterDeleted,
  TodoFilterWritten,
  TodoFiltersResponse,
} from '@ludy/kernel-contract';
import { Runtime, mintContextToken, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.notes.todo_filter' };
const suite = ADMIN ? describe : describe.skip;

suite('notes author-only saved smart filters on PostgreSQL (#8350)', () => {
  const dbName = `ludy_test_notes_todo_filter_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  type DbActor =
    | { type: 'user'; userId: string }
    | { type: 'system' }
    | { type: 'agent'; agentId: string; runId: string };

  async function inSqlContext<T>(pool: pg.Pool, orgId: string, actor: DbActor, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (actor.type === 'user') {
        const token = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
          userId: actor.userId,
          orgId,
          sessionId: null,
          aal: 'aal1',
          mfaAt: null,
        });
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, token]);
      } else if (actor.type === 'system') {
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      } else {
        await client.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          actor.agentId,
          actor.runId,
        ]);
      }
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...kernelCommands,
        ...financeCommands,
        ...notesCommands,
        orgPurgeCommand({ store: { deleteMany: async () => 0 } as unknown as BlobStore }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });

  async function setupOrg() {
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${who}-${randomUUID().slice(0, 8)}@todofilter.test`,
        name: null,
      });
    const owner = await person('owner');
    const { orgId } = await createOrg(app, asUser(owner), `Sổ lọc ${randomUUID().slice(0, 6)}`);
    const [adminUser, a, b, viewer] = [
      await person('admin'),
      await person('a'),
      await person('b'),
      await person('viewer'),
    ];
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')",
        [orgId, adminUser, a, b, viewer],
      ),
    );
    const exec = <T>(userId: string, command: string, input: unknown = {}) =>
      app.execute<T>(command, input, { actor: asUser(userId), orgId });
    const list = (userId: string) =>
      app.query<TodoFiltersResponse>('notes.todo_filter.list', {}, { actor: asUser(userId), orgId });
    return { orgId, owner, adminUser, a, b, viewer, exec, list };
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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports author-only CRUD, normalization, revision conflict, 50-filter cap, and PII-free audit with zero outbox events', async () => {
    const o = await setupOrg();
    const secretFilterName = 'Khách VIP Nguyễn Văn Bí Mật vip-secret@khach.example';
    const secretQuery = 'hóa đơn mật vip-secret@khach.example';

    const created = await o.exec<TodoFilterWritten>(o.a, 'notes.todo_filter.create', {
      name: secretFilterName,
      color: 'rose',
      pinned: true,
      criteria: {
        priorities: ['p1', 'p1', 'p2'],
        tags: ['Gap', 'gap', 'khach-hang'],
        dueBucket: 'today',
        query: `  ${secretQuery}  `,
        scope: 'personal',
      },
    });
    expect(created.revision).toBe(1);

    const listed = await o.list(o.a);
    expect(listed.filters).toHaveLength(1);
    expect(listed.filters[0]).toMatchObject({
      id: created.filterId,
      name: secretFilterName,
      color: 'rose',
      pinned: true,
      revision: 1,
      criteria: {
        priorities: ['p1', 'p2'],
        tags: ['gap', 'khach-hang'],
        dueBucket: 'today',
        query: secretQuery,
        scope: 'personal',
      },
    });

    // Stale revision fails with 409 TODO_FILTER_REVISION_CONFLICT.
    await expect(
      o.exec(o.a, 'notes.todo_filter.update', {
        filterId: created.filterId,
        revision: 99,
        name: 'Đổi tên lệch revision',
        icon: null,
        color: 'blue',
        pinned: false,
        criteria: {},
      }),
    ).rejects.toMatchObject({ code: 'TODO_FILTER_REVISION_CONFLICT', status: 409 });

    // Invalid icon values containing digits, @, or whitespace are rejected by both command schema and SQL CHECK.
    for (const badIcon of ['icon123', 'a@b.example', 'flag icon', 'Flag']) {
      await expect(
        o.exec(o.a, 'notes.todo_filter.create', { name: 'Icon lỗi', icon: badIcon, criteria: {} }),
      ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(
        inSqlContext(appPool, o.orgId, { type: 'user', userId: o.a }, (c) =>
          c.query(
            "INSERT INTO ludy_notes.todo_filter (org_id, owner_user_id, name, icon, criteria) VALUES ($1, $2, 'Icon SQL', $3, '{}'::jsonb)",
            [o.orgId, o.a, badIcon],
          ),
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }

    // Valid update bumps revision.
    const updated = await o.exec<TodoFilterWritten>(o.a, 'notes.todo_filter.update', {
      filterId: created.filterId,
      revision: 1,
      name: 'Việc gấp tuần này',
      icon: 'calendar-days',
      color: 'blue',
      pinned: false,
      criteria: { priorities: ['p1'], dueBucket: 'next7' },
    });
    expect(updated.revision).toBe(2);

    // Delete removes row cleanly.
    const deleted = await o.exec<TodoFilterDeleted>(o.a, 'notes.todo_filter.delete', { filterId: created.filterId });
    expect(deleted).toEqual({ filterId: created.filterId, deleted: true });
    expect((await o.list(o.a)).filters).toEqual([]);

    // Audit rows contain only { filterId, pinned } on succeeded writes and NEVER leak raw name/query/tags across any outcome; zero outbox events emitted.
    const allAuditRows = await admin(async (c) =>
      (
        await c.query<{ command: string; outcome: string; detail: Record<string, unknown> }>(
          "SELECT command, outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'notes.todo_filter.%' ORDER BY id",
          [o.orgId],
        )
      ).rows,
    );
    const okAuditRows = allAuditRows.filter((r) => r.outcome === 'ok');
    expect(okAuditRows.map((r) => r.command)).toEqual([
      'notes.todo_filter.create',
      'notes.todo_filter.update',
      'notes.todo_filter.delete',
    ]);
    const serializedAudit = JSON.stringify(allAuditRows);
    expect(serializedAudit).not.toContain(secretFilterName);
    expect(serializedAudit).not.toContain(secretQuery);
    expect(serializedAudit).not.toContain('khach-hang');
    for (const row of okAuditRows) {
      expect(Object.keys(row.detail).sort()).toEqual(['filterId', 'pinned']);
    }
    const outboxCount = await admin(async (c) =>
      (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type LIKE '%todo_filter%'", [o.orgId])).rows[0]?.n,
    );
    expect(outboxCount).toBe(0);

    // 50-filter cap per owner per org -> 51st fails with 422 TODO_FILTER_LIMIT_REACHED, while another member can still create.
    for (let i = 0; i < 50; i++) {
      await o.exec<TodoFilterWritten>(o.a, 'notes.todo_filter.create', {
        name: `Bộ lọc ${i + 1}`,
        criteria: {},
      });
    }
    await expect(
      o.exec(o.a, 'notes.todo_filter.create', { name: 'Bộ lọc 51', criteria: {} }),
    ).rejects.toMatchObject({ code: 'TODO_FILTER_LIMIT_REACHED', status: 422 });
    const bFilter = await o.exec<TodoFilterWritten>(o.b, 'notes.todo_filter.create', {
      name: 'Bộ lọc riêng của B',
      criteria: {},
    });
    expect(bFilter.revision).toBe(1);
  });

  it('enforces strict ADR-0037 author isolation across members, owners, admins, viewers, agents, system, and cross-org', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const created = await orgA.exec<TodoFilterWritten>(orgA.a, 'notes.todo_filter.create', {
      name: 'Bộ lọc riêng của A',
      color: 'violet',
      pinned: true,
      criteria: { query: 'rieng-tu-a' },
    });

    // Other members, owner, admin, and viewer in the same org see 0 filters and cannot update/delete A's filter.
    for (const other of [orgA.b, orgA.owner, orgA.adminUser]) {
      expect((await orgA.list(other)).filters).toEqual([]);
      await expect(
        orgA.exec(other, 'notes.todo_filter.update', {
          filterId: created.filterId,
          revision: 1,
          name: 'Cướp bộ lọc',
          icon: null,
          color: null,
          pinned: false,
          criteria: {},
        }),
      ).rejects.toMatchObject({ code: 'TODO_FILTER_NOT_FOUND', status: 404 });
      await expect(
        orgA.exec(other, 'notes.todo_filter.delete', { filterId: created.filterId }),
      ).rejects.toMatchObject({ code: 'TODO_FILTER_NOT_FOUND', status: 404 });
    }

    // Viewer sees 0 filters and is refused on create/update/delete both at command level (403) and SQL RLS level (42501).
    expect((await orgA.list(orgA.viewer)).filters).toEqual([]);
    await expect(
      orgA.exec(orgA.viewer, 'notes.todo_filter.create', { name: 'Viewer không được tạo', criteria: {} }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      inSqlContext(appPool, orgA.orgId, { type: 'user', userId: orgA.viewer }, (c) =>
        c.query(
          "INSERT INTO ludy_notes.todo_filter (org_id, owner_user_id, name, criteria) VALUES ($1, $2, 'Viewer SQL', '{}'::jsonb)",
          [orgA.orgId, orgA.viewer],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const installed = await app.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId },
    );
    await app.execute(
      'kernel.task.create',
      { title: 'Tác vụ kiểm thử cô lập', assigneePositionId: installed.positionId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const agentRun = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId: orgA.orgId },
    );
    expect(agentRun.runId).toBeTruthy();

    // Direct SQL isolation for other member, owner, admin, system, agent, and cross-org owner.
    const blockedActors: Array<{ label: string; orgId: string; pool: pg.Pool; actor: DbActor }> = [
      { label: 'other member', orgId: orgA.orgId, pool: appPool, actor: { type: 'user', userId: orgA.b } },
      { label: 'org owner', orgId: orgA.orgId, pool: appPool, actor: { type: 'user', userId: orgA.owner } },
      { label: 'org admin', orgId: orgA.orgId, pool: appPool, actor: { type: 'user', userId: orgA.adminUser } },
      { label: 'viewer', orgId: orgA.orgId, pool: appPool, actor: { type: 'user', userId: orgA.viewer } },
      { label: 'system', orgId: orgA.orgId, pool: workerPool, actor: { type: 'system' } },
      {
        label: 'agent',
        orgId: orgA.orgId,
        pool: workerPool,
        actor: { type: 'agent', agentId: installed.agentId, runId: agentRun.runId as string },
      },
      { label: 'cross-org owner', orgId: orgB.orgId, pool: appPool, actor: { type: 'user', userId: orgB.owner } },
    ];
    for (const probe of blockedActors) {
      const seen = await inSqlContext(probe.pool, probe.orgId, probe.actor, async (c) => ({
        rows: (await c.query('SELECT id FROM ludy_notes.todo_filter')).rowCount,
        updated: (await c.query("UPDATE ludy_notes.todo_filter SET name = 'x' WHERE id = $1", [created.filterId])).rowCount,
        deleted: (await c.query('DELETE FROM ludy_notes.todo_filter WHERE id = $1', [created.filterId])).rowCount,
      }));
      expect(seen, probe.label).toEqual({ rows: 0, updated: 0, deleted: 0 });
      await expect(
        inSqlContext(probe.pool, probe.orgId, probe.actor, (c) =>
          c.query(
            "INSERT INTO ludy_notes.todo_filter (org_id, owner_user_id, name, criteria) VALUES ($1, $2, 'Fake', '{}'::jsonb)",
            [orgA.orgId, orgA.a],
          ),
        ),
        `${probe.label} insert`,
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('covers PDPL find/notify/24h-erase, former-member purge, and cumulative org_purge', async () => {
    const o = await setupOrg();
    const piiEmail = 'filter-pii@khach.example';

    const piiFilter = await o.exec<TodoFilterWritten>(o.a, 'notes.todo_filter.create', {
      name: 'Bộ lọc theo khách',
      criteria: { query: `Theo dõi ${piiEmail}`, tags: ['vip'] },
    });
    const cleanFilter = await o.exec<TodoFilterWritten>(o.b, 'notes.todo_filter.create', {
      name: 'Bộ lọc sạch của B',
      criteria: { dueBucket: 'overdue' },
    });
    const ownerFilter = await o.exec<TodoFilterWritten>(o.owner, 'notes.todo_filter.create', {
      name: 'Bộ lọc của chủ sở hữu',
      criteria: { scope: 'team' },
    });

    // PDPL find counts private todo_filter match under todos without revealing content.
    const found = await app.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(found.privateItems).toEqual([{ authorUserId: o.a, notes: 0, todos: 1 }]);

    // PDPL notify records todo_filters in audit and dispatches notification.
    const notice = await app.execute<PersonalDataNotice>(
      'kernel.personal_data.notify',
      { value: piiEmail },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(notice.told).toBe(1);
    const notifyAudit = (
      await admin((c) =>
        c.query<{ detail: { todo_filters?: string[] } }>(
          "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.notify' AND outcome = 'ok' ORDER BY id DESC LIMIT 1",
          [o.orgId],
        ),
      )
    ).rows[0];
    expect(notifyAudit?.detail.todo_filters).toEqual([`${piiFilter.filterId}:1`]);

    const eventId = (
      await admin((c) =>
        c.query<{ id: string }>(
          "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.personal_data.notified' ORDER BY id DESC LIMIT 1",
          [o.orgId],
        ),
      )
    ).rows[0]?.id;
    await worker.execute('kernel.notification.dispatch', { eventId }, { actor: SYSTEM, orgId: o.orgId });

    // Age notice past 24h and erase.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        "UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '25 hours' WHERE org_id = $1 AND command = 'kernel.personal_data.notify'",
        [o.orgId],
      );
      await c.query(
        "UPDATE ludy_kernel.notification SET created_at = created_at - interval '25 hours' WHERE org_id = $1 AND kind = 'kernel.personal_data_notice'",
        [o.orgId],
      );
      await c.query('COMMIT');
    });

    const erased = await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_notes.todo')?.rows).toBe(1);
    const remainingPii = await admin((c) =>
      c.query('SELECT id FROM ludy_notes.todo_filter WHERE id = $1', [piiFilter.filterId]),
    );
    expect(remainingPii.rows).toEqual([]);

    // Former-member cleanup deletes B's filter once B is removed (> 30d without recent remove audit).
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.b]));
    const purgedMember = await worker.execute<{ removed: number }>(
      'notes.member_items.purge',
      { userId: o.b },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(purgedMember.removed).toBe(1);
    const remainingB = await admin((c) =>
      c.query('SELECT id FROM ludy_notes.todo_filter WHERE id = $1', [cleanFilter.filterId]),
    );
    expect(remainingB.rows).toEqual([]);

    // Cumulative org_purge deletes remaining owner filter cleanly.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [o.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [o.orgId, o.owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 })],
      );
    });
    const purgedOrg = await worker.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId: o.orgId },
    );
    expect(purgedOrg.counts.deleted['ludy_notes.todo_filter']).toBe(1);
    const remainingOwner = await admin((c) =>
      c.query('SELECT id FROM ludy_notes.todo_filter WHERE id = $1', [ownerFilter.filterId]),
    );
    expect(remainingOwner.rows).toEqual([]);
  });
});
