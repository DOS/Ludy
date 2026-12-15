// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18A Slice 1 (Refs #8532, Refs #8531): PostgreSQL 17 integration, RLS, and privacy tests for
// SOP Status Lifecycle (`doc_kind`, `sop_status`, `review_due_on`, `verified_by`, `verified_at`),
// indexed 2-way [[Wikilinks]] (`linked_note_ids` GIN index), `notes.note.backlinks`, and `notes.note.outgoing_links`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Note, NoteSummary, NoteVersion, NoteWritten } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 18A Slice 1 (#8532, #8531): SOP lifecycle, review-due tracking & 2-way [[Wikilinks]] on PG17', () => {
  const dbName = `ludy_test_notes_sop_wiki_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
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
      upsertIdentity(db, { issuer: 'notes-sop', subject: `${name}-${tag}`, email: `${name}-${tag}@sop.test`, name: displayName });
    const owner = await user('owner', 'Anh Chủ');
    const adminUser = await user('admin', 'Chị Quản trị');
    const author = await user('author', 'An Tác giả');
    const member = await user('member', 'Minh Cộng tác');
    const viewer = await user('viewer', 'Khách Xem');
    const limited = await user('limited', 'Kế toán Chi nhánh');
    const outsider = await user('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(app, asUser(owner), `SOP Org ${tag}`);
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
    const u = new URL(adminUrl);
    u.username = 'ludy_app';
    u.password = 'test-app-pw';
    appUrl = u.toString();
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    pools.push(appPool);
    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('supports SOP lifecycle transitions, review-due filtering, verification stamps, and strict RBAC/SQL guard', async () => {
    const o = await seedOrg();

    const created = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Đóng gói và giao hàng',
      body: '# Mục tiêu\nKiểm tra đủ hàng trước khi đóng gói.',
      visibility: 'org',
      editableByOrg: true,
    });
    expect(created.revision).toBe(1);

    // 1. Author promotes to draft SOP.
    const promoted = await o.exec<NoteWritten>(o.author, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: 1,
      docKind: 'sop',
      sopStatus: 'draft',
    });
    expect(promoted.revision).toBe(2);

    const draftNote = await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId });
    expect(draftNote).toMatchObject({
      docKind: 'sop',
      sopStatus: 'draft',
      reviewDueOn: null,
      verifiedBy: null,
      verifiedByName: null,
      verifiedAt: null,
      reviewOverdue: false,
    });

    // 2. Stale expectedRevision returns 409 NOTE_REVISION_CONFLICT.
    expect(
      await catchDomain(() =>
        o.exec(o.author, 'notes.note.set_sop_status', {
          noteId: created.noteId,
          expectedRevision: 1,
          docKind: 'sop',
          sopStatus: 'active',
        }),
      ),
    ).toMatchObject({ code: 'NOTE_REVISION_CONFLICT', status: 409 });

    // 3. Collaborating Wiki member (plain member, non-author) is DENIED on both command and raw SQL!
    expect(
      await catchDomain(() =>
        o.exec(o.member, 'notes.note.set_sop_status', {
          noteId: created.noteId,
          expectedRevision: 2,
          docKind: 'sop',
          sopStatus: 'active',
        }),
      ),
    ).toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    const memberRawSql = await outcome(
      inUserSql(o.orgId, o.member, (c) =>
        c.query(`UPDATE ludy_notes.note SET sop_status = 'active' WHERE id = $1`, [created.noteId]),
      ),
    );
    expect(memberRawSql).toMatchObject({ ok: false, code: '42501' });
    if (!memberRawSql.ok) expect(memberRawSql.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    // Viewer and entity-limited member are also denied.
    expect(
      await catchDomain(() =>
        o.exec(o.viewer, 'notes.note.set_sop_status', {
          noteId: created.noteId,
          expectedRevision: 2,
          docKind: 'sop',
          sopStatus: 'active',
        }),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(
      await catchDomain(() =>
        o.exec(o.limited, 'notes.note.set_sop_status', {
          noteId: created.noteId,
          expectedRevision: 2,
          docKind: 'sop',
          sopStatus: 'active',
        }),
      ),
    ).toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // 4. Org admin verifies the shared SOP with a past review due date -> reviewOverdue = true.
    const verifiedOverdue = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: 2,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2025-01-01',
    });
    expect(verifiedOverdue.revision).toBe(3);

    const activeOverdue = await o.query<Note>(o.member, 'notes.note.get', { noteId: created.noteId });
    expect(activeOverdue).toMatchObject({
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2025-01-01',
      verifiedBy: o.adminUser,
      verifiedByName: 'Chị Quản trị',
      reviewOverdue: true,
    });
    expect(activeOverdue.verifiedAt).not.toBeNull();

    // 5. Filtering in notes.note.list (`docKind: 'sop'` and `sopStatus: 'review_due'`).
    await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Ghi chú họp bình thường',
      body: 'Không phải SOP',
      visibility: 'org',
    });
    const futureSop = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'SOP Đón nhân sự mới',
      body: '# Checklist',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-12-31',
    });

    const allSops = await o.query<NoteSummary[]>(o.member, 'notes.note.list', {
      view: 'shared',
      docKind: 'sop',
    });
    expect(allSops.map((n) => n.id).sort()).toEqual([created.noteId, futureSop.noteId].sort());

    const dueSops = await o.query<NoteSummary[]>(o.member, 'notes.note.list', {
      view: 'shared',
      docKind: 'sop',
      sopStatus: 'review_due',
    });
    expect(dueSops.map((n) => n.id)).toEqual([created.noteId]);

    // 6. Owner re-verifies with future date -> reviewOverdue clears, verifiedBy updates to owner.
    const reverified = await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: 3,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-06-30',
    });
    expect(reverified.revision).toBe(4);
    const dueAfterReverify = await o.query<NoteSummary[]>(o.member, 'notes.note.list', {
      view: 'shared',
      docKind: 'sop',
      sopStatus: 'review_due',
    });
    expect(dueAfterReverify).toEqual([]);

    // 7. Author demotes SOP back to regular note -> clears all 4 SOP columns.
    const demoted = await o.exec<NoteWritten>(o.author, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: 4,
      docKind: 'note',
    });
    expect(demoted.revision).toBe(5);
    const plainAfter = await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId });
    expect(plainAfter).toMatchObject({
      docKind: 'note',
      sopStatus: null,
      reviewDueOn: null,
      verifiedBy: null,
      verifiedByName: null,
      verifiedAt: null,
      reviewOverdue: false,
    });

    // 8. DB CHECK constraints reject malformed SOP state and self/null linked_note_ids.
    const badSopCheck = await outcome(
      admin((c) =>
        c.query(`UPDATE ludy_notes.note SET doc_kind = 'note', sop_status = 'active' WHERE id = $1`, [created.noteId]),
      ),
    );
    expect(badSopCheck).toMatchObject({ ok: false, code: '23514' });

    const badSelfLink = await outcome(
      admin((c) =>
        c.query(`UPDATE ludy_notes.note SET linked_note_ids = ARRAY[$1::uuid] WHERE id = $1`, [created.noteId]),
      ),
    );
    expect(badSelfLink).toMatchObject({ ok: false, code: '23514' });

    const badNullLink = await outcome(
      admin((c) =>
        c.query(`UPDATE ludy_notes.note SET linked_note_ids = ARRAY[NULL::uuid] WHERE id = $1`, [created.noteId]),
      ),
    );
    expect(badNullLink).toMatchObject({ ok: false, code: '23514' });
  });

  it('clears the verification of an SOP when its text is edited, by the author or a collaborator, keeps it active, and keeps the guard for everything else (#8870)', async () => {
    const o = await seedOrg();
    const created = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Nhận hàng',
      body: '# Các bước\n1. Kiểm tra niêm phong.',
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
    });
    const setStatus = async (revision: number, sopStatus: 'draft' | 'active', reviewDueOn: string | null = '2027-09-01') =>
      o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
        noteId: created.noteId,
        expectedRevision: revision,
        docKind: 'sop',
        sopStatus,
        reviewDueOn,
      });
    const get = () => o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId });
    const editAudits = () =>
      admin(async (c) =>
        (
          await c.query<{ detail: { needsReview?: boolean; changed?: string[] } }>(
            `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.note.update' AND target_id = $2 ORDER BY occurred_at`,
            [o.orgId, created.noteId],
          )
        ).rows,
      );

    // A tags-only edit of an active, verified SOP is not a content change: it stays verified.
    const verified = await setStatus(created.revision, 'active');
    const tagged = await o.exec<NoteWritten>(o.member, 'notes.note.update', { noteId: created.noteId, revision: verified.revision, tags: ['kho'] });
    expect(await get()).toMatchObject({ docKind: 'sop', sopStatus: 'active', verifiedBy: o.adminUser });

    // A collaborator (not the author) edits the text: the guard lets the clearing through, the SOP stays active but unverified, the editor is recorded.
    const edited = await o.exec<NoteWritten>(o.member, 'notes.note.update', { noteId: created.noteId, revision: tagged.revision, body: '# Các bước\n1. Kiểm tra niêm phong.\n2. Chụp ảnh lô hàng.' });
    const afterCollaborator = await get();
    expect(afterCollaborator.body).toContain('Chụp ảnh lô hàng');
    expect(afterCollaborator).toMatchObject({ docKind: 'sop', sopStatus: 'active', verifiedBy: null, verifiedAt: null, reviewDueOn: '2027-09-01', lastEditedBy: o.member });
    const collaboratorAudit = (await editAudits()).at(-1)!.detail;
    expect(collaboratorAudit).toMatchObject({ needsReview: true, changed: expect.arrayContaining(['body', 'verifiedBy', 'verifiedAt']) });
    expect(collaboratorAudit.changed).not.toContain('sopStatus');

    // Verified again, then the author edits the title: the author's own edit clears it too.
    const reverified = await setStatus(edited.revision, 'active');
    expect(await get()).toMatchObject({ sopStatus: 'active', verifiedBy: o.adminUser });
    const authorEdit = await o.exec<NoteWritten>(o.author, 'notes.note.update', { noteId: created.noteId, revision: reverified.revision, title: 'SOP Nhận hàng (bản 2)' });
    expect(await get()).toMatchObject({ title: 'SOP Nhận hàng (bản 2)', sopStatus: 'active', verifiedBy: null, verifiedAt: null, lastEditedBy: o.author });

    // An edit of an unverified SOP adds nothing to clear, a draft SOP stays draft, and a plain note never gets SOP fields.
    const noClear = await o.exec<NoteWritten>(o.member, 'notes.note.update', { noteId: created.noteId, revision: authorEdit.revision, body: 'Chỉnh tiếp bản hai.' });
    expect((await editAudits()).at(-1)!.detail.needsReview).toBeUndefined();
    const draftRev = await setStatus(noClear.revision, 'draft');
    await o.exec<NoteWritten>(o.member, 'notes.note.update', { noteId: created.noteId, revision: draftRev.revision, body: 'Bản nháp tiếp tục chỉnh sửa.' });
    expect(await get()).toMatchObject({ docKind: 'sop', sopStatus: 'draft', verifiedBy: null });
    const plain = await o.exec<NoteWritten>(o.author, 'notes.note.create', { title: 'Ghi chú thường', body: 'a', visibility: 'org', editableByOrg: true });
    await o.exec<NoteWritten>(o.member, 'notes.note.update', { noteId: plain.noteId, revision: plain.revision, body: 'b' });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: plain.noteId })).toMatchObject({ docKind: 'note', sopStatus: null, verifiedBy: null });

    // The guard still refuses a collaborator everything but clearing the verifier on an unchanged status: verifying, a new review date, a status change, a change of kind.
    const refusedFor = async (sqlText: string) => {
      const refused = await outcome(inUserSql(o.orgId, o.member, (c) => c.query(sqlText, [created.noteId])));
      expect(refused, sqlText).toMatchObject({ ok: false, code: '42501' });
      if (!refused.ok) expect(refused.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');
    };
    for (const sqlText of [
      `UPDATE ludy_notes.note SET sop_status = 'active', verified_by = '${o.member}', verified_at = now() WHERE id = $1`,
      `UPDATE ludy_notes.note SET sop_status = 'active', verified_by = NULL, verified_at = NULL WHERE id = $1`,
      `UPDATE ludy_notes.note SET review_due_on = '2030-01-01' WHERE id = $1`,
      `UPDATE ludy_notes.note SET sop_status = 'archived' WHERE id = $1`,
      `UPDATE ludy_notes.note SET doc_kind = 'note', sop_status = NULL, review_due_on = NULL WHERE id = $1`,
    ]) {
      await refusedFor(sqlText);
    }

    // On a verified active SOP a collaborator can clear the verifier and nothing else: not alongside a status change, a new date or a verifier of their own.
    await setStatus((await get()).revision, 'active');
    const clearOnly = await outcome(
      inUserSql(o.orgId, o.member, (c) => c.query(`UPDATE ludy_notes.note SET verified_by = NULL, verified_at = NULL WHERE id = $1`, [created.noteId])),
    );
    expect(clearOnly.ok).toBe(true);
    for (const sqlText of [
      `UPDATE ludy_notes.note SET sop_status = 'draft', verified_by = NULL, verified_at = NULL WHERE id = $1`,
      `UPDATE ludy_notes.note SET verified_by = NULL, verified_at = NULL, review_due_on = '2031-01-01' WHERE id = $1`,
      `UPDATE ludy_notes.note SET verified_by = '${o.member}', verified_at = now() WHERE id = $1`,
      `UPDATE ludy_notes.note SET sop_status = 'archived', verified_by = NULL, verified_at = NULL WHERE id = $1`,
    ]) {
      await refusedFor(sqlText);
    }
  });

  it('syncs indexed 2-way [[Wikilinks]] for authors and Wiki editors while strictly isolating private notes', async () => {
    const o = await seedOrg();

    const sopA = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Thanh toán nhà cung cấp',
      body: '# Bước 1\nKiểm tra hóa đơn VAT.',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
    });

    const aliceSecret = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Bảng lương bí mật của An',
      body: 'Ghi chú riêng tư có nhắc tới [[SOP Thanh toán nhà cung cấp]].',
      visibility: 'private',
    });

    const sharedWiki = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Sổ tay vận hành chung',
      body: 'Tham chiếu [[SOP Thanh toán nhà cung cấp]] và thử nhắc [[Bảng lương bí mật của An]].',
      visibility: 'org',
      editableByOrg: true,
    });

    // Privacy check 1: Org note `sharedWiki` MUST ONLY persist `sopA.noteId` in `linked_note_ids`, NEVER `aliceSecret.noteId`!
    const storedWikiLinks = await admin(async (c) => {
      const { rows } = await c.query<{ linked_note_ids: string[] }>(
        `SELECT linked_note_ids FROM ludy_notes.note WHERE id = $1`,
        [sharedWiki.noteId],
      );
      return rows[0]?.linked_note_ids ?? [];
    });
    expect(storedWikiLinks).toEqual([sopA.noteId]);
    expect(storedWikiLinks).not.toContain(aliceSecret.noteId);

    // Privacy check 2: Alice sees BOTH `aliceSecret` and `sharedWiki` as backlinks of `sopA`,
    // while Bob, Owner, and Admin see ONLY `sharedWiki` (zero count, zero title, zero ID of `aliceSecret`).
    const aliceBacklinks = await o.query<NoteSummary[]>(o.author, 'notes.note.backlinks', { noteId: sopA.noteId });
    expect(aliceBacklinks.map((n) => n.id).sort()).toEqual([aliceSecret.noteId, sharedWiki.noteId].sort());

    for (const caller of [o.member, o.owner, o.adminUser]) {
      const backlinks = await o.query<NoteSummary[]>(caller, 'notes.note.backlinks', { noteId: sopA.noteId });
      expect(backlinks.map((n) => n.id)).toEqual([sharedWiki.noteId]);
      expect(JSON.stringify(backlinks)).not.toContain('Bảng lương bí mật');
      expect(JSON.stringify(backlinks)).not.toContain(aliceSecret.noteId);
    }

    // Outgoing links: Bob sees `[sopA]` on `sharedWiki`, and gets uniform 404 on `aliceSecret`.
    const bobOutgoing = await o.query<NoteSummary[]>(o.member, 'notes.note.outgoing_links', { noteId: sharedWiki.noteId });
    expect(bobOutgoing.map((n) => n.id)).toEqual([sopA.noteId]);
    expect(bobOutgoing[0]?.docKind).toBe('sop');

    const bobProbePriv = await catchDomain(() =>
      o.query(o.member, 'notes.note.outgoing_links', { noteId: aliceSecret.noteId }),
    );
    const bobProbeRandom = await catchDomain(() =>
      o.query(o.member, 'notes.note.outgoing_links', { noteId: randomUUID() }),
    );
    expect(bobProbePriv).toEqual(bobProbeRandom);
    expect(bobProbePriv).toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // Cross-org isolation: outsider in otherOrgId gets uniform 404.
    expect(
      await catchDomain(() =>
        o.query(o.outsider, 'notes.note.outgoing_links', { noteId: sharedWiki.noteId }, o.otherOrgId),
      ),
    ).toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // Collaborative Wiki editor (Bob) updates `sharedWiki` to link to a new shared SOP B -> `linked_note_ids` syncs via `note_update` RLS!
    const sopB = await o.exec<NoteWritten>(o.owner, 'notes.note.create', {
      title: 'SOP Đối soát công nợ',
      body: '# Đối soát cuối tháng',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
    });

    await o.exec<NoteWritten>(o.member, 'notes.note.update', {
      noteId: sharedWiki.noteId,
      revision: sharedWiki.revision,
      body: 'Cập nhật bởi Minh: xem [[SOP Thanh toán nhà cung cấp]] và [[SOP Đối soát công nợ]].',
    });

    const wikiOutgoingAfter = await o.query<NoteSummary[]>(o.member, 'notes.note.outgoing_links', {
      noteId: sharedWiki.noteId,
    });
    expect(wikiOutgoingAfter.map((n) => n.id)).toEqual([sopA.noteId, sopB.noteId]);

    const sopBBacklinks = await o.query<NoteSummary[]>(o.owner, 'notes.note.backlinks', { noteId: sopB.noteId });
    expect(sopBBacklinks.map((n) => n.id)).toEqual([sharedWiki.noteId]);

    // Renaming SOP B keeps backlinks intact via stored UUID in `linked_note_ids`.
    await o.exec<NoteWritten>(o.owner, 'notes.note.update', {
      noteId: sopB.noteId,
      revision: sopB.revision,
      title: 'SOP Đối soát công nợ v2',
    });
    const sopBBacklinksAfterRename = await o.query<NoteSummary[]>(o.member, 'notes.note.backlinks', {
      noteId: sopB.noteId,
    });
    expect(sopBBacklinksAfterRename.map((n) => n.id)).toEqual([sharedWiki.noteId]);

    // Privacy check 3: Promoting a private note that linked to `aliceSecret` from `private` -> `org`
    // immediately strips `aliceSecret.noteId` from `linked_note_ids`!
    const privLinker = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'Ghi chú chuẩn bị chia sẻ',
      body: 'Liên kết tới [[Bảng lương bí mật của An]] và [[SOP Thanh toán nhà cung cấp]].',
      visibility: 'private',
    });
    const beforeShareIds = await admin(async (c) => {
      const { rows } = await c.query<{ linked_note_ids: string[] }>(
        `SELECT linked_note_ids FROM ludy_notes.note WHERE id = $1`,
        [privLinker.noteId],
      );
      return rows[0]?.linked_note_ids ?? [];
    });
    expect(beforeShareIds).toEqual([aliceSecret.noteId, sopA.noteId]);

    await o.exec<NoteWritten>(o.author, 'notes.note.set_visibility', {
      noteId: privLinker.noteId,
      visibility: 'org',
    });
    const afterShareIds = await admin(async (c) => {
      const { rows } = await c.query<{ linked_note_ids: string[] }>(
        `SELECT linked_note_ids FROM ludy_notes.note WHERE id = $1`,
        [privLinker.noteId],
      );
      return rows[0]?.linked_note_ids ?? [];
    });
    expect(afterShareIds).toEqual([sopA.noteId]);
    expect(afterShareIds).not.toContain(aliceSecret.noteId);
  });
  it('clears the verification of an SOP when its text is restored from a version or a Vy summary is inserted, and leaves unverified SOPs and plain notes alone (#8878)', async () => {
    const o = await seedOrg();
    const auditOf = (command: string, noteId: string) =>
      admin(async (c) =>
        (
          await c.query<{ detail: { needsReview?: boolean; changed?: string[] } }>(
            `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND target_id = $3 ORDER BY occurred_at`,
            [o.orgId, command, noteId],
          )
        ).rows,
      );

    // Version restore: a verified SOP whose text is rolled back to an older version is no longer verified.
    const sop = await o.exec<NoteWritten>(o.author, 'notes.note.create', { title: 'SOP Hoàn tiền', body: 'Bản một.', visibility: 'org', docKind: 'sop' });
    const edited = await o.exec<NoteWritten>(o.author, 'notes.note.update', { noteId: sop.noteId, revision: sop.revision, body: 'Bản hai.' });
    const verified = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: sop.noteId,
      expectedRevision: edited.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-09-01',
    });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId })).toMatchObject({ sopStatus: 'active', verifiedBy: o.adminUser });
    const versions = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', { noteId: sop.noteId });
    const first = versions.find((v) => v.body === 'Bản một.');
    expect(first).toBeDefined();
    await o.exec<NoteWritten>(o.author, 'notes.note.restore_version', { noteId: sop.noteId, revision: verified.revision, versionId: first!.id });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId })).toMatchObject({
      body: 'Bản một.',
      docKind: 'sop',
      sopStatus: 'active',
      verifiedBy: null,
      verifiedAt: null,
      reviewDueOn: '2027-09-01',
      lastEditedBy: o.author,
    });
    const restoreAudit = (await auditOf('notes.note.restore_version', sop.noteId)).at(-1)!.detail;
    expect(restoreAudit).toMatchObject({ needsReview: true, changed: expect.arrayContaining(['body', 'verifiedBy', 'verifiedAt']) });

    // Vy summary insert (append): the same SOP, verified again, loses the verification when the summary is added.
    const current = await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId });
    const reverified = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: sop.noteId,
      expectedRevision: current.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-09-01',
    });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId })).toMatchObject({ verifiedBy: o.adminUser });
    await o.exec<NoteWritten>(o.author, 'notes.note.accept_summary', { noteId: sop.noteId, revision: reverified.revision, mode: 'append', summary: 'Tóm tắt do Vy viết.', bullets: ['Một ý chính'] });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId })).toMatchObject({
      docKind: 'sop',
      sopStatus: 'active',
      verifiedBy: null,
      verifiedAt: null,
      tainted: true,
      lastEditedBy: o.author,
    });
    expect((await auditOf('notes.note.accept_summary', sop.noteId)).at(-1)!.detail).toMatchObject({
      needsReview: true,
      changed: expect.arrayContaining(['body', 'tainted', 'verifiedBy', 'verifiedAt']),
    });

    // Both commands are author-only (a plain collaborator is refused, so a collaborator never gets to clear a verification this way); the verification stays.
    const mine = await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId });
    await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', { noteId: sop.noteId, expectedRevision: mine.revision, docKind: 'sop', sopStatus: 'active', reviewDueOn: '2027-09-01' });
    const guarded = await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId });
    expect(guarded.verifiedBy).toBe(o.adminUser);
    expect(
      await catchDomain(() => o.exec(o.member, 'notes.note.accept_summary', { noteId: sop.noteId, revision: guarded.revision, mode: 'append', summary: 'Tóm tắt của người khác.', bullets: [] })),
    ).toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    expect(
      await catchDomain(() => o.exec(o.member, 'notes.note.restore_version', { noteId: sop.noteId, revision: guarded.revision, versionId: first!.id })),
    ).toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId })).toMatchObject({ verifiedBy: o.adminUser, revision: guarded.revision });

    // An unverified SOP and a plain note change as before, with no verification flag.
    const draft = await o.exec<NoteWritten>(o.author, 'notes.note.create', { title: 'SOP Nháp', body: 'a', visibility: 'org', docKind: 'sop' });
    await o.exec<NoteWritten>(o.author, 'notes.note.accept_summary', { noteId: draft.noteId, revision: draft.revision, mode: 'append', summary: 'Tóm tắt.', bullets: [] });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: draft.noteId })).toMatchObject({ docKind: 'sop', sopStatus: 'draft', verifiedBy: null });
    expect((await auditOf('notes.note.accept_summary', draft.noteId)).at(-1)!.detail.needsReview).toBeUndefined();
    const plain = await o.exec<NoteWritten>(o.author, 'notes.note.create', { title: 'Ghi chú thường', body: 'a', visibility: 'org' });
    await o.exec<NoteWritten>(o.author, 'notes.note.accept_summary', { noteId: plain.noteId, revision: plain.revision, mode: 'append', summary: 'Tóm tắt.', bullets: [] });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: plain.noteId })).toMatchObject({ docKind: 'note', sopStatus: null, verifiedBy: null });
    expect((await auditOf('notes.note.accept_summary', plain.noteId)).at(-1)!.detail.needsReview).toBeUndefined();
  });
});
