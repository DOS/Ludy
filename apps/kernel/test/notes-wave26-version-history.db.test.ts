// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 tests for Wave 26 Slice 2 (#9588, Refs #9586):
// Collaborative Wiki & SOP Version History:
//   - Hydrated `authorName` on `notes.note.versions` via `ludy_kernel.member_profiles` (display_name, email fallback,
//     graceful `null` when a member left the org or has redacted profile fields, strict cross-org isolation).
//   - Whole-org `owner` and `admin` restore on `visibility = 'org' AND editable_by_org = true` collaborative Wiki notes,
//     attributing the pre-restore snapshot and `lastEditedBy` to the restoring manager.
//   - Strict `NOTE_AUTHOR_ONLY` (403) / RLS boundaries preserved: owner/admin refused on private notes and non-wiki
//     shared notes (`editable_by_org = false`), branch-scoped admin refused on org Wiki notes, plain members & viewers
//     refused on Wiki restores, and non-author owner/admin refused when trying to re-taint a clean note (`note_taint_guard`).
//   - Verified active Wiki SOP loses `verifiedBy`/`verifiedAt` (with `needsReview: true` audit) when rolled back by a
//     whole-org manager while remaining `docKind = 'sop'`, `sopStatus = 'active'`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Note, NoteVersion, NoteWritten } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('notes Wave 26 Slice 2 collaborative Wiki & SOP version history on PostgreSQL (#9588)', () => {
  const dbName = `ludy_test_notes_w26_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(pools[0] as pg.Pool);
    const makeUser = (slug: string, displayName: string | null) =>
      upsertIdentity(db, {
        issuer: 'notes-w26-s2',
        subject: `${slug}-${tag}`,
        email: `${slug}-${tag}@wiki-history.test`,
        name: displayName,
      });

    const owner = await makeUser('owner', 'Chị Hoa Giám Đốc');
    const adminUser = await makeUser('admin', 'Anh Bình Quản Trị');
    const author = await makeUser('author', 'Minh Tác Giả');
    const collaborator = await makeUser('collab', null);
    const departed = await makeUser('departed', 'Lan Cựu Nhân Viên');
    const branchLimited = await makeUser('branch-limited', 'Nhân Viên Chi Nhánh');
    const viewer = await makeUser('viewer', 'Khách Xem');
    const outsider = await makeUser('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(app, asUser(owner), `Wiki History ${tag}`);
    const { orgId: otherOrgId } = await createOrg(app, asUser(outsider), `Other Org ${tag}`);

    await admin(async (c) => {
      const branch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh Đà Nẵng', 'branch', $2) RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]?.id as string;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'),
                ($1, $3, 'member'),
                ($1, $4, 'member'),
                ($1, $5, 'member'),
                ($1, $6, 'member'),
                ($1, $7, 'viewer')`,
        [orgId, adminUser, author, collaborator, departed, branchLimited, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, branchLimited, branch, owner],
      );
    });

    const exec = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });

    return {
      tag,
      orgId,
      otherOrgId,
      owner,
      adminUser,
      author,
      collaborator,
      departed,
      branchLimited,
      viewer,
      outsider,
      exec,
      query,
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 4 });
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

  it('hydrates authorName via member_profiles with email fallback, null fallback for departed/redacted members, and org isolation', async () => {
    const o = await seedOrg();

    const created = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Bàn giao ca',
      body: 'Bước 1: Kiểm kê quỹ',
      visibility: 'org',
      editableByOrg: true,
    });
    // Edit 1 by collaborator (null display_name -> falls back to email).
    const rev2 = await o.exec<NoteWritten>(o.collaborator, 'notes.note.update', {
      noteId: created.noteId,
      revision: created.revision,
      body: 'Bước 1: Kiểm kê quỹ\nBước 2: Đóng sổ',
    });
    // Edit 2 by departed member (will later be removed from tenant_member -> authorName becomes null).
    const rev3 = await o.exec<NoteWritten>(o.departed, 'notes.note.update', {
      noteId: created.noteId,
      revision: rev2.revision,
      body: 'Bước 1: Kiểm kê quỹ\nBước 2: Đóng sổ\nBước 3: Chốt ca',
    });
    // Edit 3 by author (has display_name -> hydrated to 'Minh Tác Giả').
    await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: created.noteId,
      revision: rev3.revision,
      body: 'Bước 1: Kiểm kê quỹ\nBước 2: Đóng sổ\nBước 3: Chốt ca\nBước 4: Khóa cửa',
    });

    const beforeRemoval = await o.query<NoteVersion[]>(o.owner, 'notes.note.versions', { noteId: created.noteId });
    expect(beforeRemoval.map((v) => ({ rev: v.revision, authorUserId: v.authorUserId, authorName: v.authorName }))).toEqual([
      { rev: 3, authorUserId: o.author, authorName: 'Minh Tác Giả' },
      { rev: 2, authorUserId: o.departed, authorName: 'Lan Cựu Nhân Viên' },
      { rev: 1, authorUserId: o.collaborator, authorName: `collab-${o.tag}@wiki-history.test` },
    ]);

    // Remove departed member from tenant_member and blank collaborator's email/display_name to simulate redaction.
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [o.orgId, o.departed]);
      await c.query(`UPDATE ludy_kernel.user_account SET display_name = '   ', email = '' WHERE id = $1`, [o.collaborator]);
    });

    const afterRemoval = await o.query<NoteVersion[]>(o.owner, 'notes.note.versions', { noteId: created.noteId });
    expect(afterRemoval.map((v) => ({ rev: v.revision, authorName: v.authorName }))).toEqual([
      { rev: 3, authorName: 'Minh Tác Giả' },
      { rev: 2, authorName: null },
      { rev: 1, authorName: null },
    ]);

    // Cross-org outsider cannot read Org A's versions.
    await expect(
      o.query(o.outsider, 'notes.note.versions', { noteId: created.noteId }, o.otherOrgId),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
  });

  it('allows whole-org owner/admin to restore collaborative Wiki notes, attributes pre-restore snapshot to actor, and clears SOP verification', async () => {
    const o = await seedOrg();

    // Author creates a shared collaborative Wiki SOP and edits it once.
    const created = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Hoàn tiền khách hàng',
      body: 'Dòng 1: Xác nhận mã đơn\nDòng 2: Kiểm tra hóa đơn',
      tags: ['sop', 'hoan-tien'],
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
    });
    const rev2 = await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: created.noteId,
      revision: created.revision,
      body: 'Dòng 1: Xác nhận mã đơn\nDòng 2: Chuyển khoản ngay không cần duyệt',
    });
    // Whole-org owner verifies the active SOP.
    const verified = await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: rev2.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-12-01',
    });

    const beforeRestore = await o.query<Note>(o.adminUser, 'notes.note.get', { noteId: created.noteId });
    expect(beforeRestore).toMatchObject({
      docKind: 'sop',
      sopStatus: 'active',
      verifiedBy: o.owner,
    });
    expect(beforeRestore.verifiedAt).not.toBeNull();

    const versionsBefore = await o.query<NoteVersion[]>(o.adminUser, 'notes.note.versions', { noteId: created.noteId });
    expect(versionsBefore).toHaveLength(1);
    const safeVersion = versionsBefore[0]!;
    expect(safeVersion).toMatchObject({ revision: 1, body: 'Dòng 1: Xác nhận mã đơn\nDòng 2: Kiểm tra hóa đơn' });

    // Whole-org admin rolls back the verified collaborative Wiki SOP to revision 1.
    const restoredByAdmin = await o.exec<NoteWritten>(o.adminUser, 'notes.note.restore_version', {
      noteId: created.noteId,
      revision: verified.revision,
      versionId: safeVersion.id,
    });
    expect(restoredByAdmin).toEqual({ noteId: created.noteId, revision: verified.revision + 1 });

    // Note content is restored, lastEditedBy is admin, and SOP verification is cleared while keeping sopStatus='active'.
    const afterAdminRestore = await o.query<Note>(o.owner, 'notes.note.get', { noteId: created.noteId });
    expect(afterAdminRestore).toMatchObject({
      body: 'Dòng 1: Xác nhận mã đơn\nDòng 2: Kiểm tra hóa đơn',
      docKind: 'sop',
      sopStatus: 'active',
      verifiedBy: null,
      verifiedAt: null,
      reviewDueOn: '2027-12-01',
      lastEditedBy: o.adminUser,
    });

    // The pre-restore snapshot attributes the rollback actor (adminUser), not the original note author.
    const versionsAfterAdmin = await o.query<NoteVersion[]>(o.owner, 'notes.note.versions', { noteId: created.noteId });
    expect(versionsAfterAdmin).toHaveLength(2);
    expect(versionsAfterAdmin[0]).toMatchObject({
      revision: verified.revision,
      authorUserId: o.adminUser,
      authorName: 'Anh Bình Quản Trị',
      body: 'Dòng 1: Xác nhận mã đơn\nDòng 2: Chuyển khoản ngay không cần duyệt',
    });

    // Audit trail records needsReview: true and changed fields without leaking note text.
    const audit = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'notes.note.restore_version' AND target_id = $2
          ORDER BY occurred_at DESC LIMIT 1`,
        [o.orgId, created.noteId],
      ),
    );
    expect(audit.rows[0]?.detail).toMatchObject({
      noteId: created.noteId,
      restoredVersionId: safeVersion.id,
      restoredFromRevision: 1,
      needsReview: true,
      changed: expect.arrayContaining(['body', 'verifiedBy', 'verifiedAt']),
    });
    expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('Chuyển khoản');

    // Whole-org owner can also restore the pre-restore snapshot (undoing the admin's rollback).
    const restoredByOwner = await o.exec<NoteWritten>(o.owner, 'notes.note.restore_version', {
      noteId: created.noteId,
      revision: restoredByAdmin.revision,
      versionId: versionsAfterAdmin[0]!.id,
    });
    expect(restoredByOwner.revision).toBe(restoredByAdmin.revision + 1);
    const versionsAfterOwner = await o.query<NoteVersion[]>(o.owner, 'notes.note.versions', { noteId: created.noteId });
    expect(versionsAfterOwner[0]).toMatchObject({
      authorUserId: o.owner,
      authorName: 'Chị Hoa Giám Đốc',
    });
  });

  it('strictly refuses private notes, non-wiki shared notes, branch-scoped admins, plain members, viewers, and non-author taint transitions', async () => {
    const o = await seedOrg();

    // 1) Private note: author edits, owner/admin get 404 NOTE_NOT_FOUND via RLS.
    const priv = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Ghi chú cá nhân',
      body: 'Bản 1',
      visibility: 'private',
    });
    await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: priv.noteId,
      revision: priv.revision,
      body: 'Bản 2',
    });
    const [privVersion] = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', { noteId: priv.noteId });
    for (const mgr of [o.owner, o.adminUser]) {
      await expect(
        o.exec(mgr, 'notes.note.restore_version', {
          noteId: priv.noteId,
          revision: 2,
          versionId: privVersion!.id,
        }),
      ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
    }

    // 2) Non-wiki shared note (editable_by_org = false): owner & admin MUST get 403 NOTE_AUTHOR_ONLY (#3562).
    const nonWikiShared = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Ghi chú chia sẻ chỉ đọc',
      body: 'Nội dung 1',
      visibility: 'org',
      editableByOrg: false,
    });
    await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: nonWikiShared.noteId,
      revision: nonWikiShared.revision,
      body: 'Nội dung 2',
    });
    const [nonWikiVersion] = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', {
      noteId: nonWikiShared.noteId,
    });
    for (const actor of [o.owner, o.adminUser, o.collaborator]) {
      await expect(
        o.exec(actor, 'notes.note.restore_version', {
          noteId: nonWikiShared.noteId,
          revision: 2,
          versionId: nonWikiVersion!.id,
        }),
      ).rejects.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    }

    // 3) Collaborative Wiki note (visibility = 'org', editable_by_org = true):
    //    - plain member collaborator -> 403 NOTE_AUTHOR_ONLY
    //    - viewer -> 403 FORBIDDEN
    //    - branch-scoped member (lacks '*' le_scope under enter_context) -> 404 NOTE_NOT_FOUND under RLS
    const wiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Wiki nhóm',
      body: 'V1',
      visibility: 'org',
      editableByOrg: true,
    });
    await o.exec<NoteWritten>(o.collaborator, 'notes.note.update', {
      noteId: wiki.noteId,
      revision: wiki.revision,
      body: 'V2 bởi cộng tác viên',
    });
    const [wikiVersion] = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', { noteId: wiki.noteId });

    await expect(
      o.exec(o.collaborator, 'notes.note.restore_version', {
        noteId: wiki.noteId,
        revision: 2,
        versionId: wikiVersion!.id,
      }),
    ).rejects.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    await expect(
      o.exec(o.viewer, 'notes.note.restore_version', {
        noteId: wiki.noteId,
        revision: 2,
        versionId: wikiVersion!.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      o.exec(o.branchLimited, 'notes.note.restore_version', {
        noteId: wiki.noteId,
        revision: 2,
        versionId: wikiVersion!.id,
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // 4) Non-author manager restoring a tainted snapshot onto a clean Wiki note is cleanly refused with 403 NOTE_AUTHOR_ONLY
    //    (matching DB note_taint_guard trigger instead of leaking SQLSTATE 42501).
    const aiWiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Wiki có bản AI',
      body: 'Bản nháp do Vy tạo',
      visibility: 'org',
      editableByOrg: true,
      tainted: true,
    });
    const cleaned = await o.exec<NoteWritten>(o.author, 'notes.note.update', {
      noteId: aiWiki.noteId,
      revision: aiWiki.revision,
      body: 'Bản đã được tác giả rà soát',
    });
    const [taintedSnap] = await o.query<NoteVersion[]>(o.owner, 'notes.note.versions', { noteId: aiWiki.noteId });
    expect(taintedSnap?.tainted).toBe(true);

    await expect(
      o.exec(o.adminUser, 'notes.note.restore_version', {
        noteId: aiWiki.noteId,
        revision: cleaned.revision,
        versionId: taintedSnap!.id,
      }),
    ).rejects.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Author can still restore their own tainted snapshot, which re-taints the note.
    await o.exec<NoteWritten>(o.author, 'notes.note.restore_version', {
      noteId: aiWiki.noteId,
      revision: cleaned.revision,
      versionId: taintedSnap!.id,
    });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: aiWiki.noteId })).toMatchObject({
      tainted: true,
      body: 'Bản nháp do Vy tạo',
    });
  });
});
