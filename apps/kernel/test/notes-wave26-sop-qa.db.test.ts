// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 26 Slice 3 (#9589, Refs #9586):
// @Vy SOP-Aware Grounded Q&A (scoped retrieval, archive exclusion, active verified SOP boost,
// caller-readable notebook isolation, cross-member privacy isolation, and TOCTOU governance fail-closed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteKnowledgeCitation } from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runNotesKnowledgeQa, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

suite('Wave 26 Slice 3 @Vy SOP-Aware Grounded Q&A PG17 integration (#9589)', () => {
  const dbName = `ludy_test_notes_w26_sop_qa_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let app: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
  });

  async function sqlAdmin<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const res = await client.query<T>(text, values);
      return res.rows;
    } finally {
      await client.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const makePerson = async (name: string) => ({
      userId: await upsertIdentity(db, {
        issuer: 'notes-wave26-sop-qa',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const bob = await makePerson('bob');
    const viewer = await makePerson('viewer');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Wave26 SOP QA ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, alice.userId, bob.userId, viewer.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      app.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(actor: Actor, name: string, input: unknown = {}) =>
      app.query<O>(name, input, { actor, orgId });

    return { orgId, owner, alice, bob, viewer, exec, query };
  }

  function makeDeps(model: ModelPort | null, meter: AiMeter | null = okMeter): MeetingSummaryDeps {
    return {
      runtime: app,
      model,
      meter: () => meter,
      budget: new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 }),
      timeoutMs: 5_000,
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(pool);
    db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.example.com' }), ...notesQueries],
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

  it('excludes archived notes & archived SOPs by default, applies scope & caller-readable notebook filters, preserves cross-member RLS, and boosts active verified SOPs', async () => {
    const { owner, alice, bob, viewer, exec, query } = await setupOrg();
    const token = 'quytrinhkiemkhodelta';

    const { notebookId: orgNotebookId } = await exec<{ notebookId: string }>(owner.userId, 'notes.notebook.create', {
      name: 'Sổ tay vận hành',
      visibility: 'org',
    });
    const { notebookId: alicePrivateNbId } = await exec<{ notebookId: string }>(alice.userId, 'notes.notebook.create', {
      name: 'Sổ tay riêng Alice',
      visibility: 'private',
    });

    // 1. Active verified shared SOP in org notebook (future review date)
    const { noteId: activeSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Quy trình ${token}`,
      body: `Các bước chuẩn thực hiện ${token} hàng tuần cho kho hàng.`,
      visibility: 'org',
      editableByOrg: true,
      notebookId: orgNotebookId,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-12-31',
    });

    // 2. Overdue active SOP (past review due date)
    const { noteId: overdueSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Quy trình ${token} bản cũ quá hạn`,
      body: `Hướng dẫn ${token} đã quá hạn rà soát định kỳ.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2020-01-01',
    });

    // 3. Draft SOP
    const { noteId: draftSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Bản nháp ${token}`,
      body: `Nháp quy trình ${token} đang chờ duyệt.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });

    // 4. Archived SOP (sop_status = 'archived')
    const { noteId: archivedStatusSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `SOP lỗi thời ${token}`,
      body: `Phiên bản cũ ${token} đã ngừng áp dụng.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'archived',
    });

    // 5. Archived note (archived_at IS NOT NULL)
    const { noteId: archivedAtNoteId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Ghi chú lưu trữ ${token}`,
      body: `Nội dung ${token} đã chuyển vào kho lưu trữ.`,
      visibility: 'org',
    });
    await exec(owner.userId, 'notes.note.archive', { noteId: archivedAtNoteId });

    // 6. Newer rough private note by Alice (created AFTER activeSopId, in Alice's private notebook)
    const { noteId: aliceRoughId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: `Quy trình ${token}`,
      body: `Các bước chuẩn thực hiện ${token} hàng tuần cho kho hàng (ghi chú nháp riêng Alice).`,
      visibility: 'private',
      notebookId: alicePrivateNbId,
    });

    // 7. Bob's private note (must NEVER leak to Alice or Owner)
    const { noteId: bobPrivateId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: `Bí mật riêng Bob ${token}`,
      body: `Ghi chú bí mật của Bob về ${token}.`,
      visibility: 'private',
    });

    // Default search for Alice: excludes archived SOP + archived note + Bob's private note; active verified SOP ranks #1 above newer rough note!
    const aliceAll = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
    });
    const aliceAllIds = aliceAll.map((c) => c.noteId);
    expect(aliceAllIds).toContain(activeSopId);
    expect(aliceAllIds).toContain(overdueSopId);
    expect(aliceAllIds).toContain(draftSopId);
    expect(aliceAllIds).toContain(aliceRoughId);
    expect(aliceAllIds).not.toContain(archivedStatusSopId);
    expect(aliceAllIds).not.toContain(archivedAtNoteId);
    expect(aliceAllIds).not.toContain(bobPrivateId);

    // Active verified non-overdue SOP strictly ranks #1 above the newer rough note and overdue/draft SOPs.
    expect(aliceAll[0]).toMatchObject({
      noteId: activeSopId,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-12-31',
      reviewOverdue: false,
      notebookName: 'Sổ tay vận hành',
    });
    expect(aliceAll[0]?.verifiedAt).toBeTruthy();

    const overdueHit = aliceAll.find((c) => c.noteId === overdueSopId);
    expect(overdueHit?.reviewOverdue).toBe(true);

    // includeArchived: true brings archived docs back (still ranked below active verified SOP).
    const withArchived = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      includeArchived: true,
    });
    expect(withArchived.map((c) => c.noteId)).toContain(archivedStatusSopId);
    expect(withArchived.map((c) => c.noteId)).toContain(archivedAtNoteId);
    expect(withArchived[0]?.noteId).toBe(activeSopId);

    // scope: 'active_sop' returns ONLY active SOPs (never rough notes, draft SOPs, or archived SOPs).
    const activeSopOnly = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      scope: 'active_sop',
    });
    expect(activeSopOnly.map((c) => c.noteId)).toEqual([activeSopId, overdueSopId]);

    // scope: 'org' excludes Alice's private note; scope: 'private' returns ONLY Alice's private note.
    const orgOnly = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      scope: 'org',
    });
    expect(orgOnly.map((c) => c.noteId)).not.toContain(aliceRoughId);
    expect(orgOnly.map((c) => c.noteId)).toContain(activeSopId);

    const privateOnly = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      scope: 'private',
    });
    expect(privateOnly.map((c) => c.noteId)).toEqual([aliceRoughId]);
    expect(privateOnly[0]?.notebookName).toBe('Sổ tay riêng Alice');

    // Caller-readable notebookId filter: Alice reads org notebook and her own private notebook.
    const orgNbHits = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      notebookId: orgNotebookId,
    });
    expect(orgNbHits.map((c) => c.noteId)).toEqual([activeSopId]);

    // Probing Alice's private notebookId as Bob or Owner yields empty array (zero cross-member leakage / existence oracle).
    for (const other of [bob, owner, viewer]) {
      const probe = await query<NoteKnowledgeCitation[]>(asUser(other.userId), 'notes.vy.knowledge_search', {
        question: token,
        limit: 10,
        notebookId: alicePrivateNbId,
      });
      expect(probe).toEqual([]);
    }

    // Viewer cannot read org SOPs even when requesting scope: 'active_sop' or 'org'.
    const viewerActive = await query<NoteKnowledgeCitation[]>(asUser(viewer.userId), 'notes.vy.knowledge_search', {
      question: token,
      limit: 10,
      scope: 'active_sop',
    });
    expect(viewerActive).toEqual([]);
  });

  it('forwards scope/notebookId/includeArchived and fails closed on mid-run SOP governance or archive TOCTOU changes (#9589)', async () => {
    const { orgId, owner, alice, exec } = await setupOrg();

    // Case 1: Mid-run SOP archive (sop_status: active -> archived) fails closed and excludes archived SOP from fallback.
    const archiveToken = 'toctousoparchiveone';
    const { noteId: sopArchiveId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `SOP ${archiveToken}`,
      body: `Quy trình đang hiệu lực ${archiveToken} cần thu hồi ngay khi lưu trữ.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-01-01',
    });
    const archiveMidRunModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(owner.userId, 'notes.note.set_sop_status', {
          noteId: sopArchiveId,
          expectedRevision: 1,
          docKind: 'sop',
          sopStatus: 'archived',
        });
        return {
          text: JSON.stringify({
            answer: `Quy trình ${archiveToken} đang có hiệu lực [1].`,
            citationIds: [sopArchiveId],
          }),
          usage: { inputTokens: 40, outputTokens: 20 },
        };
      }),
    };
    const archiveRes = await runNotesKnowledgeQa(makeDeps(archiveMidRunModel), orgId, asUser(alice.userId), {
      question: archiveToken,
      language: 'vi',
      scope: 'active_sop',
    });
    expect(archiveRes.ai).toBe('unavailable');
    expect(archiveRes.tainted).toBe(false);
    expect(archiveRes.citations).toEqual([]);
    expect(archiveRes.matchedCount).toBe(0);
    expect(archiveRes.answer).not.toContain('đang có hiệu lực [1]');

    // Case 2: Mid-run SOP verification cleared in place (verified_at -> NULL without revision bump) still fails closed!
    const verifyToken = 'toctouverifycleartwo';
    const { noteId: sopVerifyId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `SOP ${verifyToken}`,
      body: `Chính sách ${verifyToken} đã xác nhận hiệu lực.`,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2099-01-01',
    });
    const clearVerifyMidRunModel: ModelPort = {
      generate: vi.fn(async () => {
        await sqlAdmin(
          `UPDATE ludy_notes.note
              SET verified_at = NULL, verified_by = NULL, sop_status = 'draft'
            WHERE org_id = $1 AND id = $2`,
          [orgId, sopVerifyId],
        );
        return {
          text: JSON.stringify({
            answer: `SOP ${verifyToken} đã được xác nhận hiệu lực [1].`,
            citationIds: [sopVerifyId],
          }),
          usage: { inputTokens: 40, outputTokens: 20 },
        };
      }),
    };
    const verifyRes = await runNotesKnowledgeQa(makeDeps(clearVerifyMidRunModel), orgId, asUser(alice.userId), {
      question: verifyToken,
      language: 'vi',
      scope: 'org',
    });
    expect(verifyRes.ai).toBe('unavailable');
    expect(verifyRes.tainted).toBe(false);
    expect(verifyRes.answer).not.toContain('đã được xác nhận hiệu lực [1]');
    expect(verifyRes.citations).toHaveLength(1);
    expect(verifyRes.citations[0]).toMatchObject({
      noteId: sopVerifyId,
      docKind: 'sop',
      sopStatus: 'draft',
      verifiedAt: null,
    });

    // Case 3: Mid-run archived_at set while includeArchived: true still detects archivedAt change and fails closed.
    const incArchToken = 'toctouincarchthree';
    const { noteId: incArchNoteId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Tài liệu ${incArchToken}`,
      body: `Hướng dẫn ${incArchToken} áp dụng hiện hành.`,
      visibility: 'org',
    });
    const archiveAtMidRunModel: ModelPort = {
      generate: vi.fn(async () => {
        await sqlAdmin(
          `UPDATE ludy_notes.note
              SET archived_at = NOW()
            WHERE org_id = $1 AND id = $2`,
          [orgId, incArchNoteId],
        );
        return {
          text: JSON.stringify({
            answer: `Tài liệu ${incArchToken} đang hoạt động [1].`,
            citationIds: [incArchNoteId],
          }),
          usage: { inputTokens: 40, outputTokens: 20 },
        };
      }),
    };
    const incArchRes = await runNotesKnowledgeQa(makeDeps(archiveAtMidRunModel), orgId, asUser(alice.userId), {
      question: incArchToken,
      language: 'vi',
      includeArchived: true,
    });
    expect(incArchRes.ai).toBe('unavailable');
    expect(incArchRes.tainted).toBe(false);
    expect(incArchRes.answer).not.toContain('đang hoạt động [1]');
    expect(incArchRes.citations).toHaveLength(1);
    expect(incArchRes.citations[0]?.archivedAt).toBeTruthy();

    // Case 4: Mid-run notebook rename without note revision bump still fails closed via notebookName TOCTOU check.
    const nbRenameToken = 'toctounotebookfour';
    const { notebookId: renameNbId, revision: renameNbRev } = await exec<{ notebookId: string; revision: number }>(
      owner.userId,
      'notes.notebook.create',
      { name: 'Sổ tay gốc nhạy cảm', visibility: 'org' },
    );
    const { noteId: nbNoteId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: `Quy định ${nbRenameToken}`,
      body: `Hướng dẫn ${nbRenameToken} nằm trong sổ tay cần đổi tên.`,
      visibility: 'org',
      notebookId: renameNbId,
    });
    const nbRenameMidRunModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(owner.userId, 'notes.notebook.update', {
          notebookId: renameNbId,
          revision: renameNbRev,
          name: 'Sổ tay đã ẩn thông tin',
        });
        return {
          text: JSON.stringify({
            answer: `Tài liệu ${nbRenameToken} thuộc Sổ tay gốc nhạy cảm [1].`,
            citationIds: [nbNoteId],
          }),
          usage: { inputTokens: 40, outputTokens: 20 },
        };
      }),
    };
    const nbRenameRes = await runNotesKnowledgeQa(makeDeps(nbRenameMidRunModel), orgId, asUser(alice.userId), {
      question: nbRenameToken,
      language: 'vi',
      notebookId: renameNbId,
    });
    expect(nbRenameRes.ai).toBe('unavailable');
    expect(nbRenameRes.answer).not.toContain('Sổ tay gốc nhạy cảm');
    expect(nbRenameRes.citations[0]?.notebookName).toBe('Sổ tay đã ẩn thông tin');

    // Case 5: AI-off fallback quoting an AI-tainted note preserves tainted: true (never launders tainted content).
    const taintedToken = 'taintedfallbackfive';
    const { noteId: taintedNoteId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: `Bản nháp AI ${taintedToken}`,
      body: `Nội dung ${taintedToken} do AI tạo chưa kiểm duyệt.`,
      visibility: 'private',
      tainted: true,
    });
    const taintedOffRes = await runNotesKnowledgeQa(makeDeps(null), orgId, asUser(alice.userId), {
      question: taintedToken,
      language: 'vi',
    });
    expect(taintedOffRes.ai).toBe('off');
    expect(taintedOffRes.tainted).toBe(true);
    expect(taintedOffRes.citations[0]?.noteId).toBe(taintedNoteId);
    expect(taintedOffRes.citations[0]?.tainted).toBe(true);
  });
});
