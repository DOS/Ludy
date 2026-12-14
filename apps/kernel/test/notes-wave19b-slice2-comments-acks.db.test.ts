// SPDX-License-Identifier: AGPL-3.0-only
// Wave 19B Slice 2 (#8778, Refs #8774): PostgreSQL 17 integration tests for Document Comments with @mentions
// and SOP Read-Receipts:
// - Shared note comments, section_heading anchors, @mentions validation, 1-level replies max, zero PII in audit/responses.
// - Strict refusals on private notes, trashed notes, 2-level replies, cross-note parents, viewers, and agents (command + SQL RLS).
// - Author-only body/section_heading/mentions edits (command + DB trigger), resolve/reopen & delete permissions, cascade delete.
// - SOP read-receipts upsert, monotonic revision, stale/future revision guards, manager vs plain member ack_summary,
//   revision bump outdated detection, governance_list enrichment, PDPL find & erase, and cumulative org_purge.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  NoteCommentCreated,
  NoteCommentDeleted,
  NoteCommentItem,
  NoteCommentResolved,
  NoteCommentUpdated,
  NoteSopAckSummary,
  NoteSopAcknowledged,
  NoteSopGovernanceItem,
  NoteWritten,
  PersonalDataErasure,
  PersonalDataResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, mintContextToken, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.notes.comments_acks' };
const suite = ADMIN ? describe : describe.skip;

type DbActor =
  | { type: 'user'; userId: string }
  | { type: 'system' }
  | { type: 'agent'; agentId: string; runId: string };

suite('Wave 19B Slice 2 (#8778, Refs #8774): Document comments with @mentions & SOP read-receipts on PG17', () => {
  const dbName = `ludy_test_notes_comments_acks_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function inSqlContext<T>(
    pool: pg.Pool,
    orgId: string,
    actor: DbActor,
    fn: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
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

  async function catchDomain(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
    try {
      await fn();
      throw new Error('Expected DomainError');
    } catch (error) {
      if (error instanceof DomainError) return { code: error.code, status: error.status };
      throw error;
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

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (who: string, displayName: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: `${who}-${tag}`,
        email: `${who}-${tag}@notes19b.test`,
        name: displayName,
      });
    const owner = await person('owner', 'Nguyen Chu');
    const adminUser = await person('admin', 'Tran Quan');
    const alice = await person('alice', 'Le Alice');
    const bob = await person('bob', 'Pham Bob');
    const viewer = await person('viewer', 'Do Viewer');
    const outsider = await person('outsider', 'Ngo Outsider');

    const { orgId } = await createOrg(app, asUser(owner), `Notes19B Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(app, asUser(outsider), `Other19B Org ${tag}`);

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'),
                ($1, $3, 'member'),
                ($1, $4, 'member'),
                ($1, $5, 'viewer')`,
        [orgId, adminUser, alice, bob, viewer],
      );
    });

    const createNote = async (
      userId: string,
      opts: {
        visibility: 'private' | 'org';
        title: string;
        body: string;
        docKind?: 'note' | 'sop';
        sopStatus?: 'draft' | 'active' | 'archived';
      },
    ) =>
      app.execute<NoteWritten>(
        'notes.note.create',
        {
          title: opts.title,
          body: opts.body,
          visibility: opts.visibility,
          ...(opts.docKind ? { docKind: opts.docKind } : {}),
          ...(opts.sopStatus ? { sopStatus: opts.sopStatus } : {}),
        },
        { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
      );

    return { owner, adminUser, alice, bob, viewer, outsider, orgId, otherOrgId, createNote };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('supports shared note comments with @mentions, 1-level replies, strict permissions, and refuses private/trashed/2-level/viewers/agents', async () => {
    const { owner, adminUser, alice, bob, viewer, outsider, orgId, createNote } = await seedOrg();

    const privNote = await createNote(owner, {
      visibility: 'private',
      title: 'Private Memo',
      body: 'Private text',
    });
    const sharedNote = await createNote(alice, {
      visibility: 'org',
      title: 'Shared Release Guide',
      body: '## Checklist\n\nStep 1',
    });
    const otherSharedNote = await createNote(owner, {
      visibility: 'org',
      title: 'Another Shared Guide',
      body: 'Other body',
    });
    const trashedNote = await createNote(owner, {
      visibility: 'org',
      title: 'Trashed Guide',
      body: 'Will be deleted',
    });
    await app.execute('notes.note.delete', { noteId: trashedNote.noteId }, { actor: asUser(owner), orgId });

    // Refused on private note, trashed note, and non-member mention.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          { noteId: privNote.noteId, body: 'Cannot comment on private' },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_COMMENT_ORG_ONLY', status: 422 });

    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          { noteId: trashedNote.noteId, body: 'Cannot comment on trashed' },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_COMMENT_ORG_ONLY', status: 422 });

    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          { noteId: sharedNote.noteId, body: 'Invalid mention', mentionedUserIds: [outsider] },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_COMMENT_INVALID_MENTION', status: 422 });

    // Viewer refused at command level (403) and SQL RLS level (42501).
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          { noteId: sharedNote.noteId, body: 'Viewer attempt' },
          { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ status: 403 });

    await expect(
      inSqlContext(appPool, orgId, { type: 'user', userId: viewer }, (c) =>
        c.query(
          `INSERT INTO ludy_notes.note_comment (org_id, note_id, author_user_id, body) VALUES ($1, $2, $3, 'Viewer SQL')`,
          [orgId, sharedNote.noteId, viewer],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Bob creates a root comment with sectionHeading and deduped @mentions.
    const rootCreated = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: sharedNote.noteId,
        sectionHeading: 'Checklist',
        body: 'Can we clarify Step 1 for new hires?',
        mentionedUserIds: [alice, owner, alice],
      },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    expect(Object.keys(rootCreated).sort()).toEqual(['commentId', 'createdAt', 'noteId']);

    // Verify audit_event.detail contains ZERO PII (no comment body or heading text).
    const auditRow = await admin(async (c) => {
      const r = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.comment.create' ORDER BY occurred_at DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]?.detail;
    });
    expect(JSON.stringify(auditRow)).not.toContain('clarify Step 1');
    expect(JSON.stringify(auditRow)).not.toContain('Checklist');
    expect(auditRow).toMatchObject({
      commentId: rootCreated.commentId,
      noteId: sharedNote.noteId,
      isReply: false,
      mentionCount: 2,
      hasSectionHeading: true,
    });

    // Alice replies (1-level reply succeeds).
    const replyCreated = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: sharedNote.noteId,
        parentCommentId: rootCreated.commentId,
        body: 'Good point, updating Step 1 now.',
        mentionedUserIds: [bob],
      },
      { actor: asUser(alice), orgId, idempotencyKey: randomUUID() },
    );

    // 2-level reply is refused.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          {
            noteId: sharedNote.noteId,
            parentCommentId: replyCreated.commentId,
            body: 'Nested level 2 should fail',
          },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_COMMENT_MAX_DEPTH', status: 422 });

    // Cross-note parent is refused.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.create',
          {
            noteId: otherSharedNote.noteId,
            parentCommentId: rootCreated.commentId,
            body: 'Wrong parent note',
          },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_COMMENT_PARENT_MISMATCH', status: 422 });

    // List returns both comments with resolved display names and deduped mentions.
    const listed = await app.query<NoteCommentItem[]>(
      'notes.comment.list',
      { noteId: sharedNote.noteId },
      { actor: asUser(owner), orgId },
    );
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({
      id: rootCreated.commentId,
      parentCommentId: null,
      authorUserId: bob,
      authorName: 'Pham Bob',
      sectionHeading: 'Checklist',
      body: 'Can we clarify Step 1 for new hires?',
      mentionedUserIds: [alice, owner],
      resolvedAt: null,
      resolvedBy: null,
    });
    expect(listed[0]?.mentionedUsers).toEqual([
      { userId: alice, name: 'Le Alice' },
      { userId: owner, name: 'Nguyen Chu' },
    ]);
    expect(listed[1]).toMatchObject({
      id: replyCreated.commentId,
      parentCommentId: rootCreated.commentId,
      authorUserId: alice,
      authorName: 'Le Alice',
    });

    // Author-only body edit: note author (alice) and org owner/admin CANNOT edit Bob's comment body.
    for (const nonAuthor of [alice, adminUser, owner]) {
      expect(
        await catchDomain(() =>
          app.execute(
            'notes.comment.update',
            { commentId: rootCreated.commentId, body: 'Unauthorized rewrite' },
            { actor: asUser(nonAuthor), orgId, idempotencyKey: randomUUID() },
          ),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        inSqlContext(appPool, orgId, { type: 'user', userId: nonAuthor }, (c) =>
          c.query(`UPDATE ludy_notes.note_comment SET body = 'Raw SQL rewrite' WHERE org_id = $1 AND id = $2`, [
            orgId,
            rootCreated.commentId,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }

    // Bob (comment author) can update his own comment.
    const updated = await app.execute<NoteCommentUpdated>(
      'notes.comment.update',
      {
        commentId: rootCreated.commentId,
        body: 'Clarified Step 1 question',
        sectionHeading: 'Checklist v2',
        mentionedUserIds: [alice],
      },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    expect(updated.commentId).toBe(rootCreated.commentId);

    // Note author (alice) can resolve Bob's comment; org admin can reopen it.
    const resolved = await app.execute<NoteCommentResolved>(
      'notes.comment.resolve',
      { commentId: rootCreated.commentId, resolved: true },
      { actor: asUser(alice), orgId, idempotencyKey: randomUUID() },
    );
    expect(resolved.resolved).toBe(true);
    expect(resolved.resolvedAt).toBeTruthy();

    const reopened = await app.execute<NoteCommentResolved>(
      'notes.comment.resolve',
      { commentId: rootCreated.commentId, resolved: false },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(reopened.resolved).toBe(false);
    expect(reopened.resolvedAt).toBeNull();

    // Unrelated plain member (bob) cannot resolve or delete Alice's reply on Alice's note.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.resolve',
          { commentId: replyCreated.commentId, resolved: true },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(
      await catchDomain(() =>
        app.execute(
          'notes.comment.delete',
          { commentId: replyCreated.commentId },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Agent context reads 0 comments and cannot insert.
    const installed = await app.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await app.execute(
      'kernel.task.create',
      { title: 'Agent isolation probe', assigneePositionId: installed.positionId },
      { actor: asUser(owner), orgId },
    );
    const agentRun = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId },
    );
    const agentSeen = await inSqlContext(
      workerPool,
      orgId,
      { type: 'agent', agentId: installed.agentId, runId: agentRun.runId as string },
      (c) => c.query('SELECT id FROM ludy_notes.note_comment'),
    );
    expect(agentSeen.rowCount).toBe(0);
    await expect(
      inSqlContext(
        workerPool,
        orgId,
        { type: 'agent', agentId: installed.agentId, runId: agentRun.runId as string },
        (c) =>
          c.query(
            `INSERT INTO ludy_notes.note_comment (org_id, note_id, author_user_id, body) VALUES ($1, $2, $3, 'Agent comment')`,
            [orgId, sharedNote.noteId, owner],
          ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Deleting the root comment cascades its reply.
    const deleted = await app.execute<NoteCommentDeleted>(
      'notes.comment.delete',
      { commentId: rootCreated.commentId },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(deleted).toEqual({ commentId: rootCreated.commentId, deleted: true });

    const afterDelete = await app.query<NoteCommentItem[]>(
      'notes.comment.list',
      { noteId: sharedNote.noteId },
      { actor: asUser(owner), orgId },
    );
    expect(afterDelete).toEqual([]);
  });

  it('tracks SOP read-receipts across revisions, separates manager vs plain member ack_summary, and enriches governance_list', async () => {
    const { owner, adminUser, alice, bob, viewer, orgId, createNote } = await seedOrg();

    const regularShared = await createNote(owner, {
      visibility: 'org',
      title: 'Regular Org Note',
      body: 'Not an SOP',
    });
    const draftSop = await createNote(owner, {
      visibility: 'org',
      title: 'Draft SOP',
      body: 'Still drafting',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    const activeSop = await createNote(alice, {
      visibility: 'org',
      title: 'Invoice Handling SOP',
      body: '## Rules\n\nCheck VAT invoice before payment.',
      docKind: 'sop',
      sopStatus: 'active',
    });

    // Refused on non-SOP, draft SOP, and viewer.
    expect(
      await catchDomain(() =>
        app.execute('notes.sop.acknowledge', { noteId: regularShared.noteId }, { actor: asUser(bob), orgId }),
      ),
    ).toMatchObject({ code: 'NOTE_SOP_ACTIVE_ORG_ONLY', status: 422 });

    expect(
      await catchDomain(() =>
        app.execute('notes.sop.acknowledge', { noteId: draftSop.noteId }, { actor: asUser(bob), orgId }),
      ),
    ).toMatchObject({ code: 'NOTE_SOP_ACTIVE_ORG_ONLY', status: 422 });

    expect(
      await catchDomain(() =>
        app.execute('notes.sop.acknowledge', { noteId: activeSop.noteId }, { actor: asUser(viewer), orgId }),
      ),
    ).toMatchObject({ status: 403 });

    // Future revision rejected.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.sop.acknowledge',
          { noteId: activeSop.noteId, revision: 99 },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_SOP_ACK_REVISION_INVALID', status: 422 });

    // Bob & owner acknowledge rev 1.
    const bobAck1 = await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: activeSop.noteId, revision: 1 },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    expect(bobAck1.acknowledgedRevision).toBe(1);
    expect(bobAck1.noteId).toBe(activeSop.noteId);

    // Idempotent re-ack at same revision succeeds.
    const bobReack = await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: activeSop.noteId },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    expect(bobReack.acknowledgedRevision).toBe(1);

    await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: activeSop.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Eligible writers in org = owner, adminUser, alice, bob (4; viewer excluded per ADR-0037).
    // Plain non-author member (bob) sees aggregate counts + myAck, NEVER members breakdown.
    const bobSummary = await app.query<NoteSopAckSummary>(
      'notes.sop.ack_summary',
      { noteId: activeSop.noteId },
      { actor: asUser(bob), orgId },
    );
    expect(bobSummary).toMatchObject({
      noteId: activeSop.noteId,
      currentRevision: 1,
      totalMembers: 4,
      acknowledgedCurrentCount: 2,
      acknowledgedOutdatedCount: 0,
      pendingCount: 2,
      myAck: { acknowledgedRevision: 1, status: 'current' },
    });
    expect(bobSummary.members).toBeUndefined();

    // SOP author (alice) and org admin receive full members breakdown.
    const authorSummary = await app.query<NoteSopAckSummary>(
      'notes.sop.ack_summary',
      { noteId: activeSop.noteId },
      { actor: asUser(alice), orgId },
    );
    expect(authorSummary.members).toHaveLength(4);
    expect(authorSummary.myAck).toEqual({ acknowledgedRevision: null, acknowledgedAt: null, status: 'pending' });

    const adminSummary = await app.query<NoteSopAckSummary>(
      'notes.sop.ack_summary',
      { noteId: activeSop.noteId },
      { actor: asUser(adminUser), orgId },
    );
    expect(adminSummary.members?.map((m) => [m.userId, m.status])).toEqual(
      expect.arrayContaining([
        [owner, 'current'],
        [bob, 'current'],
        [alice, 'pending'],
        [adminUser, 'pending'],
      ]),
    );

    // Direct SQL DELETE on note_read_ack is revoked (42501 privilege denied).
    await expect(
      inSqlContext(appPool, orgId, { type: 'user', userId: owner }, (c) =>
        c.query(`DELETE FROM ludy_notes.note_read_ack WHERE org_id = $1 AND note_id = $2`, [orgId, activeSop.noteId]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Alice edits the SOP, bumping revision from 1 -> 2.
    await app.execute<NoteWritten>(
      'notes.note.update',
      {
        noteId: activeSop.noteId,
        revision: 1,
        body: '## Rules v2\n\nAlso verify tax code before payment.',
      },
      { actor: asUser(alice), orgId, idempotencyKey: randomUUID() },
    );

    // Stale client passing revision: 1 is rejected with 409 NOTE_REVISION_CONFLICT.
    expect(
      await catchDomain(() =>
        app.execute(
          'notes.sop.acknowledge',
          { noteId: activeSop.noteId, revision: 1 },
          { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'NOTE_REVISION_CONFLICT', status: 409 });

    // Bob re-acknowledges rev 2; owner remains outdated at rev 1.
    const bobAck2 = await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: activeSop.noteId, revision: 2 },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    expect(bobAck2.acknowledgedRevision).toBe(2);

    // Direct SQL downgrade from rev 2 -> rev 1 is refused by b_note_read_ack_guard (23514).
    await expect(
      inSqlContext(appPool, orgId, { type: 'user', userId: bob }, (c) =>
        c.query(
          `UPDATE ludy_notes.note_read_ack SET acknowledged_revision = 1 WHERE org_id = $1 AND note_id = $2 AND user_id = $3`,
          [orgId, activeSop.noteId, bob],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Add 2 root comments (1 open with a reply, 1 resolved) on activeSop.
    const openRoot = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      { noteId: activeSop.noteId, body: 'Open review question' },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      { noteId: activeSop.noteId, parentCommentId: openRoot.commentId, body: 'Reply on open thread' },
      { actor: asUser(alice), orgId, idempotencyKey: randomUUID() },
    );
    const resolvedRoot = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      { noteId: activeSop.noteId, body: 'Resolved note' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await app.execute<NoteCommentResolved>(
      'notes.comment.resolve',
      { commentId: resolvedRoot.commentId, resolved: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // governance_list reflects current=1 (bob), outdated=1 (owner), totalMembers=4, myAckStatus='outdated' for owner, open=1, resolved=1.
    const govOwner = await app.query<NoteSopGovernanceItem[]>(
      'notes.sop.governance_list',
      {},
      { actor: asUser(owner), orgId },
    );
    const activeGov = govOwner.find((g) => g.noteId === activeSop.noteId);
    expect(activeGov).toEqual({
      noteId: activeSop.noteId,
      ackCurrentCount: 1,
      ackOutdatedCount: 1,
      ackTotalMembers: 4,
      myAckStatus: 'outdated',
      openCommentCount: 1,
      resolvedCommentCount: 1,
    });
    const regularGov = govOwner.find((g) => g.noteId === regularShared.noteId);
    expect(regularGov).toEqual({
      noteId: regularShared.noteId,
      ackCurrentCount: 0,
      ackOutdatedCount: 0,
      ackTotalMembers: 0,
      myAckStatus: 'na',
      openCommentCount: 0,
      resolvedCommentCount: 0,
    });
  });

  it('redacts comment PII via PDPL find & erase and deletes both tables cleanly in org_purge', async () => {
    const { owner, bob, orgId, createNote } = await seedOrg();
    const piiEmail = 'customer-19b@khach.example';

    const sop = await createNote(owner, {
      visibility: 'org',
      title: 'Support SOP',
      body: 'Standard escalation steps',
      docKind: 'sop',
      sopStatus: 'active',
    });

    // Bob posts a comment containing PII in both body and section_heading, and acknowledges the SOP.
    const commentWithPii = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: sop.noteId,
        sectionHeading: `Case ${piiEmail}`,
        body: `Please contact ${piiEmail} for confirmation.`,
      },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    const commentOnlyPii = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: sop.noteId,
        sectionHeading: piiEmail,
        body: piiEmail,
      },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );

    // Owner authors a comment with PII on a shared note that is later soft-deleted (trashed):
    // PDPL erasure must still redact it cleanly without tripping b_note_comment_guard.
    const trashedShared = await createNote(owner, {
      visibility: 'org',
      title: 'Old Shared Spec',
      body: 'Archived details',
    });
    const ownerTrashedComment = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: trashedShared.noteId,
        body: `Owner note about ${piiEmail}`,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await app.execute('notes.note.delete', { noteId: trashedShared.noteId }, { actor: asUser(owner), orgId });

    // Switching a shared note with comments back to private purges its comments cleanly (no orphaned PII).
    const unsharedNote = await createNote(owner, {
      visibility: 'org',
      title: 'Soon Private Note',
      body: 'Temporary shared doc',
    });
    const unsharedComment = await app.execute<NoteCommentCreated>(
      'notes.comment.create',
      {
        noteId: unsharedNote.noteId,
        body: `Temp mention ${piiEmail}`,
      },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'notes.note.set_visibility',
      { noteId: unsharedNote.noteId, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const unsharedRemaining = await admin((c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_notes.note_comment WHERE id = $1`, [
        unsharedComment.commentId,
      ]),
    );
    expect(unsharedRemaining.rows[0]?.n).toBe(0);

    await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: sop.noteId },
      { actor: asUser(bob), orgId, idempotencyKey: randomUUID() },
    );

    // PDPL find locates both note_comment.body and note_comment.section_heading matches.
    const found = await app.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(owner), orgId },
    );
    const matchedColumns = new Set(found.matches.map((m) => m.column));
    expect(matchedColumns.has('ludy_notes.note_comment.body')).toBe(true);
    expect(matchedColumns.has('ludy_notes.note_comment.section_heading')).toBe(true);

    // PDPL erase as org owner redacts Bob's comments AND owner's own comment on trashed shared note cleanly.
    const erased = await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_notes.note_comment.body')?.rows).toBe(3);
    expect(erased.erased.find((e) => e.column === 'ludy_notes.note_comment.section_heading')?.rows).toBe(2);

    const rowsAfterErase = await admin(async (c) => {
      const res = await c.query<{ id: string; body: string; section_heading: string | null }>(
        `SELECT id, body, section_heading FROM ludy_notes.note_comment WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [commentWithPii.commentId, commentOnlyPii.commentId, ownerTrashedComment.commentId]],
      );
      return new Map(res.rows.map((r) => [r.id, r]));
    });
    const firstAfter = rowsAfterErase.get(commentWithPii.commentId);
    expect(firstAfter?.body).toContain('[đã xóa]');
    expect(firstAfter?.body).not.toContain(piiEmail);
    expect(firstAfter?.section_heading).toContain('[đã xóa]');
    expect(firstAfter?.section_heading).not.toContain(piiEmail);

    const secondAfter = rowsAfterErase.get(commentOnlyPii.commentId);
    expect(secondAfter?.body).toBe('[đã xóa]');
    expect(secondAfter?.section_heading).toBe('[đã xóa]');

    const trashedAfter = rowsAfterErase.get(ownerTrashedComment.commentId);
    expect(trashedAfter?.body).toContain('[đã xóa]');
    expect(trashedAfter?.body).not.toContain(piiEmail);

    // Verify a second PDPL find returns 0 note_comment matches.
    const foundAfter = await app.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(owner), orgId },
    );
    expect(foundAfter.matches.filter((m) => m.column.startsWith('ludy_notes.note_comment.'))).toEqual([]);

    // Cumulative org_purge deletes ludy_notes.note_comment and ludy_notes.note_read_ack before ludy_notes.note.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [orgId, owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 })],
      );
    });
    const purged = await worker.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId },
    );
    expect(purged.counts.deleted['ludy_notes.note_comment']).toBe(3);
    expect(purged.counts.deleted['ludy_notes.note_read_ack']).toBe(1);

    const remaining = await admin(async (c) => {
      const comments = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_notes.note_comment WHERE org_id = $1`,
        [orgId],
      );
      const acks = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_notes.note_read_ack WHERE org_id = $1`,
        [orgId],
      );
      return { comments: comments.rows[0]?.n ?? -1, acks: acks.rows[0]?.n ?? -1 };
    });
    expect(remaining).toEqual({ comments: 0, acks: 0 });
  });
});
