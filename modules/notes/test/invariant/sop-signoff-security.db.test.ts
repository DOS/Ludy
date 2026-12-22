// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for SOP revision sign-off stamps (Wave 37D Slice 2, #11751):
//   1) Author / org owner|admin RBAC on `notes.note.set_sop_status` and cross-org RLS isolation.
//   2) DB trigger `b_note_sop_guard` blocks non-author/non-admin forgery and partial clearing of sign-off columns.
//   3) DB trigger `b_note_sop_guard` enforces tamper-evidence on raw SQL `title`/`body` edits of verified SOPs.
//   4) Legacy 2-column clear (`verified_by = NULL, verified_at = NULL`) cascades all 3 stamp columns to NULL.
//   5) CHECK constraint `note_sop_signoff_ck` enforces revision bounds, SHA-256 format, note length, and pair atomicity.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteWritten } from '@ludy/kernel-contract';
import { DomainError, Runtime, mintContextToken } from '@ludy/kernel-runtime';
import { notesCommands, notesManifest, notesQueries } from '../../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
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

suite('notes SOP sign-off RBAC, DB trigger tamper-evidence, CHECK, and cross-org invariants (#11751)', () => {
  const dbName = `ludy_test_notes_signoff_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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

  it('blocks forgery/partial clear, auto-clears stamps on raw SQL text edits, enforces CHECK invariants, and isolates orgs', async () => {
    const tag = randomUUID().slice(0, 8);
    const makeUser = (roleTag: string, displayName: string) =>
      upsertIdentity(db, {
        issuer: 'sop-signoff-inv',
        subject: `${roleTag}-${tag}`,
        email: `${roleTag}-${tag}@sop-inv.test`,
        name: displayName,
      });

    const owner = await makeUser('owner', 'Anh Chủ');
    const adminUser = await makeUser('admin', 'Chị Quản trị');
    const author = await makeUser('author', 'An Tác giả');
    const collaborator = await makeUser('collab', 'Minh Cộng tác');
    const outsider = await makeUser('outsider', 'Người Ngoài');

    const { orgId } = await createOrg(rt, asUser(owner), `Signoff Inv Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider), `Other Inv Org ${tag}`);

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgId, adminUser, author, collaborator],
      );
    });

    const exec = <O>(userId: string, name: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId: targetOrgId });

    const sop = await exec<NoteWritten>(author, 'notes.note.create', {
      title: 'SOP Bảo mật dữ liệu',
      body: 'Không chia sẻ mật khẩu qua chat.',
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
      sopStatus: 'active',
    });

    // 1. Non-author, non-admin wiki collaborator cannot sign off via command.
    expect(
      await catchDomain(() =>
        exec(collaborator, 'notes.note.set_sop_status', {
          noteId: sop.noteId,
          expectedRevision: sop.revision,
          docKind: 'sop',
          sopStatus: 'active',
          signoffNote: 'Giả mạo chữ ký',
        }),
      ),
    ).toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // 2. Cross-org outsider receives uniform 404 NOTE_NOT_FOUND.
    expect(
      await catchDomain(() =>
        exec(
          outsider,
          'notes.note.set_sop_status',
          { noteId: sop.noteId, expectedRevision: sop.revision, docKind: 'sop', sopStatus: 'active' },
          otherOrgId,
        ),
      ),
    ).toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // 3. Raw SQL forgery attempts by wiki collaborator are blocked by b_note_sop_guard (42501).
    const forgeSha = await outcome(
      inUserSql(orgId, collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = $2 WHERE id = $1`, [sop.noteId, 'a'.repeat(64)]),
      ),
    );
    expect(forgeSha).toMatchObject({ ok: false, code: '42501' });
    if (!forgeSha.ok) expect(forgeSha.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    const forgeNote = await outcome(
      inUserSql(orgId, collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = 'Giả mạo' WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(forgeNote).toMatchObject({ ok: false, code: '42501' });
    if (!forgeNote.ok) expect(forgeNote.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    const adminSigned = await exec<NoteWritten>(adminUser, 'notes.note.set_sop_status', {
      noteId: sop.noteId,
      expectedRevision: sop.revision,
      docKind: 'sop',
      sopStatus: 'active',
      signoffNote: 'Ghi chú thật của quản trị viên',
    });

    const partialClear = await outcome(
      inUserSql(orgId, collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = NULL WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(partialClear).toMatchObject({ ok: false, code: '42501' });
    if (!partialClear.ok) expect(partialClear.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    const forgeRevBump = await outcome(
      inUserSql(orgId, collaborator, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_revision = $2 WHERE id = $1`, [sop.noteId, adminSigned.revision]),
      ),
    );
    expect(forgeRevBump).toMatchObject({ ok: false, code: '42501' });
    if (!forgeRevBump.ok) expect(forgeRevBump.message).toContain('NOTES_SOP_AUTHOR_OR_MANAGER_ONLY');

    // 4. Tamper-evidence at DB trigger level: raw SQL body/title edit by collaborator or author atomically clears all 5 columns.
    const rawBodyTamper = await outcome(
      inUserSql(orgId, collaborator, async (c) => {
        const res = await c.query<{
          verified_by: string | null;
          verified_at: Date | null;
          verified_revision: number | null;
          verified_content_sha256: string | null;
          verified_signoff_note: string | null;
        }>(
          `UPDATE ludy_notes.note
              SET body = 'Sửa trực tiếp qua SQL'
            WHERE id = $1
            RETURNING verified_by, verified_at, verified_revision, verified_content_sha256, verified_signoff_note`,
          [sop.noteId],
        );
        return res.rows[0];
      }),
    );
    expect(rawBodyTamper).toMatchObject({
      ok: true,
      value: {
        verified_by: null,
        verified_at: null,
        verified_revision: null,
        verified_content_sha256: null,
        verified_signoff_note: null,
      },
    });

    // 5. Legacy 2-column clear (`verified_by = NULL, verified_at = NULL`) cascades all 3 new stamp columns to NULL.
    const legacyTwoColClear = await outcome(
      inUserSql(orgId, collaborator, async (c) => {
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

    // 6. CHECK constraint `note_sop_signoff_ck` blocks invalid values even for authorized writers.
    const badRev = await outcome(
      inUserSql(orgId, author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_revision = revision + 5 WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(badRev).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const badSha = await outcome(
      inUserSql(orgId, author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = 'NOT-HEX' WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(badSha).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const badNoteLen = await outcome(
      inUserSql(orgId, author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_signoff_note = $2 WHERE id = $1`, [sop.noteId, 'x'.repeat(301)]),
      ),
    );
    expect(badNoteLen).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const halfStamp = await outcome(
      inUserSql(orgId, author, (c) =>
        c.query(`UPDATE ludy_notes.note SET verified_content_sha256 = NULL WHERE id = $1`, [sop.noteId]),
      ),
    );
    expect(halfStamp).toMatchObject({ ok: false, code: '23514', constraint: 'note_sop_signoff_ck' });

    const stampWithoutVerifiedAt = await outcome(
      inUserSql(orgId, author, (c) =>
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
});
