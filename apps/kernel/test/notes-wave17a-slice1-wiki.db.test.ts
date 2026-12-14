// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17A Slice 1 (Refs #8343, Refs #8337): PostgreSQL 17 integration tests for collaborative shared org notes
// (`editable_by_org`), 2-level Wiki sub-pages (`parent_note_id`), last-edited attribution (`last_edited_by`),
// rolling version snapshots by collaborating members, optimistic revision conflicts, and strict RLS/tenancy isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Note, NoteSummary, NoteVersion, NoteWritten, NotebookWritten } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'notes' };
const suite = ADMIN ? describe : describe.skip;

suite('Wave 17A Slice 1 (#8343, #8337): collaborative Wiki notes, 2-level sub-pages & attribution on PG17', () => {
  const dbName = `ludy_test_notes_wiki_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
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

  async function inUserSql<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  const outcome = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: { code?: string; message?: string }) => ({ ok: false as const, code: error.code ?? '', message: error.message ?? '' }),
    );

  async function catchDomain(fn: () => Promise<unknown>): Promise<{ code: string; status: number; details?: unknown }> {
    try {
      await fn();
      throw new Error('Expected DomainError');
    } catch (error) {
      if (error instanceof DomainError) return { code: error.code, status: error.status, details: error.details };
      throw error;
    }
  }

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(pools[0] as pg.Pool);
    const user = (name: string, displayName: string) =>
      upsertIdentity(db, { issuer: 'notes-wiki', subject: `${name}-${tag}`, email: `${name}-${tag}@wiki.test`, name: displayName });
    const owner = await user('owner', 'Anh Chủ');
    const adminUser = await user('admin', 'Chị Quản trị');
    const author = await user('author', 'An Tác giả');
    const member = await user('member', 'Minh Cộng tác');
    const viewer = await user('viewer', 'Khách Xem');
    const limited = await user('limited', 'Kế toán Chi nhánh');
    const outsider = await user('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(app, asUser(owner), `Wiki Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(app, asUser(outsider), `Other Org ${tag}`);

    await admin(async (c) => {
      const branch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh HCM', 'branch', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]?.id as string;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer'), ($1, $6, 'member')`,
        [orgId, adminUser, author, member, viewer, limited],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, limited, branch, owner],
      );
    });

    const exec = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });

    return { orgId, otherOrgId, owner, adminUser, author, member, viewer, limited, outsider, exec, query };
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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    const runtimeFor = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      return new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...notesCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
      });
    };
    app = runtimeFor(appUrl);
    worker = runtimeFor(workerUrl);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps private notes strictly author-only and resets editable_by_org when unsharing', async () => {
    const o = await seedOrg();
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.create', {
          title: 'Ghi chú riêng tư',
          visibility: 'private',
          editableByOrg: true,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_WIKI_ORG_ONLY', status: 422 });

    const priv = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Bí mật cá nhân',
      visibility: 'private',
    });
    await expect(
      catchDomain(() => o.exec(o.author, 'notes.note.update', { noteId: priv.noteId, revision: 1, editableByOrg: true })),
    ).resolves.toMatchObject({ code: 'NOTE_WIKI_ORG_ONLY', status: 422 });
    await expect(
      catchDomain(() => o.exec(o.member, 'notes.note.update', { noteId: priv.noteId, revision: 1, title: 'Sửa trộm' })),
    ).resolves.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // Shared Wiki note turned back to private resets editable_by_org = false automatically.
    const wiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Sổ tay quy trình',
      visibility: 'org',
      editableByOrg: true,
    });
    await o.exec(o.author, 'notes.note.set_visibility', { noteId: wiki.noteId, visibility: 'private' });
    const afterUnshare = await o.query<Note>(o.author, 'notes.note.get', { noteId: wiki.noteId });
    expect(afterUnshare.visibility).toBe('private');
    expect(afterUnshare.editableByOrg).toBe(false);
    await expect(
      catchDomain(() => o.query(o.member, 'notes.note.get', { noteId: wiki.noteId })),
    ).resolves.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
  });

  it('refuses non-author text edits on shared notes when editable_by_org is false', async () => {
    const o = await seedOrg();
    const shared = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Thông báo chung',
      body: 'Bản gốc',
      visibility: 'org',
    });

    for (const actor of [o.member, o.owner, o.adminUser]) {
      await expect(
        catchDomain(() =>
          o.exec(actor, 'notes.note.update', {
            noteId: shared.noteId,
            revision: 1,
            title: 'Bị sửa',
          }),
        ),
      ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    }

    // Direct SQL UPDATE by another member touches 0 rows under note_update RLS.
    const sqlRes = await inUserSql(o.orgId, o.member, (c) =>
      c.query(`UPDATE ludy_notes.note SET title = 'Raw SQL edit' WHERE id = $1`, [shared.noteId]),
    );
    expect(sqlRes.rowCount).toBe(0);
  });

  it('allows whole-org member edits on editable_by_org Wiki notes, snapshots versions, tracks last_edited_by, and enforces revision conflicts', async () => {
    const o = await seedOrg();
    const sharedNotebook = await o.exec<NotebookWritten>(o.owner, 'notes.notebook.create', {
      name: 'Sổ tay vận hành',
      visibility: 'org',
    });
    const wiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Quy trình bán hàng',
      body: 'Bước 1: Tiếp nhận khách hàng',
      tags: ['sop'],
      visibility: 'org',
      editableByOrg: false,
    });

    // Plain member cannot enable Wiki toggle; admin/owner/author can.
    await expect(
      catchDomain(() => o.exec(o.member, 'notes.note.update', { noteId: wiki.noteId, revision: 1, editableByOrg: true })),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    const toggled = await o.exec<NoteWritten>(o.adminUser, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: 1,
      editableByOrg: true,
    });
    expect(toggled.revision).toBe(2);

    const parentWiki = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Cẩm nang tổng hợp',
      visibility: 'org',
      editableByOrg: true,
    });

    // Non-author whole-org collaborator cannot reassign notebookId or reparent (standalone or bundled with text edits).
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 2,
          notebookId: sharedNotebook.notebookId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 2,
          title: 'Sửa kèm đổi sổ tay',
          notebookId: sharedNotebook.notebookId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 2,
          parentNoteId: parentWiki.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 2,
          body: 'Sửa kèm đổi trang cha',
          parentNoteId: parentWiki.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Whole-org member edits title, body, and tags on editable_by_org Wiki note.
    const edited = await o.exec<NoteWritten>(o.member, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: 2,
      title: 'Quy trình bán hàng v2',
      body: 'Bước 1: Tiếp nhận khách hàng\nBước 2: Gửi báo giá',
      tags: ['sop', 'ban-hang'],
    });
    expect(edited.revision).toBe(3);

    const detail = await o.query<Note>(o.author, 'notes.note.get', { noteId: wiki.noteId });
    expect(detail).toMatchObject({
      title: 'Quy trình bán hàng v2',
      body: 'Bước 1: Tiếp nhận khách hàng\nBước 2: Gửi báo giá',
      tags: ['sop', 'ban-hang'],
      notebookId: null,
      parentNoteId: null,
      editableByOrg: true,
      lastEditedBy: o.member,
      lastEditedByName: 'Minh Cộng tác',
      revision: 3,
    });

    // Org manager (admin/owner) or author can reassign notebookId and reparent/detach parentNoteId.
    const movedByAdmin = await o.exec<NoteWritten>(o.adminUser, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: 3,
      notebookId: sharedNotebook.notebookId,
      parentNoteId: parentWiki.noteId,
    });
    expect(movedByAdmin.revision).toBe(4);
    const afterAdminMove = await o.query<Note>(o.author, 'notes.note.get', { noteId: wiki.noteId });
    expect(afterAdminMove).toMatchObject({
      notebookId: sharedNotebook.notebookId,
      parentNoteId: parentWiki.noteId,
      revision: 4,
    });

    // Non-author collaborator still cannot detach parentNoteId (standalone or bundled with text).
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 4,
          parentNoteId: null,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 4,
          title: 'Sửa kèm gỡ trang cha',
          parentNoteId: null,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Author can detach parentNoteId cleanly.
    const detachedByAuthor = await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: 4,
      parentNoteId: null,
    });
    expect(detachedByAuthor.revision).toBe(5);

    // Update once more as member so lastEditedBy / lastEditedByName assertions below stay anchored on member.
    const editedAgain = await o.exec<NoteWritten>(o.member, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: 5,
      body: 'Bước 1: Tiếp nhận khách hàng\nBước 2: Gửi báo giá\nBước 3: Chốt đơn',
    });
    expect(editedAgain.revision).toBe(6);

    const listed = await o.query<NoteSummary[]>(o.owner, 'notes.note.list', { view: 'shared' });
    expect(listed.find((item) => item.id === wiki.noteId)).toMatchObject({
      editableByOrg: true,
      lastEditedBy: o.member,
      lastEditedByName: 'Minh Cộng tác',
    });

    // Version snapshots were recorded before overwrites (revisions 2 and 5).
    const versions = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', { noteId: wiki.noteId });
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({
      revision: 2,
      title: 'Quy trình bán hàng',
      body: 'Bước 1: Tiếp nhận khách hàng',
      authorUserId: o.member,
    });

    // Optimistic revision conflict when another writer uses stale revision 2.
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.update', {
          noteId: wiki.noteId,
          revision: 2,
          body: 'Ghi đè bản cũ',
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_REVISION_CONFLICT', status: 409, details: { revision: 6 } });

    // Non-author collaborator cannot change visibility, delete, archive, or tamper via raw SQL.
    await expect(
      catchDomain(() => o.exec(o.member, 'notes.note.set_visibility', { noteId: wiki.noteId, visibility: 'private' })),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() => o.exec(o.member, 'notes.note.delete', { noteId: wiki.noteId })),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    await expect(
      catchDomain(() => o.exec(o.member, 'notes.note.archive', { noteId: wiki.noteId })),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    expect(
      await outcome(inUserSql(o.orgId, o.member, (c) => c.query(`UPDATE ludy_notes.note SET visibility = 'private' WHERE id = $1`, [wiki.noteId]))),
    ).toMatchObject({ ok: false, code: '42501' });
    expect(
      await outcome(inUserSql(o.orgId, o.member, (c) => c.query(`UPDATE ludy_notes.note SET editable_by_org = false WHERE id = $1`, [wiki.noteId]))),
    ).toMatchObject({ ok: false, code: '42501' });
    expect(
      await outcome(inUserSql(o.orgId, o.member, (c) => c.query(`UPDATE ludy_notes.note SET author_user_id = $2 WHERE id = $1`, [wiki.noteId, o.member]))),
    ).toMatchObject({ ok: false, code: '42501' });
  });

  it('refuses viewer, entity-limited member, and cross-org actors on collaborative Wiki notes', async () => {
    const o = await seedOrg();
    const wiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Wiki chung nội bộ',
      visibility: 'org',
      editableByOrg: true,
    });

    // Viewer is refused at command level (403) and raw SQL (0 rows).
    await expect(
      catchDomain(() => o.exec(o.viewer, 'notes.note.update', { noteId: wiki.noteId, revision: 1, title: 'Viewer edit' })),
    ).resolves.toMatchObject({ status: 403 });
    const viewerSql = await inUserSql(o.orgId, o.viewer, (c) =>
      c.query(`UPDATE ludy_notes.note SET title = 'Viewer SQL' WHERE id = $1`, [wiki.noteId]),
    );
    expect(viewerSql.rowCount).toBe(0);

    // Entity-limited member (le_scope lacks '*') gets 404 NOTE_NOT_FOUND and 0 rows in raw SQL.
    await expect(
      catchDomain(() => o.exec(o.limited, 'notes.note.update', { noteId: wiki.noteId, revision: 1, title: 'Limited edit' })),
    ).resolves.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
    const limitedSql = await inUserSql(o.orgId, o.limited, (c) =>
      c.query(`UPDATE ludy_notes.note SET title = 'Limited SQL' WHERE id = $1`, [wiki.noteId]),
    );
    expect(limitedSql.rowCount).toBe(0);

    // Cross-org user cannot read or update.
    await expect(
      catchDomain(() =>
        o.exec(o.outsider, 'notes.note.update', { noteId: wiki.noteId, revision: 1, title: 'Cross-org edit' }, o.otherOrgId),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
  });

  it('enforces 5-level parent_note_id nesting, cycle guard, subtree reparenting, visibility parity, restore detachment, and ON DELETE SET NULL', async () => {
    const o = await seedOrg();
    const l1 = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Cấp 1 - Cẩm nang nhân sự',
      visibility: 'org',
      editableByOrg: true,
    });
    const otherRootOrg = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'Cẩm nang kế toán',
      visibility: 'org',
      editableByOrg: true,
    });
    const privParent = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Nháp riêng',
      visibility: 'private',
    });

    // Multi-level nesting L1 -> L2 -> L3 -> L4 -> L5 succeeds (including collaborating member under Wiki pages).
    const l2 = await o.exec<NoteWritten>(o.member, 'notes.note.create', {
      title: 'Cấp 2 - Quy định nghỉ phép',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: l1.noteId,
    });
    const l3 = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Cấp 3 - Nghỉ phép năm',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: l2.noteId,
    });
    const l4 = await o.exec<NoteWritten>(o.member, 'notes.note.create', {
      title: 'Cấp 4 - Đơn xin nghỉ',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: l3.noteId,
    });
    const l5 = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Cấp 5 - Mẫu phê duyệt',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: l4.noteId,
    });
    const l5Detail = await o.query<Note>(o.member, 'notes.note.get', { noteId: l5.noteId });
    expect(l5Detail.parentNoteId).toBe(l4.noteId);

    // Level 6 (child of L5) is refused at command level and SQL trigger level.
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.create', {
          title: 'Cấp 6 không hợp lệ',
          visibility: 'org',
          parentNoteId: l5.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_PARENT_MAX_DEPTH', status: 422 });
    const rawL6 = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(
          `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, parent_note_id)
           VALUES ($1, $2, 'org', 'Raw L6', '', $3)`,
          [o.orgId, o.author, l5.noteId],
        ),
      ),
    );
    expect(rawL6).toMatchObject({ ok: false, code: '22023' });
    if (!rawL6.ok) expect(rawL6.message).toContain('NOTES_PARENT_MAX_DEPTH');

    // Self-parenting is refused.
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.update', {
          noteId: l1.noteId,
          revision: 1,
          parentNoteId: l1.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_PARENT_SELF', status: 422 });

    // Cycle A -> B -> C -> A is refused at both command level and raw SQL trigger level.
    const cycA = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Chu trình A',
      visibility: 'org',
      editableByOrg: true,
    });
    const cycB = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Chu trình B',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: cycA.noteId,
    });
    const cycC = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Chu trình C',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: cycB.noteId,
    });
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.update', {
          noteId: cycA.noteId,
          revision: 1,
          parentNoteId: cycC.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_PARENT_CYCLE', status: 422 });
    const rawCycle = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET parent_note_id = $1 WHERE id = $2`, [cycC.noteId, cycA.noteId]),
      ),
    );
    expect(rawCycle).toMatchObject({ ok: false, code: '22023' });
    if (!rawCycle.ok) expect(rawCycle.message).toContain('NOTES_PARENT_CYCLE');

    // Moving a 3-level subtree (cycA -> cycB -> cycC, height 2):
    // under L3 (ancestor depth 3 -> 3 + 1 + 2 = 6 > 5) is refused at command & raw SQL trigger level.
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.update', {
          noteId: cycA.noteId,
          revision: 1,
          parentNoteId: l3.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_PARENT_MAX_DEPTH', status: 422 });
    const rawSubtreeOverflow = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET parent_note_id = $1 WHERE id = $2`, [l3.noteId, cycA.noteId]),
      ),
    );
    expect(rawSubtreeOverflow).toMatchObject({ ok: false, code: '22023' });
    if (!rawSubtreeOverflow.ok) expect(rawSubtreeOverflow.message).toContain('NOTES_PARENT_MAX_DEPTH');

    // Moving the same 3-level subtree under L2 (ancestor depth 2 -> 2 + 1 + 2 = 5 <= 5) succeeds.
    const movedSubtree = await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: cycA.noteId,
      revision: 1,
      parentNoteId: l2.noteId,
    });
    expect(movedSubtree.revision).toBe(2);
    const movedSubtreeDetail = await o.query<Note>(o.author, 'notes.note.get', { noteId: cycA.noteId });
    expect(movedSubtreeDetail.parentNoteId).toBe(l2.noteId);

    // Shared note cannot sit under a private parent.
    await expect(
      catchDomain(() =>
        o.exec(o.author, 'notes.note.create', {
          title: 'Chia sẻ dưới riêng tư',
          visibility: 'org',
          parentNoteId: privParent.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_SHARED_UNDER_PRIVATE_PARENT', status: 422 });

    // Private note cannot sit under another member's note (uniform 404, zero existence oracle).
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.create', {
          title: 'Riêng dưới người khác',
          visibility: 'private',
          parentNoteId: otherRootOrg.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_PARENT_NOT_FOUND', status: 404 });

    // Plain member cannot attach a sub-page under another user's read-only (editable_by_org = false) shared note.
    const readOnlyShared = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Thông báo chỉ đọc',
      visibility: 'org',
      editableByOrg: false,
    });
    await expect(
      catchDomain(() =>
        o.exec(o.member, 'notes.note.create', {
          title: 'Trang con trái phép',
          visibility: 'org',
          parentNoteId: readOnlyShared.noteId,
        }),
      ),
    ).resolves.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Restoring a trashed child after its parent moved to L5 cleanly detaches the child (prevents L6 tree).
    const trashParent = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Cha sẽ xuống cấp 5',
      visibility: 'org',
      editableByOrg: true,
    });
    const trashChild = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Con sẽ vào thùng rác',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: trashParent.noteId,
    });
    await o.exec(o.author, 'notes.note.delete', { noteId: trashChild.noteId });
    await o.exec(o.author, 'notes.note.update', {
      noteId: trashParent.noteId,
      revision: 1,
      parentNoteId: l4.noteId,
    });
    await o.exec(o.author, 'notes.note.restore', { noteId: trashChild.noteId });
    const restoredChild = await o.query<Note>(o.author, 'notes.note.get', { noteId: trashChild.noteId });
    expect(restoredChild.deletedAt).toBeNull();
    expect(restoredChild.parentNoteId).toBeNull();

    // Rolling 20-snapshot version pruning works when a collaborating member edits a Wiki note >20 times.
    let rev = 1;
    for (let i = 1; i <= 22; i += 1) {
      const next = await o.exec<NoteWritten>(o.member, 'notes.note.update', {
        noteId: otherRootOrg.noteId,
        revision: rev,
        body: `Cập nhật cộng tác lần ${i}`,
      });
      rev = next.revision;
    }
    const prunedCount = await admin(
      async (c) =>
        Number(
          (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_notes.note_version WHERE org_id = $1 AND note_id = $2`, [o.orgId, otherRootOrg.noteId])).rows[0]?.n ?? '0',
        ),
    );
    expect(prunedCount).toBe(20);

    // Hard-deleting parent via trash_empty triggers ON DELETE SET NULL (parent_note_id) without failing org_id NOT NULL.
    await o.exec(o.author, 'notes.note.delete', { noteId: l1.noteId });
    await admin((c) =>
      c.query(`UPDATE ludy_notes.note SET deleted_at = now() - interval '31 days' WHERE org_id = $1 AND id = $2`, [o.orgId, l1.noteId]),
    );
    await worker.execute('notes.trash.empty', {}, { actor: SYSTEM, orgId: o.orgId });
    const orphanChild = await o.query<Note>(o.member, 'notes.note.get', { noteId: l2.noteId });
    expect(orphanChild.parentNoteId).toBeNull();
  });
});
