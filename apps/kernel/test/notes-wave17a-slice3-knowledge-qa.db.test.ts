// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 17A Slice 3 (#8345, Refs #8337):
// member-scoped @Vy Knowledge Base Q&A (notes.vy.knowledge_search + runNotesKnowledgeQa).
// Verifies strict caller RLS isolation (own private + shared org notes ONLY; never another member's
// private notes even for owners/admins/viewers; agents refused), trashed note exclusion, vy.use gate,
// forged/foreign citation stripping, AI-off and budget-exhausted deterministic fallbacks, counts-only
// member_vy_result storage (zero question text or private note content), and extension route exclusion.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteKnowledgeCitation } from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesKnowledgeQa, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const SECRET_TOKEN = 'MA_BI_MAT_ALICE_998877';
const QUESTION_MARKER = 'HOI_RIENG_BI_MAT_554433';

suite('Wave 17A Slice 3 @Vy Knowledge Base Q&A PG17 integration (#8345)', () => {
  const dbName = `ludy_test_notes_qa_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let app: Runtime;

  const asUser = (userId: string, aal: 'aal1' | 'aal2' = 'aal1'): UserActor => ({
    type: 'user',
    userId,
    aal,
    ...(aal === 'aal2' ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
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
        issuer: 'notes-knowledge-qa',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const admin = await makePerson('admin');
    const alice = await makePerson('alice');
    const bob = await makePerson('bob');
    const viewer = await makePerson('viewer');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Notes Knowledge QA ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin.userId, alice.userId, bob.userId, viewer.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}, aal: 'aal1' | 'aal2' = 'aal1') =>
      app.execute<O>(name, input, { actor: asUser(userId, aal), orgId });
    const query = <O>(actor: Actor, name: string, input: unknown = {}) =>
      app.query<O>(name, input, { actor, orgId });

    return { orgId, owner, admin, alice, bob, viewer, exec, query };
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

  it('enforces strict RLS isolation in notes.vy.knowledge_search across private notes, org notes, trashed notes, and agents', async () => {
    const { owner, admin, alice, bob, viewer, exec, query } = await setupOrg();

    const { noteId: alicePrivateId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Kế hoạch ngân sách riêng Alice',
      body: `Quy trình đối chiếu ${SECRET_TOKEN} và chính sách hoàn tiền nội bộ riêng.`,
      visibility: 'private',
    });
    const { noteId: sharedOrgId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'Chính sách hoàn tiền công ty',
      body: 'Khách hàng được hoàn tiền trong vòng 7 ngày nếu sản phẩm có lỗi kỹ thuật.',
      visibility: 'org',
      editableByOrg: true,
    });
    const { noteId: bobPrivateId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: 'Ghi chú hoàn tiền riêng Bob',
      body: 'Ghi chú cá nhân của Bob về hoàn tiền VIP.',
      visibility: 'private',
    });
    const { noteId: trashedId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Chính sách hoàn tiền bản cũ đã xóa',
      body: 'Nội dung bản cũ hoàn tiền đã đưa vào thùng rác.',
      visibility: 'private',
    });
    await exec(alice.userId, 'notes.note.delete', { noteId: trashedId });

    // 1. Alice sees her own private note + shared org note, NEVER Bob's private note and NEVER trashed note.
    const aliceHits = await query<NoteKnowledgeCitation[]>(asUser(alice.userId), 'notes.vy.knowledge_search', {
      question: 'Chính sách hoàn tiền là gì?',
      limit: 8,
    });
    const aliceIds = aliceHits.map((h) => h.noteId);
    expect(aliceIds).toContain(alicePrivateId);
    expect(aliceIds).toContain(sharedOrgId);
    expect(aliceIds).not.toContain(bobPrivateId);
    expect(aliceIds).not.toContain(trashedId);

    const sharedHit = aliceHits.find((h) => h.noteId === sharedOrgId);
    expect(sharedHit).toMatchObject({
      noteId: sharedOrgId,
      visibility: 'org',
      editableByOrg: true,
    });
    expect(sharedHit?.excerpt.length).toBeGreaterThan(0);
    expect(sharedHit?.excerpt.length).toBeLessThanOrEqual(320);

    // 2. Owner, admin, and bob see sharedOrgId but NEVER Alice's private note; viewer sees neither
    // (under note_read RESTRICTIVE RLS, visibility='org' requires role IN ('owner','admin','member')).
    for (const other of [owner, admin, bob]) {
      const secretHits = await query<NoteKnowledgeCitation[]>(asUser(other.userId), 'notes.vy.knowledge_search', {
        question: SECRET_TOKEN,
        limit: 8,
      });
      expect(secretHits).toEqual([]);

      const sharedHits = await query<NoteKnowledgeCitation[]>(asUser(other.userId), 'notes.vy.knowledge_search', {
        question: 'hoan tien',
        limit: 8,
      });
      expect(sharedHits.map((h) => h.noteId)).toContain(sharedOrgId);
      expect(sharedHits.map((h) => h.noteId)).not.toContain(alicePrivateId);
    }

    const viewerSecretHits = await query<NoteKnowledgeCitation[]>(asUser(viewer.userId), 'notes.vy.knowledge_search', {
      question: SECRET_TOKEN,
      limit: 8,
    });
    expect(viewerSecretHits).toEqual([]);
    const viewerSharedHits = await query<NoteKnowledgeCitation[]>(asUser(viewer.userId), 'notes.vy.knowledge_search', {
      question: 'hoan tien',
      limit: 8,
    });
    expect(viewerSharedHits).toEqual([]);

    // 3. Agent actors are strictly refused (403 FORBIDDEN).
    const fakeAgent: Actor = { type: 'agent', agentId: randomUUID(), runId: randomUUID() };
    await expect(
      query(fakeAgent, 'notes.vy.knowledge_search', { question: 'hoàn tiền' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('validates citations strictly, handles AI-off & budget fallbacks, enforces vy.use, and keeps member_vy_result PII-free', async () => {
    const { orgId, owner, alice, bob, exec } = await setupOrg();

    const { noteId: alicePrivateId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Quy trình xuất hóa đơn',
      body: `Bước 1 kiểm tra MST khách hàng (${SECRET_TOKEN}). Bước 2 xuất hóa đơn điện tử trong 24 giờ.`,
      visibility: 'private',
    });
    const { noteId: bobPrivateId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: 'Bí mật riêng Bob hóa đơn',
      body: 'Thông tin riêng tư của Bob tuyệt đối không được trích dẫn cho Alice.',
      visibility: 'private',
    });
    const randomForeignId = randomUUID();

    // 1. vy.use gate: revoking vy.use refuses with 403 VY_NOT_ALLOWED.
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: false },
      'aal2',
    );
    await expect(
      runNotesKnowledgeQa(makeDeps(null), orgId, asUser(alice.userId), {
        question: 'Quy trình xuất hóa đơn như thế nào?',
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: true },
      'aal2',
    );

    // 2. AI-off fallback: returns deterministic keyword-snippet answer + clickable citation with ai='off', tainted=false.
    const offRes = await runNotesKnowledgeQa(makeDeps(null), orgId, asUser(alice.userId), {
      question: 'Quy trình xuất hóa đơn là gì?',
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(false);
    expect(offRes.matchedCount).toBe(1);
    expect(offRes.answer).toContain('Quy trình xuất hóa đơn');
    expect(offRes.citations.map((c) => c.noteId)).toEqual([alicePrivateId]);

    // 2b. Empty-source query with AI enabled returns ai='no_matches', tainted=false, and skips model invocation.
    const spyModel: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({ answer: 'unused', citationIds: [] }),
        usage: { inputTokens: 1, outputTokens: 1 },
      })),
    };
    const noMatchRes = await runNotesKnowledgeQa(makeDeps(spyModel), orgId, asUser(alice.userId), {
      question: 'tu_khoa_khong_ton_tai_xyz_999',
      language: 'vi',
    });
    expect(noMatchRes.ai).toBe('no_matches');
    expect(noMatchRes.tainted).toBe(false);
    expect(noMatchRes.matchedCount).toBe(0);
    expect(noMatchRes.citations).toEqual([]);
    expect(spyModel.generate).not.toHaveBeenCalled();

    // 3. AI-enabled run: strictly drops forged foreign & Bob's private note IDs; stores counts-only metadata in member_vy_result.
    const forgedModel: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({
          answer: 'Cần kiểm tra MST khách hàng trước rồi xuất hóa đơn điện tử trong vòng 24 giờ.',
          citationIds: [alicePrivateId, bobPrivateId, randomForeignId],
        }),
        usage: { inputTokens: 80, outputTokens: 36 },
      })),
    };
    const aiDeps = makeDeps(forgedModel);
    const questionText = `Quy trình xuất hóa đơn ${QUESTION_MARKER} như thế nào?`;
    const aiRes = await runNotesKnowledgeQa(aiDeps, orgId, asUser(alice.userId), {
      question: questionText,
      language: 'vi',
    });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.answer).toContain('24 giờ');
    // Only Alice's retrieved note survives citation validation; Bob's private note and forged UUID are dropped!
    expect(aiRes.citations.map((c) => c.noteId)).toEqual([alicePrivateId]);

    const resultRows = await sqlAdmin<{ feature: string; body: string | null; private_read: boolean }>(
      `SELECT feature, body, private_read
         FROM ludy_kernel.member_vy_result
        WHERE org_id = $1 AND feature = 'notes.organize'`,
      [orgId],
    );
    expect(resultRows).toHaveLength(1);
    expect(resultRows[0]?.private_read).toBe(true);
    expect(resultRows[0]?.body).not.toContain(SECRET_TOKEN);
    expect(resultRows[0]?.body).not.toContain(QUESTION_MARKER);
    expect(resultRows[0]?.body).not.toContain('hóa đơn');
    const parsedCounts = JSON.parse(resultRows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(parsedCounts).toMatchObject({
      v: 1,
      kind: 'knowledge_qa',
      questionChars: questionText.length,
      sourceCount: 1,
      citationCount: 1,
      droppedCitations: 2,
    });

    // 4a. Real DB module budget exhaustion falls back deterministically with ai='budget' and tainted=false.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'module', 'notes', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'notes'), true, $2)`,
      [orgId, owner.userId],
    );
    const budgetRes = await runNotesKnowledgeQa(aiDeps, orgId, asUser(alice.userId), {
      question: 'xuất hóa đơn',
      language: 'vi',
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.citations.map((c) => c.noteId)).toEqual([alicePrivateId]);
    await sqlAdmin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1`, [orgId]);

    // 4b. Mid-run AiBudgetExhaustedError also falls back cleanly to ai='budget'.
    const exhaustedModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('module', null);
      }),
    };
    const midRunBudget = await runNotesKnowledgeQa(makeDeps(exhaustedModel), orgId, asUser(alice.userId), {
      question: 'xuất hóa đơn',
      language: 'vi',
    });
    expect(midRunBudget.ai).toBe('budget');
    expect(midRunBudget.tainted).toBe(false);
    expect(midRunBudget.citations.map((c) => c.noteId)).toEqual([alicePrivateId]);

    // 5. Extension token refusal: notes.knowledgeQa is NEVER allowlisted on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('knowledgeQa'))).toBe(false);
  });
});
