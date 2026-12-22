// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37D Slice 2 (Refs #11751): PostgreSQL 17 integration, trigger security, CHECK constraint,
// collaborator content-edit trust-downgrade (#8870), PDPL personal-data find/erase, and PII audit
// redaction tests for tamper-evident SOP revision sign-off stamps
// (`verified_revision`, `verified_content_sha256`, `verified_signoff_note`).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  NOTE_SOP_SIGNOFF_NOTE_MAX,
  zNoteSetSopStatus,
  type Note,
  type NoteSummary,
  type NoteVersion,
  type NoteWritten,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, mintContextToken } from '@ludy/kernel-runtime';
import { computeSopContentSha256, notesCommands, notesManifest, notesQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type QueryClient = Awaited<ReturnType<Pool['connect']>>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function contextToken(userId: string, orgId: string): string {
  return mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
    userId,
    orgId,
    sessionId: null,
    aal: 'aal1',
    mfaAt: null,
  });
}

describe('SOP sign-off contract & digest unit checks (#11751)', () => {
  it('produces deterministic domain-separated 64-hex SHA-256 digests without title/body boundary ambiguity', () => {
    const h1 = computeSopContentSha256('SOP A\nB', 'Body C');
    const h2 = computeSopContentSha256('SOP A', 'B\nBody C');
    const hCrLf = computeSopContentSha256('SOP A\r\nB', 'Body C\r\n');
    const hLf = computeSopContentSha256('SOP A\nB', 'Body C\n');
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(h2);
    expect(hCrLf).toBe(hLf);
  });

  it('validates signoffNote length, trims whitespace, normalizes blank to null, and restricts to active SOPs', () => {
    const noteId = randomUUID();
    const ok = zNoteSetSopStatus.parse({
      noteId,
      expectedRevision: 1,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: '  Đã duyệt bản mới  ',
    });
    expect(ok.signoffNote).toBe('Đã duyệt bản mới');

    const blank = zNoteSetSopStatus.parse({
      noteId,
      expectedRevision: 1,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: '   ',
    });
    expect(blank.signoffNote).toBeNull();

    expect(() =>
      zNoteSetSopStatus.parse({
        noteId,
        expectedRevision: 1,
        docKind: 'sop',
        sopStatus: 'active',
        signoffNote: 'a'.repeat(NOTE_SOP_SIGNOFF_NOTE_MAX + 1),
      }),
    ).toThrow();

    expect(() =>
      zNoteSetSopStatus.parse({
        noteId,
        expectedRevision: 1,
        docKind: 'sop',
        sopStatus: 'draft',
        signoffNote: 'Cannot attach to draft',
      }),
    ).toThrow();

    expect(() =>
      zNoteSetSopStatus.parse({
        noteId,
        expectedRevision: 1,
        docKind: 'note',
        signoffNote: 'Cannot attach to note',
      }),
    ).toThrow();
  });
});

suite('Wave 37D Slice 2 (#11751): tamper-evident SOP revision sign-off stamp on PG17', () => {
  const dbName = `ludy_test_notes_sop_signoff_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function inUserSql<T>(orgId: string, userId: string, fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  const outcome = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: { code?: string; constraint?: string; message?: string }) => ({
        ok: false as const,
        code: error.code ?? '',
        constraint: error.constraint ?? '',
        message: error.message ?? '',
      }),
    );

  async function catchDomain(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
    try {
      await fn();
      throw new Error('Expected DomainError');
    } catch (error) {
      if (error instanceof DomainError) return { code: error.code, status: error.status };
      throw error;
    }
  }

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const makeUser = (roleTag: string, displayName: string) =>
      upsertIdentity(db, {
        issuer: 'sop-signoff-test',
        subject: `${roleTag}-${tag}`,
        email: `${roleTag}-${tag}@sop-signoff.test`,
        name: displayName,
      });

    const owner = await makeUser('owner', 'Anh Chủ');
    const adminUser = await makeUser('admin', 'Chị Quản trị');
    const author = await makeUser('author', 'An Tác giả');
    const collaborator = await makeUser('collab', 'Minh Cộng tác');
    const outsider = await makeUser('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(rt, asUser(owner), `Signoff Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider), `Other Signoff Org ${tag}`);

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgId, adminUser, author, collaborator],
      );
    });

    const exec = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });
    const query = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });

    return { orgId, otherOrgId, owner, adminUser, author, collaborator, outsider, exec, query };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await rootPool.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootPool.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrlObj.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, notesManifest.tables] }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
  }, 300_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), adminPool?.end()]);
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootPool.end();
    }
  });

  it('stamps reviewed revision, SHA-256, and PII-redacted sign-off note; clears all 5 columns on collaborator edit, version restore, and Vy accept', async () => {
    const o = await seedOrg();
    const initialTitle = 'SOP Duyệt chi nội bộ';
    const initialBody = '# Bước 1\nKiểm tra hóa đơn VAT trước khi thanh toán.';
    const piiSignoffNote = 'Đã duyệt cùng kế toán trưởng Nguyễn Thị Lan - số nội bộ 0901234567';

    const created = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: initialTitle,
      body: initialBody,
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
      sopStatus: 'draft',
    });

    // 1. Org admin signs off reviewed revision (created.revision = 1) with optional sign-off note.
    const signed = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: created.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-09-01',
      signoffNote: `  ${piiSignoffNote}  `,
    });
    const expectedSha = computeSopContentSha256(initialTitle, initialBody);

    const afterSign = await o.query<Note>(o.collaborator, 'notes.note.get', { noteId: created.noteId });
    expect(afterSign).toMatchObject({
      docKind: 'sop',
      sopStatus: 'active',
      revision: signed.revision,
      verifiedBy: o.adminUser,
      verifiedByName: 'Chị Quản trị',
      verifiedRevision: created.revision,
      verifiedContentSha256: expectedSha,
      verifiedSignoffNote: piiSignoffNote,
    });
    expect(afterSign.verifiedAt).not.toBeNull();

    const listHit = (await o.query<NoteSummary[]>(o.collaborator, 'notes.note.list', { view: 'shared', docKind: 'sop' })).find(
      (item) => item.id === created.noteId,
    );
    expect(listHit).toMatchObject({
      verifiedRevision: created.revision,
      verifiedContentSha256: expectedSha,
      verifiedSignoffNote: piiSignoffNote,
    });

    // Audit payload records internal stamp fields only and NEVER leaks verifiedSignoffNote PII.
    const signAuditRows = await withAdmin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'notes.note.set_sop_status' AND target_id = $2
            ORDER BY occurred_at DESC LIMIT 1`,
          [o.orgId, created.noteId],
        )
      ).rows,
    );
    const signAuditDetail = signAuditRows[0]?.detail ?? {};
    expect(signAuditDetail).toMatchObject({
      verifiedBy: o.adminUser,
      verifiedRevision: created.revision,
      verifiedContentSha256: expectedSha,
      hasSignoffNote: true,
    });
    const auditSerialized = JSON.stringify(signAuditDetail);
    expect(auditSerialized).not.toContain('Nguyễn Thị Lan');
    expect(auditSerialized).not.toContain('0901234567');
    expect(auditSerialized).not.toContain(piiSignoffNote);

    // 2. Metadata-only reviewDueOn update preserves the tamper-evident stamp and satisfies verified_revision <= revision.
    const dueUpdated = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: signed.revision,
      docKind: 'sop',
      reviewDueOn: '2027-12-01',
    });
    expect(dueUpdated.revision).toBe(signed.revision + 1);
    const afterDue = await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId });
    expect(afterDue).toMatchObject({
      reviewDueOn: '2027-12-01',
      verifiedRevision: created.revision,
      verifiedContentSha256: expectedSha,
      verifiedSignoffNote: piiSignoffNote,
    });

    // 3. Wiki collaborator edits body (#8870): succeeds and atomically clears all 5 verification columns.
    const collabEdit = await o.exec<NoteWritten>(o.collaborator, 'notes.note.update', {
      noteId: created.noteId,
      revision: dueUpdated.revision,
      body: `${initialBody}\n# Bước 2\nBổ sung xác nhận thủ quỹ.`,
    });
    const afterCollabEdit = await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId });
    expect(afterCollabEdit).toMatchObject({
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-12-01',
      verifiedBy: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
      lastEditedBy: o.collaborator,
    });

    const editAudit = await withAdmin(async (c) =>
      (
        await c.query<{ detail: { needsReview?: boolean; changed?: string[] } }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'notes.note.update' AND target_id = $2
            ORDER BY occurred_at DESC LIMIT 1`,
          [o.orgId, created.noteId],
        )
      ).rows[0]?.detail,
    );
    expect(editAudit).toMatchObject({
      needsReview: true,
      changed: expect.arrayContaining([
        'body',
        'verifiedBy',
        'verifiedAt',
        'verifiedRevision',
        'verifiedContentSha256',
        'verifiedSignoffNote',
      ]),
    });

    // 4. Re-sign then restore an older version -> clears all 5 columns.
    const resigned = await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: collabEdit.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Đã duyệt bản có bước thủ quỹ',
    });
    expect(
      (await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId })).verifiedRevision,
    ).toBe(collabEdit.revision);

    const versions = await o.query<NoteVersion[]>(o.author, 'notes.note.versions', { noteId: created.noteId });
    const firstSnapshot = versions.find((v) => v.body === initialBody);
    expect(firstSnapshot).toBeDefined();

    const restored = await o.exec<NoteWritten>(o.author, 'notes.note.restore_version', {
      noteId: created.noteId,
      revision: resigned.revision,
      versionId: firstSnapshot!.id,
    });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId })).toMatchObject({
      verifiedBy: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });

    // 5. Re-sign then accept a Vy summary -> clears all 5 columns.
    const resigned2 = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: restored.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Duyệt trước khi tóm tắt',
    });
    const accepted = await o.exec<NoteWritten>(o.author, 'notes.note.accept_summary', {
      noteId: created.noteId,
      revision: resigned2.revision,
      mode: 'append',
      summary: 'Tóm tắt nhanh các bước kiểm tra hóa đơn.',
      bullets: ['Kiểm tra VAT'],
    });
    expect(await o.query<Note>(o.author, 'notes.note.get', { noteId: created.noteId })).toMatchObject({
      verifiedBy: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
      tainted: true,
    });

    // 6. Demoting a signed SOP to plain note clears all 5 columns and passes CHECK constraints.
    const resigned3 = await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: accepted.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Sắp chuyển về ghi chú',
    });
    await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: created.noteId,
      expectedRevision: resigned3.revision,
      docKind: 'note',
    });
    expect(await o.query<Note>(o.owner, 'notes.note.get', { noteId: created.noteId })).toMatchObject({
      docKind: 'note',
      sopStatus: null,
      verifiedBy: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });
  });

  it('blocks non-author/non-admin forgery at DB trigger level, preserves legacy 2-column clear cascade, enforces CHECK invariants, and isolates orgs', async () => {
    const o = await seedOrg();
    const sop = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Bảo mật dữ liệu',
      body: 'Không chia sẻ mật khẩu qua chat.',
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
      sopStatus: 'active',
    });

    // Direct create as active SOP stamps revision 1 + SHA-256 automatically and records audit proof.
    const initial = await o.query<Note>(o.author, 'notes.note.get', { noteId: sop.noteId });
    const expectedSha = computeSopContentSha256('SOP Bảo mật dữ liệu', 'Không chia sẻ mật khẩu qua chat.');
    expect(initial).toMatchObject({
      verifiedBy: o.author,
      verifiedRevision: 1,
      verifiedContentSha256: expectedSha,
      verifiedSignoffNote: null,
    });
    const createAudit = await withAdmin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'notes.note.create' AND target_id = $2
            ORDER BY occurred_at DESC LIMIT 1`,
          [o.orgId, sop.noteId],
        )
      ).rows[0]?.detail,
    );
    expect(createAudit).toMatchObject({
      verifiedBy: o.author,
      verifiedRevision: 1,
      verifiedContentSha256: expectedSha,
      hasSignoffNote: false,
    });

    // Non-author, non-admin wiki collaborator cannot call set_sop_status.
    expect(
      await catchDomain(() =>
        o.exec(o.collaborator, 'notes.note.set_sop_status', {
          noteId: sop.noteId,
          expectedRevision: sop.revision,
          docKind: 'sop',
          sopStatus: 'active',
          signoffNote: 'Giả mạo chữ ký',
        }),
      ),
    ).toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Cross-org outsider sees NOTE_NOT_FOUND.
    expect(
      await catchDomain(() =>
        o.exec(
          o.outsider,
          'notes.note.set_sop_status',
          { noteId: sop.noteId, expectedRevision: sop.revision, docKind: 'sop', sopStatus: 'active' },
          o.otherOrgId,
        ),
      ),
    ).toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // Raw SQL forgery attempts by wiki collaborator are blocked by b_note_sop_guard trigger (42501).
    const forgeSha = await outcome(
      inUserSql(o.orgId, o.collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = $2 WHERE id = $1`, [sop.noteId, 'a'.repeat(64)]),
      ),
    );
    expect(forgeSha).toMatchObject({ ok: false, code: '42501' });
    if (!forgeSha.ok) expect(forgeSha.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    const forgeNote = await outcome(
      inUserSql(o.orgId, o.collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = 'Giả mạo' WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(forgeNote).toMatchObject({ ok: false, code: '42501' });
    if (!forgeNote.ok) expect(forgeNote.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    // Admin signs off with a note so collaborator tests run on a fully stamped row.
    const adminSigned = await o.exec<NoteWritten>(o.adminUser, 'notes.note.set_sop_status', {
      noteId: sop.noteId,
      expectedRevision: sop.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Ghi chú thật của quản trị viên',
    });

    // Partial clear by collaborator (leaving verified_by/verified_at non-null) is blocked!
    const partialClear = await outcome(
      inUserSql(o.orgId, o.collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = NULL WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(partialClear).toMatchObject({ ok: false, code: '42501' });
    if (!partialClear.ok) expect(partialClear.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    const forgeRevBump = await outcome(
      inUserSql(o.orgId, o.collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_revision = $2 WHERE id = $1`, [sop.noteId, adminSigned.revision]),
      ),
    );
    expect(forgeRevBump).toMatchObject({ ok: false, code: '42501' });
    if (!forgeRevBump.ok) expect(forgeRevBump.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    // Legacy 2-column clear (`verified_by = NULL, verified_at = NULL`) cascades all 3 new stamp columns to NULL.
    const legacyTwoColClear = await outcome(
      inUserSql(o.orgId, o.collaborator, async (c) => {
        const res = await c.query<{
          verified_revision: number | null;
          verified_content_sha256: string | null;
          verified_signoff_note: string | null;
        }>(
          `UPDATE ludy_notes.note
              SET verified_by = NULL, verified_at = NULL
            WHERE id = $1
            RETURNING verified_revision, verified_content_sha256, verified_signoff_note`,
          [sop.noteId],
        );
        return res.rows[0];
      }),
    );
    expect(legacyTwoColClear).toMatchObject({
      ok: true,
      value: { verified_revision: null, verified_content_sha256: null, verified_signoff_note: null },
    });

    // CHECK constraint `note_sop_signoff_ck` blocks invalid values even for authorized writers.
    const badRev = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_revision = revision + 5 WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(badRev).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const badSha = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = 'NOT-HEX' WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(badSha).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const badNoteLen = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = $2 WHERE id = $1`, [sop.noteId, 'x'.repeat(301)]),
      ),
    );
    expect(badNoteLen).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const halfStamp = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = NULL WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(halfStamp).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const stampWithoutVerifiedAt = await outcome(
      inUserSql(o.orgId, o.author, (c) =>
        c.query(
          `UPDATE ludy_notes.note
              SET verified_at = NULL, verified_revision = 1, verified_content_sha256 = $2
            WHERE id = $1`,
          [sop.noteId, 'b'.repeat(64)],
        ),
      ),
    );
    expect(stampWithoutVerifiedAt).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });
  });

  it('supports PDPL find and erase on verified_signoff_note and clears sign-off stamps when erasure redacts SOP body', async () => {
    const o = await seedOrg();
    const noteOnlyPhone = '0912345678';
    const bodyPhone = '0987654321';

    // 1. Shared SOP with PII ONLY in verified_signoff_note -> find locates it, erase redacts verified_signoff_note in place.
    const sopNoteOnly = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Liên hệ nhà cung cấp',
      body: 'Kiểm tra danh sách nhà cung cấp được duyệt.',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: sopNoteOnly.noteId,
      expectedRevision: sopNoteOnly.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: `Đã xác nhận qua số ${noteOnlyPhone}`,
    });

    // Private SOP with PII ONLY in verified_signoff_note -> counted in private_matches.
    const privateSop = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Riêng tư',
      body: 'Ghi chú nội bộ riêng.',
      visibility: 'private',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    await o.exec<NoteWritten>(o.author, 'notes.note.set_sop_status', {
      noteId: privateSop.noteId,
      expectedRevision: privateSop.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: `Chốt cùng hotline ${noteOnlyPhone}`,
    });

    const foundSignoff = await rt.execute<{
      matches: Array<{ column: string }>;
      privateItems: Array<{ authorUserId: string; notes: number; todos: number }> | null;
    }>('kernel.personal_data.find', { value: noteOnlyPhone }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(foundSignoff.matches.some((m) => m.column === 'ludy_notes.note.verified_signoff_note')).toBe(true);
    expect(foundSignoff.privateItems?.some((p) => p.authorUserId === o.author && p.notes >= 1)).toBe(true);

    const erasedSignoff = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: noteOnlyPhone },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(
      erasedSignoff.erased.some((e) => e.column === 'ludy_notes.note.verified_signoff_note' && e.rows >= 1),
    ).toBe(true);

    const afterSignoffErase = await o.query<Note>(o.owner, 'notes.note.get', { noteId: sopNoteOnly.noteId });
    expect(afterSignoffErase.verifiedSignoffNote).not.toContain(noteOnlyPhone);
    expect(afterSignoffErase.verifiedAt).not.toBeNull();
    expect(afterSignoffErase.verifiedRevision).toBe(sopNoteOnly.revision);

    // 2. Shared SOP with PII in body -> erase redacts body AND clears all 5 verification columns so no stale hash survives.
    const sopWithBodyPii = await o.exec<NoteWritten>(o.author, 'notes.note.create', {
      title: 'SOP Xử lý sự cố',
      body: `Gọi ngay cho kỹ thuật viên ${bodyPhone} khi hệ thống lỗi.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    await o.exec<NoteWritten>(o.owner, 'notes.note.set_sop_status', {
      noteId: sopWithBodyPii.noteId,
      expectedRevision: sopWithBodyPii.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Đã duyệt bản chính thức',
    });

    await rt.execute(
      'kernel.personal_data.erase',
      { value: bodyPhone },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterBodyErase = await o.query<Note>(o.owner, 'notes.note.get', { noteId: sopWithBodyPii.noteId });
    expect(afterBodyErase.body).not.toContain(bodyPhone);
    expect(afterBodyErase).toMatchObject({
      verifiedBy: null,
      verifiedAt: null,
      verifiedRevision: null,
      verifiedContentSha256: null,
      verifiedSignoffNote: null,
    });
  });
});
