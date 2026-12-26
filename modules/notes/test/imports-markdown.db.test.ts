// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for notes.note.import_markdown (#11750, Wave 37D Slice 1):
// forced private visibility and tainted=true, notebook auto-creation/reuse and NOTEBOOKS_MAX enforcement,
// batched [[Page Title]] wikilink resolution into linked_note_ids, skipDuplicates (DB + intra-batch + Vietnamese
// case folding), strict human-user/RBAC 403 guards (extension tokens, viewers, agents), cross-member and cross-org
// RLS isolation, idempotency replay, and metadata-only zero-content audit logging.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  NOTEBOOKS_MAX,
  type MarkdownImportResult,
  type Note,
  type NoteSummary,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesManifest, notesQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('notes.note.import_markdown on PostgreSQL 17 (#11750)', () => {
  const dbName = `ludy_test_notes_md_import_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const asExtensionUser = (userId: string, tokenId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    extension: { tokenId, scopes: ['notes'] },
  });

  const identity = (prefix: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@notes-md-import.example`,
      name: prefix,
    });

  async function createTestOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Notes MD Import ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const otherMember = await identity('other');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, member, otherMember, viewer],
    );
    return { orgId, owner, member, otherMember, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(
    o: OrgCtx,
    name: string,
    input: unknown,
    actor: Actor = asUser(o.member),
    idempotencyKey = randomUUID(),
  ) => rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.member)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, notesManifest.tables] }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('imports Notion/Markdown/DOCX notes as private + tainted, creates/reuses notebooks, resolves [[Wikilinks]], isolates via RLS, and writes metadata-only audit', async () => {
    const o = await createTestOrg();
    const privateTitle = 'Private Payroll SOP';
    const privateBody = 'Internal salary band handbook link to [[Leave Handbook]]';
    const privateTag = 'payroll-tag';
    const privateNotebook = 'HR Private Folder';

    const result = await exec<MarkdownImportResult>(o, 'notes.note.import_markdown', {
      sourceKind: 'notion_zip',
      notes: [
        {
          title: privateTitle,
          body: privateBody,
          tags: [privateTag, privateTag],
          notebookName: privateNotebook,
          createdAt: '2026-05-01T08:00:00.000Z',
          updatedAt: '2026-05-02T09:30:00.000Z',
        },
        {
          title: 'Leave Handbook',
          body: 'Annual leave policy.',
          tags: ['hr'],
          notebookName: privateNotebook.toLowerCase(),
        },
        {
          title: 'Root Memo',
          body: 'Unfiled memo.',
          tags: [],
          notebookName: null,
        },
      ],
    });

    expect(result.sourceKind).toBe('notion_zip');
    expect(result.importedNotes).toBe(3);
    expect(result.createdNotebooks).toBe(1);
    expect(result.reusedNotebooks).toBe(0);
    expect(result.skippedDuplicates).toBe(0);
    expect(result.noteIds).toHaveLength(3);
    expect(result.notebookIds).toHaveLength(1);

    const firstId = result.noteIds[0]!;
    const secondId = result.noteIds[1]!;

    // Verify stored row properties and batched [[Wikilink]] resolution.
    const firstNote = await query<Note>(o, 'notes.note.get', { noteId: firstId }, asUser(o.member));
    expect(firstNote.visibility).toBe('private');
    expect(firstNote.tainted).toBe(true);
    expect(firstNote.tags).toEqual([privateTag]);
    expect(firstNote.notebookId).toBe(result.notebookIds[0]);
    expect(firstNote.createdAt).toBe('2026-05-01T08:00:00.000Z');
    expect(firstNote.updatedAt).toBe('2026-05-02T09:30:00.000Z');

    const outgoing = await query<NoteSummary[]>(o, 'notes.note.outgoing_links', { noteId: firstId }, asUser(o.member));
    expect(outgoing.map((n) => n.id)).toEqual([secondId]);

    // RLS isolation: neither another member nor the org owner can read private imported notes.
    const otherList = await query<NoteSummary[]>(o, 'notes.note.list', { view: 'mine' }, asUser(o.otherMember));
    expect(otherList).toHaveLength(0);
    const ownerShared = await query<NoteSummary[]>(o, 'notes.note.list', { view: 'shared' }, asUser(o.owner));
    expect(ownerShared).toHaveLength(0);
    await expect(query<Note>(o, 'notes.note.get', { noteId: firstId }, asUser(o.owner))).rejects.toThrow(DomainError);

    // Zero-content audit log verification.
    const auditRes = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'notes.note.import_markdown'
        ORDER BY occurred_at DESC LIMIT 1`,
      [o.orgId],
    );
    expect(auditRes.rows).toHaveLength(1);
    const detail = auditRes.rows[0]!.detail;
    expect(detail).toMatchObject({
      sourceKind: 'notion_zip',
      importedNotes: 3,
      createdNotebooks: 1,
      reusedNotebooks: 0,
      skippedDuplicates: 0,
      visibility: 'private',
      tainted: true,
    });
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain(privateTitle);
    expect(serialized).not.toContain('Internal salary band handbook');
    expect(serialized).not.toContain(privateTag);
    expect(serialized).not.toContain(privateNotebook);

    // Second import reuses existing notebook and respects skipDuplicates (including Vietnamese Đ/đ).
    const dupRes = await exec<MarkdownImportResult>(o, 'notes.note.import_markdown', {
      sourceKind: 'docx',
      skipDuplicates: true,
      notes: [
        { title: privateTitle.toLowerCase(), body: 'Duplicate', tags: [], notebookName: privateNotebook },
        { title: 'Đơn nghỉ phép', body: 'First VN note', tags: [], notebookName: privateNotebook },
        { title: 'đơn nghỉ phép', body: 'Intra-batch duplicate', tags: [], notebookName: privateNotebook },
        { title: privateTitle, body: 'Same title in unfiled is not duplicate', tags: [], notebookName: null },
      ],
    });
    expect(dupRes.sourceKind).toBe('docx');
    expect(dupRes.importedNotes).toBe(2);
    expect(dupRes.skippedDuplicates).toBe(2);
    expect(dupRes.createdNotebooks).toBe(0);
    expect(dupRes.reusedNotebooks).toBe(1);
  });

  it('rejects extension tokens, viewers, and agent actors with 403 FORBIDDEN, and enforces cross-org isolation', async () => {
    const o1 = await createTestOrg();
    const o2 = await createTestOrg();

    const payload = {
      sourceKind: 'markdown' as const,
      notes: [{ title: 'Blocked', body: 'No access', tags: [] }],
    };

    // Valid active extension token with 'notes' scope must still be rejected 403 FORBIDDEN (human-only).
    const extTokenId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Clipper', ARRAY['notes'], now(), now() + interval '7 days', $3)`,
      [o1.orgId, extTokenId, o1.owner, randomBytes(32)],
    );
    await expect(exec(o1, 'notes.note.import_markdown', payload, asExtensionUser(o1.owner, extTokenId))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Viewer role rejected 403
    await expect(exec(o1, 'notes.note.import_markdown', payload, asUser(o1.viewer))).rejects.toMatchObject({
      status: 403,
    });

    // Agent actor rejected 403
    await expect(
      exec(o1, 'notes.note.import_markdown', payload, { type: 'agent', agentId: randomUUID(), runId: randomUUID() }),
    ).rejects.toMatchObject({
      status: 403,
    });

    // Cross-org targetNotebookId rejected
    const o2Nb = await exec<{ notebookId: string }>(
      o2,
      'notes.notebook.create',
      { name: 'Org2 Private', visibility: 'private' },
      asUser(o2.owner),
    );
    await expect(
      exec(
        o1,
        'notes.note.import_markdown',
        { ...payload, targetNotebookId: o2Nb.notebookId },
        asUser(o1.owner),
      ),
    ).rejects.toThrow(DomainError);
  });

  it('supports targetNotebookId, ignoreFileNotebooks, idempotency replay, and NOTEBOOKS_MAX cap', async () => {
    const o = await createTestOrg();
    const nb = await exec<{ notebookId: string }>(
      o,
      'notes.notebook.create',
      { name: 'Target Box', visibility: 'private' },
      asUser(o.owner),
    );

    const idemKey = randomUUID();
    const first = await exec<MarkdownImportResult>(
      o,
      'notes.note.import_markdown',
      {
        sourceKind: 'markdown',
        targetNotebookId: nb.notebookId,
        notes: [{ title: 'Idempotent Note', body: 'Hello', tags: ['v1'], notebookName: 'Ignored Folder' }],
      },
      asUser(o.owner),
      idemKey,
    );
    const replay = await exec<MarkdownImportResult>(
      o,
      'notes.note.import_markdown',
      {
        sourceKind: 'markdown',
        targetNotebookId: nb.notebookId,
        notes: [{ title: 'Idempotent Note', body: 'Hello', tags: ['v1'], notebookName: 'Ignored Folder' }],
      },
      asUser(o.owner),
      idemKey,
    );
    expect(replay).toEqual(first);
    expect(first.notebookIds).toEqual([nb.notebookId]);
    expect(first.createdNotebooks).toBe(0);

    // ignoreFileNotebooks places notes unfiled even when notebookName is present.
    const unfiled = await exec<MarkdownImportResult>(
      o,
      'notes.note.import_markdown',
      {
        sourceKind: 'markdown',
        ignoreFileNotebooks: true,
        notes: [{ title: 'Unfiled Note', body: 'Body', tags: [], notebookName: 'Should Not Be Created' }],
      },
      asUser(o.owner),
    );
    expect(unfiled.createdNotebooks).toBe(0);
    expect(unfiled.notebookIds).toEqual([]);
    const unfiledNote = await query<Note>(o, 'notes.note.get', { noteId: unfiled.noteIds[0]! }, asUser(o.owner));
    expect(unfiledNote.notebookId).toBeNull();

    // Enforce NOTEBOOKS_MAX cap cleanly.
    const fillNotes = Array.from({ length: NOTEBOOKS_MAX }, (_, idx) => ({
      title: `Cap Note ${idx}`,
      body: 'x',
      tags: [],
      notebookName: `Cap Notebook ${idx}`,
    }));
    await expect(
      exec<MarkdownImportResult>(
        o,
        'notes.note.import_markdown',
        { sourceKind: 'notion_zip', notes: fillNotes },
        asUser(o.owner),
      ),
    ).rejects.toMatchObject({
      code: 'NOTEBOOK_LIMIT_REACHED',
      status: 422,
    });

    const nbList = await query<{ notebooks: NotebookSummary[] }>(o, 'notes.notebook.list', {}, asUser(o.owner));
    expect(nbList.notebooks).toHaveLength(1); // Transaction rolled back on NOTEBOOKS_MAX failure.
  });

  it('preserves cross-batch forward [[Wikilinks]] across two batches when a note has both an in-batch and a forward link', async () => {
    const o = await createTestOrg();

    // Batch 1 contains Note A linking to BOTH Note B (in Batch 1) and Note C (arriving in Batch 2).
    const batch1 = await exec<MarkdownImportResult>(
      o,
      'notes.note.import_markdown',
      {
        sourceKind: 'notion_zip',
        notes: [
          { title: 'CrossBatch A', body: 'Links to [[CrossBatch B]] and [[CrossBatch C]].', tags: [] },
          { title: 'CrossBatch B', body: 'Sibling in batch 1.', tags: [] },
        ],
      },
      asUser(o.member),
    );
    const noteAId = batch1.noteIds[0]!;
    const noteBId = batch1.noteIds[1]!;

    // Batch 2 imports Note C.
    const batch2 = await exec<MarkdownImportResult>(
      o,
      'notes.note.import_markdown',
      {
        sourceKind: 'notion_zip',
        notes: [{ title: 'CrossBatch C', body: 'Arrived in batch 2, back to [[CrossBatch A]].', tags: [] }],
      },
      asUser(o.member),
    );
    const noteCId = batch2.noteIds[0]!;

    // Because Note A had an unresolved forward link during Batch 1, its linked_note_ids stayed empty
    // so read-time fallback resolves BOTH CrossBatch B and CrossBatch C once Batch 2 commits.
    const outgoingA = await query<NoteSummary[]>(o, 'notes.note.outgoing_links', { noteId: noteAId }, asUser(o.member));
    expect(outgoingA.map((n) => n.id).sort()).toEqual([noteBId, noteCId].sort());

    const backlinksC = await query<NoteSummary[]>(o, 'notes.note.backlinks', { noteId: noteCId }, asUser(o.member));
    expect(backlinksC.map((n) => n.id)).toEqual([noteAId]);
  });
});
