// SPDX-License-Identifier: AGPL-3.0-only
// ludy_notes.note_meta (#7656, #7647 step 2): the metadata of a member's live notes for the member-bound MCP grant, kept by a trigger on ludy_notes.note and never by a command.
// Pins: it follows every create, edit, pin, archive, trash, restore and delete of a note; it holds the ten listed columns and never the body; ludy_tenant cannot write it; an agent context can
// write neither it nor human notes (the agent write guard, with no allowlist entry on note_meta); unreviewed MCP AI draft notes (ludy.notes.draft_write, #6826) insert cleanly without triggering
// an agent write to note_meta and join note_meta once a human edits/reviews them; a person reads their own rows only; and the backfill rebuilds a missing row without touching a present one.
// PostgreSQL 17 integration test; set LUDY_TEST_ADMIN_URL to a superuser URL, each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteWritten } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const COLUMNS = ['archived_at', 'author_user_id', 'created_at', 'id', 'notebook_id', 'org_id', 'pinned', 'tags', 'title', 'updated_at'];
const BODY = 'BODY7656 the text of the note never reaches the metadata';

suite('ludy_notes.note_meta: the trigger-kept metadata of a member\'s notes (#7656)', () => {
  const dbName = `ludy_test_notes_meta_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let runtime: Runtime;
  const pools: pg.Pool[] = [];
  let orgId = '';
  const users = { owner: '', alice: '', bob: '' };
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcpCompanyActor = (userId: string, grantId: string, scopes: readonly string[]): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy test client', scopes, kind: 'company' },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const metaOf = async (noteId: string) =>
    admin(async (c) => (await c.query<Record<string, unknown>>('SELECT * FROM ludy_notes.note_meta WHERE org_id = $1 AND id = $2', [orgId, noteId])).rows);
  const create = (who: keyof typeof users, input: Record<string, unknown>) =>
    runtime.execute<NoteWritten>('notes.note.create', { title: 'Ghi chu', body: BODY, ...input }, { actor: asUser(users[who]), orgId });
  const run = (who: keyof typeof users, name: string, input: unknown) => runtime.execute<NoteWritten>(name, input, { actor: asUser(users[who]), orgId });

  // A statement run as the given sealed context: the superuser writes the context (as the entries do), then the session runs as ludy_tenant or as the owner.
  async function sealed<T>(ctx: Record<string, unknown>, role: 'ludy_tenant' | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
      if (role) await c.query(`SET LOCAL ROLE ${role}`);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }
  const personCtx = (who: keyof typeof users) => ({ v: 1, org: orgId, actor: 'user', user: users[who], role: 'member', le_scope: ['*'], flags: [] });
  const agentCtx = () => ({ v: 1, org: orgId, actor: 'agent', user: null, role: 'member', agent: randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [] });
  const mcpNotesDraftCtx = (grantId: string) => ({
    v: 1,
    org: orgId,
    actor: 'agent',
    user: null,
    role: 'owner',
    agent: grantId,
    run: null,
    position: null,
    module: 'notes',
    max_risk: 'R1',
    tainted: true,
    le_scope: ['*'],
    flags: [],
    kind: 'mcp_notes_draft_write',
    grantor: users.owner,
    scope: 'ludy.notes.draft_write',
  });
  const code = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return null;
    } catch (error) {
      return error as { code?: string; message: string };
    }
  };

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
    const pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.example.com' }), ...notesQueries],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'notes-meta-test', subject: key, email: `${key}@example.com`, name: key });
    }
    orgId = (await createOrg(runtime, asUser(users.owner), 'Cong ty Ghi Chu')).orgId;
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgId, users.alice, users.bob]),
    );
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('holds exactly the ten listed columns, none of them the body', async () => {
    const cols = await admin(async (c) =>
      (await c.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'ludy_notes' AND table_name = 'note_meta' ORDER BY 1`)).rows.map((r) => r.column_name),
    );
    expect(cols).toEqual(COLUMNS);
    const written = await create('alice', { title: 'Hop dong A', tags: ['hop-dong'] });
    const rows = await metaOf(written.noteId);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('BODY7656');
  });

  it('follows the note: create, edit, pin, archive, trash, restore and delete', async () => {
    const note = await create('alice', { title: 'Lich hop', tags: ['a'] });
    const id = note.noteId;
    expect((await metaOf(id))[0]).toMatchObject({ author_user_id: users.alice, title: 'Lich hop', tags: ['a'], pinned: false, archived_at: null });

    await run('alice', 'notes.note.update', { noteId: id, revision: note.revision, title: 'Lich hop moi', tags: ['a', 'b'] });
    expect((await metaOf(id))[0]).toMatchObject({ title: 'Lich hop moi', tags: ['a', 'b'] });

    await run('alice', 'notes.note.pin', { noteId: id });
    expect((await metaOf(id))[0]).toMatchObject({ pinned: true });
    await run('alice', 'notes.note.archive', { noteId: id });
    expect((await metaOf(id))[0]?.archived_at).not.toBeNull();

    // A trashed note is no note: its row is gone at once, and comes back with the note.
    await run('alice', 'notes.note.delete', { noteId: id });
    expect(await metaOf(id)).toHaveLength(0);
    await run('alice', 'notes.note.restore', { noteId: id });
    const back = await metaOf(id);
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ title: 'Lich hop moi', archived_at: null, pinned: true });

    // The purge and the trash sweep delete the note itself: the foreign key takes the row with it.
    await admin((c) => c.query('DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2', [orgId, id]));
    expect(await metaOf(id)).toHaveLength(0);
  });

  it('is written by the trigger alone: ludy_tenant holds no INSERT, UPDATE, DELETE or TRUNCATE on it', async () => {
    const note = await create('alice', { title: 'Chi doc' });
    const privileges = await admin(async (c) =>
      (
        await c.query<{ p: string; ok: boolean }>(
          `SELECT p, pg_catalog.has_table_privilege('ludy_tenant', 'ludy_notes.note_meta', p) AS ok FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`,
        )
      ).rows,
    );
    expect(Object.fromEntries(privileges.map((r) => [r.p, r.ok]))).toEqual({ SELECT: true, INSERT: false, UPDATE: false, DELETE: false, TRUNCATE: false });
    const attempts = [
      `UPDATE ludy_notes.note_meta SET title = 'doi' WHERE id = '${note.noteId}'`,
      `DELETE FROM ludy_notes.note_meta WHERE id = '${note.noteId}'`,
      `INSERT INTO ludy_notes.note_meta (org_id, id, author_user_id, title, created_at, updated_at) VALUES ('${orgId}', '${randomUUID()}', '${users.alice}', 'x', now(), now())`,
    ];
    for (const text of attempts) {
      const error = await sealed(personCtx('alice'), 'ludy_tenant', (c) => code(() => c.query(text)));
      expect(error?.code, text).toBe('42501');
    }
  });

  it('is refused to an agent context, as the notes are (no entry on the agent write allowlist)', async () => {
    const note = await create('alice', { title: 'Khong cho agent' });
    const writes = [
      `UPDATE ludy_notes.note_meta SET title = 'agent' WHERE id = '${note.noteId}'`,
      `DELETE FROM ludy_notes.note_meta WHERE id = '${note.noteId}'`,
      `INSERT INTO ludy_notes.note_meta (org_id, id, author_user_id, title, created_at, updated_at) VALUES ('${orgId}', '${randomUUID()}', '${users.alice}', 'x', now(), now())`,
      `UPDATE ludy_notes.note SET pinned = NOT pinned WHERE id = '${note.noteId}'`,
      `DELETE FROM ludy_notes.note WHERE id = '${note.noteId}'`,
    ];
    // Run as the table owner, so that neither a missing grant nor row security can be what refuses: only the guard can.
    for (const text of writes) {
      const error = await sealed(agentCtx(), null, (c) => code(() => c.query(text)));
      expect(error?.message, text).toContain('AGENT_FORBIDDEN');
    }
    expect(await metaOf(note.noteId)).toHaveLength(1);
  });

  it('keeps unreviewed MCP AI drafts (#6826) out of note_meta without breaking draft_create, and syncs them once a human edits', async () => {
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Uy test client', 'mcp.example.com', ARRAY['ludy.read', 'ludy.notes.draft_write'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, grantId, users.owner, `client-${grantId}`, `oauth-${grantId}`],
      ),
    );

    // Direct writes to ludy_notes.note_meta remain refused even in mcp_notes_draft_write context (not on mcp_write_row_ok).
    const directInsert = await sealed(mcpNotesDraftCtx(grantId), null, (c) =>
      code(() =>
        c.query(
          `INSERT INTO ludy_notes.note_meta (org_id, id, author_user_id, title, created_at, updated_at) VALUES ($1, $2, $3, 'direct', now(), now())`,
          [orgId, randomUUID(), users.owner],
        ),
      ),
    );
    expect(directInsert?.message).toContain('AGENT_FORBIDDEN');

    // Creating an AI draft note via notes.mcp.draft_create succeeds cleanly without firing an agent write to note_meta.
    const created = await runtime.execute<{ noteId: string | null; revision: number | null; created: boolean }>(
      'notes.mcp.draft_create',
      {
        reportMonth: '2026-11',
        title: 'Bao cao Marketing thang 11/2026',
        body: 'Noi dung nhap tu Uy',
        tags: ['marketing'],
      },
      { actor: mcpCompanyActor(users.owner, grantId, ['ludy.read', 'ludy.notes.draft_write']), orgId },
    );
    expect(created.created).toBe(true);
    expect(created.noteId).toBeTruthy();
    const draftId = created.noteId as string;

    // Unreviewed tainted MCP draft stays out of note_meta.
    expect(await metaOf(draftId)).toHaveLength(0);

    // Once the grantor reviews and edits the draft (clearing tainted in a user context), z_note_meta syncs it into note_meta.
    await run('owner', 'notes.note.update', { noteId: draftId, revision: 1, title: 'Bao cao Marketing thang 11/2026 (Da duyet)' });
    const synced = await metaOf(draftId);
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ author_user_id: users.owner, title: 'Bao cao Marketing thang 11/2026 (Da duyet)', tags: ['marketing'] });
  });

  it('shows a person their own rows and nobody else\'s', async () => {
    const mine = await create('alice', { title: 'Cua Alice' });
    const theirs = await create('bob', { title: 'Cua Bob', visibility: 'org' });
    const ids = async (who: keyof typeof users) =>
      sealed(personCtx(who), 'ludy_tenant', async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_notes.note_meta')).rows.map((r) => r.id));
    const alice = await ids('alice');
    expect(alice).toContain(mine.noteId);
    expect(alice).not.toContain(theirs.noteId);
    const bob = await ids('bob');
    expect(bob).toContain(theirs.noteId);
    expect(bob).not.toContain(mine.noteId);
  });

  it('backfills a missing row and leaves a present one alone', async () => {
    const note = await create('bob', { title: 'Thieu dong' });
    await admin((c) => c.query('DELETE FROM ludy_notes.note_meta WHERE org_id = $1 AND id = $2', [orgId, note.noteId]));
    expect(await metaOf(note.noteId)).toHaveLength(0);
    // The migration's backfill, run again: idempotent.
    const backfill = `INSERT INTO ludy_notes.note_meta (org_id, id, author_user_id, notebook_id, title, tags, pinned, created_at, updated_at, archived_at)
      SELECT n.org_id, n.id, n.author_user_id, n.notebook_id, n.title, n.tags, n.pinned, n.created_at, n.updated_at, n.archived_at FROM ludy_notes.note n
      WHERE n.deleted_at IS NULL AND NOT (n.actor_origin = 'mcp' AND n.tainted IS TRUE)
      ON CONFLICT (org_id, id) DO NOTHING`;
    await admin((c) => c.query(backfill));
    await admin((c) => c.query(backfill));
    expect(await metaOf(note.noteId)).toHaveLength(1);
    const total = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(
            `SELECT (SELECT count(*) FROM ludy_notes.note WHERE deleted_at IS NULL AND NOT (actor_origin = 'mcp' AND tainted IS TRUE)) - (SELECT count(*) FROM ludy_notes.note_meta) AS n`,
          )
        ).rows[0],
    );
    expect(Number(total?.n)).toBe(0);
  });
});
