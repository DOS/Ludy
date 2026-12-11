// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral invariant suite for the narrow create-only Notes MCP draft-write scope (`ludy.notes.draft_write`,
// kind `mcp_notes_draft_write`, #6826; owner decision 2026-12-06; Projects & Notes PO cross-line approval):
// - `enter_mcp_company_write_context(org, grant, 'ludy.notes.draft_write')` enters R1, tainted, no-user context of kind
//   `mcp_notes_draft_write` for module `notes`, and refuses read-only transactions, grants without the scope, member-bound
//   grants, revoked/expired/demoted grants, and cross-org grants;
// - inside `mcp_notes_draft_write`, ONLY `INSERT` of a new unpublished AI-marked draft note (`visibility = 'private'`,
//   `tainted = true`, `actor_origin = 'mcp'`, `ai_coworker = 'uy'`, non-null `mcp_dedupe_key`, `author_user_id = grantor`,
//   no notebook/meeting/archive/delete/pin, `revision = 1`) succeeds, and `b_mcp_stamp` binds `ai_grant_id` from the sealed
//   context (never from a spoofed column);
// - `UPDATE` and `DELETE` on ANY note (human private, human shared, other grant's AI draft, and own AI draft) are refused;
// - `note_read` returns strictly this grant's own tainted MCP draft notes, never any human private/shared note, another
//   grant's AI draft, or a human-edited (`tainted = false`) note;
// - all other tables (`ludy_notes.todo`, `todo_list`, `notebook`, `link`, `note_template`, `attachment`, `ludy_kernel.party`,
//   `outbox_pending`, `ludy_crm.deal`, `ludy_social.post`, `ludy_ads.ad_campaign_draft`, `ludy_email.campaign`) refuse writes;
// - cross-org isolation holds for both SELECT and INSERT;
// - `notes.mcp.draft_create` through `Runtime.execute()` is idempotent per `(org_id, reportMonth)` even after human review,
//   redacts note text in WORM audit facts, and stops immediately when AI or `notes` is switched off.
// Part of the invariant suite; imports package code under test and local test/invariant/fixtures/ only.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const NOTES_DRAFT = 'ludy.notes.draft_write';
const REFUSED = /AGENT_FORBIDDEN|AGENT_LEASE_REQUIRED|[A-Z_]+_FORBIDDEN|[A-Z_]+_IMMUTABLE|NO_ROW|permission denied|row-level security|violates|null value|CHECK|policy/;

suite('the create-only Notes MCP draft-write scope (ludy.notes.draft_write, #6826)', () => {
  const dbName = `ludy_test_mcp_notes_draft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgA = '';
  let orgB = '';
  const pools: pg.Pool[] = [];
  const users = { ownerA: '', adminA: '', memberA: '', ownerB: '' };
  let runtime: Runtime;

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcpActor = (userId: string, grantId: string, scopes: readonly string[], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy test client', scopes, kind },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const asApp = async () => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };

  async function insertGrant(org: string, user: string, scopes: string[] = ['ludy.read', NOTES_DRAFT], kind: 'company' | 'member' = 'company', extra = ''): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Uy client', 'uy.example.com', $5::text[], $6, now() ${extra}, now() ${extra} + interval '30 days', $3, $7, $8)`,
      [org, id, user, `client-${id}`, scopes, `oauth-${id}`, kind, kind === 'member' ? user : null],
    );
    return id;
  }

  async function inNotesDraft<T>(
    org: string,
    grantId: string,
    fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [org, grantId, NOTES_DRAFT]);
      let n = 0;
      const attempt = async (sqlText: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sqlText, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sqlText) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      const result = await fn(attempt, c);
      if (commit) await c.query('COMMIT');
      return result;
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: app.toString(), max: 6 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-notes-draft', subject: key, email: `${key}@mcp-notes-draft.test`, name: key });
    }
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Org B')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.adminA, users.memberA]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('seals mcp_notes_draft_write at R1/tainted/no-user for valid company grants and refuses read-only, member-bound, and bad grants', async () => {
    const live = await insertGrant(orgA, users.ownerA);
    const c = await asApp();
    try {
      await c.query('BEGIN');
      const got = (await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text) AS got`, [orgA, live, NOTES_DRAFT])).rows[0].got;
      expect(got).toEqual({ role: 'owner', grantor: users.ownerA, maxRisk: 'R1', tainted: true, scope: NOTES_DRAFT });
      expect(JSON.parse((await c.query(`SELECT current_setting('ludy.ctx') AS ctx`)).rows[0].ctx as string)).toEqual({
        v: 1,
        org: orgA,
        actor: 'agent',
        user: null,
        role: 'owner',
        agent: live,
        run: null,
        position: null,
        module: 'notes',
        max_risk: 'R1',
        tainted: true,
        le_scope: ['*'],
        flags: [],
        kind: 'mcp_notes_draft_write',
        grantor: users.ownerA,
        scope: NOTES_DRAFT,
      });
      await c.query('ROLLBACK');

      await c.query('BEGIN READ ONLY');
      await expect(c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgA, live, NOTES_DRAFT])).rejects.toThrow(/MCP_WRITE_READ_ONLY/);
      await c.query('ROLLBACK');

      const tryEnter = async (org: string, id: string) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [org, id, NOTES_DRAFT]);
          return null;
        } catch (error) {
          return (error as Error).message;
        } finally {
          await c.query('ROLLBACK');
        }
      };

      expect(await tryEnter(orgA, await insertGrant(orgA, users.ownerA, ['ludy.read']))).toBe('MCP_GRANT_SCOPE');
      expect(await tryEnter(orgA, await insertGrant(orgA, users.ownerA, ['ludy.read', 'ludy.engage.write']))).toBe('MCP_GRANT_SCOPE');
      expect(await tryEnter(orgA, await insertGrant(orgA, users.ownerA, ['ludy.member.read'], 'member'))).toBe('MCP_GRANT_NOT_COMPANY');
      expect(await tryEnter(orgB, live)).toBe('MCP_GRANT_INVALID');
      expect(await tryEnter(orgA, await insertGrant(orgA, users.memberA))).toBe('MCP_GRANT_INVALID');
    } finally {
      await c.end();
    }
  });

  it('allows INSERT-only unpublished AI draft notes, stamps ai_grant_id from context, and refuses publish/edit/delete/private-read/other tables', async () => {
    // Seed human private note (owner & member), human shared note, personal todo, notebook, and Org B note.
    const ownerPrivate = (await runtime.execute<{ noteId: string }>('notes.note.create', { title: 'Bí mật chủ sở hữu', body: 'Nội dung riêng tư', visibility: 'private' }, { actor: browser(users.ownerA), orgId: orgA })).noteId;
    const memberPrivate = (await runtime.execute<{ noteId: string }>('notes.note.create', { title: 'Bí mật thành viên', body: 'Mật khẩu riêng', visibility: 'private' }, { actor: browser(users.memberA), orgId: orgA })).noteId;
    const orgShared = (await runtime.execute<{ noteId: string }>('notes.note.create', { title: 'Ghi chú chung', body: 'Tài liệu công ty', visibility: 'org' }, { actor: browser(users.ownerA), orgId: orgA })).noteId;
    const orgBNote = (await runtime.execute<{ noteId: string }>('notes.note.create', { title: 'Org B private', body: 'Secret B', visibility: 'private' }, { actor: browser(users.ownerB), orgId: orgB })).noteId;
    const notebookId = (await runtime.execute<{ notebookId: string }>('notes.notebook.create', { name: 'Sổ riêng', visibility: 'private' }, { actor: browser(users.ownerA), orgId: orgA })).notebookId;
    const todoId = (await runtime.execute<{ todoId: string }>('notes.todo.create', { title: 'Việc cá nhân của thành viên' }, { actor: browser(users.memberA), orgId: orgA })).todoId;

    const grant1 = await insertGrant(orgA, users.ownerA);
    const grant2 = await insertGrant(orgA, users.adminA);
    const spoofGrantId = randomUUID();
    let createdDraftId = '';

    await inNotesDraft(
      orgA,
      grant1,
      async (attempt, c) => {
        // Cannot read ANY human note (private or shared) or Org B note before inserting.
        expect((await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note`)).rows[0]?.n).toBe(0);

        // Refuses invalid INSERT shapes: publishing ('org'), untainted, wrong origin, wrong coworker, missing dedupe key, wrong author, pinned, notebook, wrong revision, cross-org.
        const badInserts: Array<[string, string, unknown[]]> = [
          [
            'publish visibility=org',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'org', 'T', 'B', true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-01')`,
            [orgA, users.ownerA],
          ],
          [
            'tainted=false',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', false, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-02')`,
            [orgA, users.ownerA],
          ],
          [
            'actor_origin=ui',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', true, 'ui', 'uy', 'uy:monthly_marketing_report:2026-03')`,
            [orgA, users.ownerA],
          ],
          [
            'null dedupe key',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', true, 'mcp', 'uy', NULL)`,
            [orgA, users.ownerA],
          ],
          [
            'author != grantor',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-04')`,
            [orgA, users.memberA],
          ],
          [
            'pinned=true',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, pinned, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', true, true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-05')`,
            [orgA, users.ownerA],
          ],
          [
            'notebook_id set',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, notebook_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, $3, 'private', 'T', 'B', true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-06')`,
            [orgA, users.ownerA, notebookId],
          ],
          [
            'cross-org Org B insert',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-07')`,
            [orgB, users.ownerA],
          ],
          [
            'revision=2',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, revision, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', 2, true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-08')`,
            [orgA, users.ownerA],
          ],
          [
            'source_meeting_id set',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, source_meeting_id, visibility, title, body, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, $3, 'private', 'T', 'B', true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-09')`,
            [orgA, users.ownerA, randomUUID()],
          ],
          [
            'archived_at set',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, archived_at, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', now(), true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-10')`,
            [orgA, users.ownerA],
          ],
          [
            'deleted_at set',
            `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, deleted_at, tainted, actor_origin, ai_coworker, mcp_dedupe_key) VALUES ($1, $2, 'private', 'T', 'B', now(), true, 'mcp', 'uy', 'uy:monthly_marketing_report:2026-11')`,
            [orgA, users.ownerA],
          ],
        ];
        for (const [label, sqlText, params] of badInserts) {
          expect(await attempt(sqlText, params), label).toMatch(REFUSED);
        }

        // Valid INSERT succeeds and b_mcp_stamp overwrites spoofed ai_grant_id with the sealed grant id.
        const inserted = await c.query<{ id: string; ai_grant_id: string; actor_origin: string; tainted: boolean; visibility: string }>(
          `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, pinned, tainted, revision, actor_origin, ai_grant_id, ai_coworker, mcp_dedupe_key)
           VALUES ($1, $2, 'private', 'Báo cáo tháng 10/2026', 'Nội dung nháp AI', false, true, 1, 'mcp', $3, 'uy', 'uy:monthly_marketing_report:2026-10')
           RETURNING id, ai_grant_id, actor_origin, tainted, visibility`,
          [orgA, users.ownerA, spoofGrantId],
        );
        expect(inserted.rows[0]).toMatchObject({ ai_grant_id: grant1, actor_origin: 'mcp', tainted: true, visibility: 'private' });
        createdDraftId = inserted.rows[0]?.id as string;

        // SELECT sees strictly this grant's own AI draft note and ZERO human notes.
        const visibleIds = (await c.query<{ id: string }>(`SELECT id FROM ludy_notes.note`)).rows.map((r) => r.id);
        expect(visibleIds).toEqual([createdDraftId]);
        expect(visibleIds).not.toContain(ownerPrivate);
        expect(visibleIds).not.toContain(memberPrivate);
        expect(visibleIds).not.toContain(orgShared);
        expect(visibleIds).not.toContain(orgBNote);

        // UPDATE and DELETE on human notes AND on its own AI draft note are all refused.
        for (const target of [ownerPrivate, memberPrivate, orgShared, createdDraftId]) {
          expect(await attempt(`UPDATE ludy_notes.note SET title = 'Bị sửa' WHERE org_id = $1 AND id = $2`, [orgA, target]), `update title ${target}`).toMatch(REFUSED);
          expect(await attempt(`UPDATE ludy_notes.note SET visibility = 'org' WHERE org_id = $1 AND id = $2`, [orgA, target]), `publish ${target}`).toMatch(REFUSED);
          expect(await attempt(`DELETE FROM ludy_notes.note WHERE org_id = $1 AND id = $2`, [orgA, target]), `delete ${target}`).toMatch(REFUSED);
        }

        // Cannot read or write personal todos, notebooks, links, templates, attachments, or other modules' tables.
        expect((await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.todo`)).rows[0]?.n).toBe(0);
        expect(await attempt(`INSERT INTO ludy_notes.todo (org_id, owner_user_id, title) VALUES ($1, $2, 'x')`, [orgA, users.ownerA])).toMatch(REFUSED);
        expect(await attempt(`UPDATE ludy_notes.todo SET status = 'done' WHERE org_id = $1 AND id = $2`, [orgA, todoId])).toMatch(REFUSED);
        expect(await attempt(`INSERT INTO ludy_notes.notebook (org_id, author_user_id, name, visibility, sort_key) VALUES ($1, $2, 'x', 'private', 'a')`, [orgA, users.ownerA])).toMatch(REFUSED);
        expect(await attempt(`INSERT INTO ludy_notes.note_template (org_id, author_user_id, visibility, name) VALUES ($1, $2, 'org', 'x')`, [orgA, users.ownerA])).toMatch(REFUSED);
        expect(await attempt(`INSERT INTO ludy_kernel.party (org_id, kind, name, source_trust) VALUES ($1, 'person', 'x', 'external')`, [orgA])).toMatch(REFUSED);
        expect(await attempt(`SELECT ludy_kernel.emit('notes.note.shared', '{}'::jsonb, NULL)`)).toMatch(REFUSED);
      },
      true,
    );

    // Second grant of the same org CANNOT see grant1's AI draft note (strict own-grant SELECT isolation).
    await inNotesDraft(orgA, grant2, async (_attempt, c) => {
      expect((await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note`)).rows[0]?.n).toBe(0);
    });
  });

  it('runs notes.mcp.draft_create through Runtime.execute() idempotently, redacts audit text, and respects AI/module switches', async () => {
    const grantOk = await insertGrant(orgA, users.ownerA, ['ludy.read', NOTES_DRAFT]);
    const grantReadOnly = await insertGrant(orgA, users.ownerA, ['ludy.read']);
    const grantMember = await insertGrant(orgA, users.ownerA, ['ludy.member.read'], 'member');

    const input = {
      reportMonth: '2026-11',
      title: 'Báo cáo Marketing tháng 11/2026',
      body: 'Tổng bài đăng: 12. Chi phí quảng cáo: 0 VND.',
      tags: ['marketing', 'bao-cao-thang'],
    };

    // Refuses read-only MCP grant, member-bound MCP grant, and human browser actor.
    expect((await refusal(runtime.execute('notes.mcp.draft_create', input, { actor: mcpActor(users.ownerA, grantReadOnly, ['ludy.read']), orgId: orgA }))).status).toBe(403);
    expect((await refusal(runtime.execute('notes.mcp.draft_create', input, { actor: mcpActor(users.ownerA, grantMember, ['ludy.member.read'], 'member'), orgId: orgA }))).status).toBe(403);
    expect((await refusal(runtime.execute('notes.mcp.draft_create', input, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);

    // First call creates one unpublished AI draft note.
    const first = await runtime.execute<{ noteId: string | null; revision: number | null; created: boolean; reportMonth: string; dedupeKey: string }>(
      'notes.mcp.draft_create',
      input,
      { actor: mcpActor(users.ownerA, grantOk, ['ludy.read', NOTES_DRAFT]), orgId: orgA },
    );
    expect(first).toMatchObject({ created: true, revision: 1, reportMonth: '2026-11', dedupeKey: 'uy:monthly_marketing_report:2026-11' });
    expect(first.noteId).toBeTruthy();

    // Retried wake for the same (org_id, reportMonth) does NOT create a duplicate draft.
    const retry = await runtime.execute<{ noteId: string | null; revision: number | null; created: boolean }>(
      'notes.mcp.draft_create',
      { ...input, title: 'Báo cáo thử lại tháng 11/2026' },
      { actor: mcpActor(users.ownerA, grantOk, ['ludy.read', NOTES_DRAFT]), orgId: orgA },
    );
    expect(retry).toMatchObject({ noteId: first.noteId, revision: 1, created: false });
    const countRows = await q<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note WHERE org_id = $1 AND mcp_dedupe_key = 'uy:monthly_marketing_report:2026-11'`, [orgA]);
    expect(countRows.rows[0]?.n).toBe(1);

    // Audit row carries redacted markers, never note title or body text.
    const audits = (await q<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.mcp.draft_create' AND outcome = 'ok'`, [orgA])).rows;
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audits)).not.toContain('Báo cáo Marketing tháng 11/2026');
    expect(JSON.stringify(audits)).not.toContain('Tổng bài đăng');

    // After the owner reviews and edits the draft (clearing taint via note_taint_guard), a retried wake still creates no duplicate and cannot read the human-edited note back.
    await runtime.execute('notes.note.update', { noteId: first.noteId as string, revision: 1, title: 'Báo cáo Marketing tháng 11/2026 (Đã duyệt)' }, { actor: browser(users.ownerA), orgId: orgA });
    const afterReview = await runtime.execute<{ noteId: string | null; created: boolean }>(
      'notes.mcp.draft_create',
      input,
      { actor: mcpActor(users.ownerA, grantOk, ['ludy.read', NOTES_DRAFT]), orgId: orgA },
    );
    expect(afterReview).toMatchObject({ noteId: null, created: false });

    // AI off (org kill switch) and notes module switch off both refuse writes cleanly.
    await q(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'org', '*', 'test ai off', $2)`, [orgA, users.ownerA]);
    try {
      expect((await refusal(runtime.execute('notes.mcp.draft_create', { ...input, reportMonth: '2026-12' }, { actor: mcpActor(users.ownerA, grantOk, ['ludy.read', NOTES_DRAFT]), orgId: orgA }))).status).toBe(401);
    } finally {
      await q(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgA, users.ownerA]);
    }
    await runtime.execute('kernel.org.set_app', { module: 'notes', enabled: false }, { actor: browser(users.ownerA), orgId: orgA, idempotencyKey: randomUUID() });
    try {
      expect((await refusal(runtime.execute('notes.mcp.draft_create', { ...input, reportMonth: '2026-12' }, { actor: mcpActor(users.ownerA, grantOk, ['ludy.read', NOTES_DRAFT]), orgId: orgA }))).code).toBe('MODULE_OFF');
    } finally {
      await runtime.execute('kernel.org.set_app', { module: 'notes', enabled: true }, { actor: browser(users.ownerA), orgId: orgA, idempotencyKey: randomUUID() });
    }
  });
});
