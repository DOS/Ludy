// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 18A Slice 3 (#8534, Epic #8531):
// member-scoped @Vy SOP Standardizer & Verified Internal Link Suggester (runNotesStandardizeSop).
// Verifies AI-off & budget fallbacks, zero automatic note mutation, strict private-note isolation
// across org members, forged/tampered link filtering, mid-flight TOCTOU revocation & source-change
// handling on BOTH model success and fallback paths, counts-only PII-free member_vy_result storage,
// vy.use permission gate, trashed note refusal, and EXTENSION_ROUTES exclusion.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Note } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesStandardizeSop, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const ALICE_PRIVATE_MARKER = 'NOI_DUNG_RIENG_ALICE_4477';
const BOB_PRIVATE_MARKER = 'NOI_DUNG_RIENG_BOB_6611';

suite('Wave 18A Slice 3 @Vy SOP Standardizer PG17 integration (#8534)', () => {
  const dbName = `ludy_test_notes_sop_vy_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'notes-sop-standardize',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const bob = await makePerson('bob');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Notes SOP Vy ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, alice.userId, bob.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}, aal: 'aal1' | 'aal2' = 'aal1') =>
      app.execute<O>(name, input, { actor: asUser(userId, aal), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      app.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, alice, bob, exec, query };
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

  it('handles AI-off & budget fallbacks without mutating note, enforces private-note isolation, and keeps member_vy_result PII-free', async () => {
    const { orgId, owner, alice, bob, exec, query } = await setupOrg();

    const originalTitle = 'Xử lý hoàn tiền khách hàng';
    const originalBody = `Bước 1 tiếp nhận mã đơn hoàn tiền (${ALICE_PRIVATE_MARKER}).\nBước 2 kiểm tra hóa đơn đối chiếu rồi trình duyệt chi.`;
    const { noteId: aliceNoteId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: originalTitle,
      body: originalBody,
      visibility: 'private',
    });
    const { noteId: sharedPolicyId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'Chính sách hoàn tiền công ty',
      body: 'Khách hàng được hoàn tiền trong vòng 7 ngày nếu lỗi kỹ thuật và có hóa đơn.',
      visibility: 'org',
    });
    const { noteId: bobPrivateId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: 'Ghi chú hoàn tiền riêng Bob',
      body: `Thông tin hoàn tiền VIP bí mật của Bob (${BOB_PRIVATE_MARKER}).`,
      visibility: 'private',
    });
    const randomForeignId = randomUUID();

    // 1. Cross-member private note refusal: Alice cannot standardize Bob's private note.
    await expect(
      runNotesStandardizeSop(makeDeps(null), orgId, asUser(alice.userId), {
        noteId: bobPrivateId,
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // 2. vy.use gate: revoking vy.use refuses with 403 VY_NOT_ALLOWED.
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: false },
      'aal2',
    );
    await expect(
      runNotesStandardizeSop(makeDeps(null), orgId, asUser(alice.userId), {
        noteId: aliceNoteId,
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: true },
      'aal2',
    );

    // 3. AI-off deterministic fallback: returns structured SOP + shared policy link, NEVER Bob's private note, NEVER mutates source note.
    const offRes = await runNotesStandardizeSop(makeDeps(null), orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(true);
    expect(offRes.draftBody).toContain('## Mục tiêu');
    expect(offRes.draftBody).toContain('## Các bước thực hiện');
    expect(offRes.suggestedReviewDays).toBe(90);
    expect(offRes.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);
    expect(offRes.suggestedLinks.map((l) => l.noteId)).not.toContain(bobPrivateId);

    // Verify source note is completely untouched (read-only proposal).
    const afterOffNote = await query<Note>(alice.userId, 'notes.note.get', { noteId: aliceNoteId });
    expect(afterOffNote.revision).toBe(1);
    expect(afterOffNote.title).toBe(originalTitle);
    expect(afterOffNote.body).toBe(originalBody);

    // 4. AI-enabled run: strips forged/private IDs, replaces tampered title with verified title, stores counts-only PII-free metadata.
    const forgedModel: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({
          draftTitle: 'SOP: Xử lý hoàn tiền khách hàng',
          draftBody: '## Mục tiêu\nHoàn tiền đúng chứng từ.\n\n## Các bước thực hiện\n1. Kiểm tra mã đơn.\n2. Đối chiếu hóa đơn.',
          suggestedReviewDays: 90,
          suggestedLinks: [
            { noteId: sharedPolicyId, title: 'TAMPERED TITLE', reason: 'Chính sách hoàn tiền gốc' },
            { noteId: bobPrivateId, title: 'Ghi chú hoàn tiền riêng Bob', reason: 'Private leak attempt' },
            { noteId: randomForeignId, title: 'Hallucinated', reason: 'Forged UUID' },
          ],
        }),
        usage: { inputTokens: 110, outputTokens: 64 },
      })),
    };
    const aiDeps = makeDeps(forgedModel);
    const aiRes = await runNotesStandardizeSop(aiDeps, orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      language: 'vi',
    });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.suggestedLinks).toEqual([
      {
        noteId: sharedPolicyId,
        title: 'Chính sách hoàn tiền công ty',
        reason: 'Chính sách hoàn tiền gốc',
      },
    ]);

    const resultRows = await sqlAdmin<{ feature: string; body: string | null; private_read: boolean }>(
      `SELECT feature, body, private_read
         FROM ludy_kernel.member_vy_result
        WHERE org_id = $1 AND feature = 'notes.organize'`,
      [orgId],
    );
    expect(resultRows).toHaveLength(1);
    expect(resultRows[0]?.private_read).toBe(true);
    expect(resultRows[0]?.body).not.toContain(ALICE_PRIVATE_MARKER);
    expect(resultRows[0]?.body).not.toContain(BOB_PRIVATE_MARKER);
    expect(resultRows[0]?.body).not.toContain('hoàn tiền');
    expect(resultRows[0]?.body).not.toContain(originalTitle);
    const parsedCounts = JSON.parse(resultRows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(parsedCounts).toMatchObject({
      v: 1,
      kind: 'sop_standardize',
      suggestedLinkCount: 1,
      droppedLinks: 2,
      suggestedReviewDays: 90,
    });

    // 5a. DB budget exhaustion falls back deterministically with ai='budget' and tainted=true.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'module', 'notes', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'notes'), true, $2)`,
      [orgId, owner.userId],
    );
    const budgetRes = await runNotesStandardizeSop(aiDeps, orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      language: 'vi',
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(true);
    expect(budgetRes.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);
    await sqlAdmin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1`, [orgId]);

    // 5b. Mid-run AiBudgetExhaustedError also falls back cleanly to ai='budget'.
    const exhaustedModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('module', null);
      }),
    };
    const midRunBudget = await runNotesStandardizeSop(makeDeps(exhaustedModel), orgId, asUser(alice.userId), {
      noteId: aliceNoteId,
      language: 'vi',
    });
    expect(midRunBudget.ai).toBe('budget');
    expect(midRunBudget.tainted).toBe(true);
    expect(midRunBudget.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);

    // 6. Trashed note is refused with 409 NOTE_IN_TRASH.
    const { noteId: trashedId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Ghi chú đã xóa',
      body: 'Nội dung tạm',
      visibility: 'private',
    });
    await exec(alice.userId, 'notes.note.delete', { noteId: trashedId });
    await expect(
      runNotesStandardizeSop(makeDeps(null), orgId, asUser(alice.userId), {
        noteId: trashedId,
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_IN_TRASH', status: 409 });

    // 7. Extension token refusal: notes.standardizeSop is NEVER allowlisted on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('standardizeSop'))).toBe(false);
  });

  it('enforces post-generation TOCTOU rechecks when candidate links are unshared/trashed or source note changes/revokes mid-flight', async () => {
    const { orgId, owner, alice, bob, exec } = await setupOrg();

    // Shared source note (authored by owner) + two shared candidates (authored by bob & owner).
    const { noteId: sourceId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'Quy trình tiếp nhận đơn hàng hoàn tiền',
      body: 'Kiểm tra mã đơn hàng hoàn tiền và hóa đơn gốc trước khi duyệt.',
      visibility: 'org',
      editableByOrg: true,
    });
    const { noteId: bobRevokedCandId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: 'Tài liệu hoàn tiền nội bộ Bob',
      body: 'Hướng dẫn hoàn tiền sẽ bị Bob thu hồi về riêng tư giữa chừng.',
      visibility: 'org',
    });
    const { noteId: liveCandId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'Chính sách hóa đơn hoàn tiền',
      body: 'Quy định đối chiếu hóa đơn khi hoàn tiền khách hàng.',
      visibility: 'org',
    });

    // Case 1: Model succeeds, but Bob unshares bobRevokedCandId mid-flight -> TOCTOU recheck drops it cleanly!
    const revokeCandidateModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(bob.userId, 'notes.note.set_visibility', {
          noteId: bobRevokedCandId,
          visibility: 'private',
        });
        return {
          text: JSON.stringify({
            draftTitle: 'SOP: Tiếp nhận đơn hàng hoàn tiền',
            draftBody: '## Mục tiêu\nChuẩn hóa tiếp nhận hoàn tiền.\n\n## Các bước thực hiện\n1. Kiểm tra hóa đơn.',
            suggestedReviewDays: 90,
            suggestedLinks: [
              { noteId: bobRevokedCandId, title: 'Tài liệu hoàn tiền nội bộ Bob', reason: 'Liên quan hoàn tiền' },
              { noteId: liveCandId, title: 'Chính sách hóa đơn hoàn tiền', reason: 'Đối chiếu hóa đơn' },
            ],
          }),
          usage: { inputTokens: 100, outputTokens: 60 },
        };
      }),
    };

    const resAfterRevoke = await runNotesStandardizeSop(makeDeps(revokeCandidateModel), orgId, asUser(alice.userId), {
      noteId: sourceId,
      language: 'vi',
    });
    expect(resAfterRevoke.ai).toBe('used');
    expect(resAfterRevoke.suggestedLinks.map((l) => l.noteId)).toEqual([liveCandId]);
    expect(resAfterRevoke.suggestedLinks.map((l) => l.noteId)).not.toContain(bobRevokedCandId);

    // Re-share bobRevokedCandId for Case 2 (TOCTOU drop on error/fallback path too!).
    await exec(bob.userId, 'notes.note.set_visibility', {
      noteId: bobRevokedCandId,
      visibility: 'org',
    });

    const revokeOnFallbackModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(bob.userId, 'notes.note.set_visibility', {
          noteId: bobRevokedCandId,
          visibility: 'private',
        });
        throw new Error('upstream timeout');
      }),
    };

    const fallbackAfterRevoke = await runNotesStandardizeSop(
      makeDeps(revokeOnFallbackModel),
      orgId,
      asUser(alice.userId),
      { noteId: sourceId, language: 'vi' },
    );
    expect(fallbackAfterRevoke.ai).toBe('unavailable');
    expect(fallbackAfterRevoke.tainted).toBe(true);
    expect(fallbackAfterRevoke.suggestedLinks.map((l) => l.noteId)).toEqual([liveCandId]);
    expect(fallbackAfterRevoke.suggestedLinks.map((l) => l.noteId)).not.toContain(bobRevokedCandId);

    // Case 3: Source note is edited mid-flight -> discards stale AI output and falls back cleanly on latest content.
    const editSourceMidFlightModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(owner.userId, 'notes.note.update', {
          noteId: sourceId,
          revision: 1,
          body: 'Nội dung mới cập nhật giữa chừng: bước xác nhận quản lý bắt buộc.',
        });
        return {
          text: JSON.stringify({
            draftTitle: 'SOP: Bản cũ không được trả về',
            draftBody: '## Mục tiêu\nNội dung cũ trước khi sửa.',
            suggestedReviewDays: 90,
            suggestedLinks: [],
          }),
          usage: { inputTokens: 80, outputTokens: 40 },
        };
      }),
    };

    const resAfterEdit = await runNotesStandardizeSop(makeDeps(editSourceMidFlightModel), orgId, asUser(alice.userId), {
      noteId: sourceId,
      language: 'vi',
    });
    expect(resAfterEdit.ai).toBe('unavailable');
    expect(resAfterEdit.tainted).toBe(true);
    expect(resAfterEdit.draftBody).toContain('xác nhận quản lý bắt buộc');
    expect(resAfterEdit.draftBody).not.toContain('Nội dung cũ trước khi sửa');

    // Case 4: Source note is unshared mid-flight (owner makes it private) -> Alice fails closed with 404 NOTE_NOT_FOUND.
    const revokeSourceMidFlightModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(owner.userId, 'notes.note.set_visibility', {
          noteId: sourceId,
          visibility: 'private',
        });
        return {
          text: JSON.stringify({
            draftTitle: 'SOP: Should never leak',
            draftBody: '## Mục tiêu\nShould never leak.',
            suggestedReviewDays: 90,
            suggestedLinks: [],
          }),
          usage: { inputTokens: 80, outputTokens: 40 },
        };
      }),
    };

    await expect(
      runNotesStandardizeSop(makeDeps(revokeSourceMidFlightModel), orgId, asUser(alice.userId), {
        noteId: sourceId,
        language: 'vi',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
  });

  it('enforces ADR-0037 org-SOP candidate visibility isolation and handles mid-flight visibility upgrades/downgrades (#8597)', async () => {
    const { orgId, alice, exec } = await setupOrg();

    const { noteId: orgSopId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Quy trình hoàn tiền bảo hành toàn công ty',
      body: 'Bước 1 kiểm tra phiếu hoàn tiền bảo hành. Bước 2 đối chiếu hóa đơn hoàn tiền bảo hành.',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    const { noteId: alicePrivateId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Ghi chú hoàn tiền bảo hành riêng mật của Alice',
      body: 'Nội dung riêng tư về hoàn tiền bảo hành chỉ mình Alice biết.',
      visibility: 'private',
    });
    const { noteId: sharedPolicyId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Chính sách hoàn tiền bảo hành công ty',
      body: 'Quy định hoàn tiền bảo hành áp dụng cho mọi đơn hàng.',
      visibility: 'org',
    });

    // 1. AI-off deterministic mode on org SOP: NEVER suggests Alice's own private note, only org-visible notes.
    const offRes = await runNotesStandardizeSop(makeDeps(null), orgId, asUser(alice.userId), {
      noteId: orgSopId,
      language: 'vi',
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);
    expect(offRes.suggestedLinks.map((l) => l.noteId)).not.toContain(alicePrivateId);

    // 2. AI-used mode on org SOP: even if model attempts to suggest Alice's private note ID, reverify drops it.
    const leakAttemptModel: ModelPort = {
      generate: vi.fn(async () => ({
        text: JSON.stringify({
          draftTitle: 'SOP: Hoàn tiền bảo hành',
          draftBody: '## Mục tiêu\nChuẩn hóa hoàn tiền bảo hành.\n\n## Các bước thực hiện\n1. Kiểm tra phiếu bảo hành.',
          suggestedReviewDays: 180,
          suggestedLinks: [
            { noteId: alicePrivateId, title: 'Ghi chú hoàn tiền bảo hành riêng mật của Alice', reason: 'Private leak' },
            { noteId: sharedPolicyId, title: 'Chính sách hoàn tiền bảo hành công ty', reason: 'Chính sách gốc' },
          ],
        }),
        usage: { inputTokens: 100, outputTokens: 60 },
      })),
    };
    const aiRes = await runNotesStandardizeSop(makeDeps(leakAttemptModel), orgId, asUser(alice.userId), {
      noteId: orgSopId,
      language: 'vi',
    });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);
    expect(aiRes.suggestedLinks.map((l) => l.noteId)).not.toContain(alicePrivateId);

    // 3. TOCTOU candidate downgrade: Alice's own org candidate becomes private mid-flight -> dropped from org SOP links.
    const { noteId: downgradingOrgCandId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Phụ lục hoàn tiền bảo hành',
      body: 'Chi tiết phụ lục hoàn tiền bảo hành.',
      visibility: 'org',
    });
    const downgradeCandModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(alice.userId, 'notes.note.set_visibility', {
          noteId: downgradingOrgCandId,
          visibility: 'private',
        });
        return {
          text: JSON.stringify({
            draftTitle: 'SOP: Hoàn tiền bảo hành',
            draftBody: '## Mục tiêu\nChuẩn hóa hoàn tiền bảo hành.',
            suggestedReviewDays: 180,
            suggestedLinks: [
              { noteId: downgradingOrgCandId, title: 'Phụ lục hoàn tiền bảo hành', reason: 'Phụ lục' },
              { noteId: sharedPolicyId, title: 'Chính sách hoàn tiền bảo hành công ty', reason: 'Chính sách gốc' },
            ],
          }),
          usage: { inputTokens: 90, outputTokens: 50 },
        };
      }),
    };
    const downgradeRes = await runNotesStandardizeSop(makeDeps(downgradeCandModel), orgId, asUser(alice.userId), {
      noteId: orgSopId,
      language: 'vi',
    });
    expect(downgradeRes.ai).toBe('used');
    expect(downgradeRes.suggestedLinks.map((l) => l.noteId)).toEqual([sharedPolicyId]);
    expect(downgradeRes.suggestedLinks.map((l) => l.noteId)).not.toContain(downgradingOrgCandId);

    // 4. TOCTOU source visibility upgrade: private source note shared to org mid-flight -> stale run invalidated and
    //    deterministic fallback reloads org-only candidates so Alice's private note is never leaked.
    const { noteId: upgradingSourceId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: 'Nháp quy trình hoàn tiền bảo hành mới',
      body: 'Kiểm tra phiếu hoàn tiền bảo hành và đối chiếu chứng từ.',
      visibility: 'private',
    });
    const upgradeSourceModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(alice.userId, 'notes.note.set_visibility', {
          noteId: upgradingSourceId,
          visibility: 'org',
        });
        return {
          text: JSON.stringify({
            draftTitle: 'SOP: Stale private run',
            draftBody: '## Mục tiêu\nStale output.',
            suggestedReviewDays: 90,
            suggestedLinks: [
              { noteId: alicePrivateId, title: 'Ghi chú hoàn tiền bảo hành riêng mật của Alice', reason: 'Stale private link' },
            ],
          }),
          usage: { inputTokens: 90, outputTokens: 50 },
        };
      }),
    };
    const upgradeRes = await runNotesStandardizeSop(makeDeps(upgradeSourceModel), orgId, asUser(alice.userId), {
      noteId: upgradingSourceId,
      language: 'vi',
    });
    expect(upgradeRes.ai).toBe('unavailable');
    const upgradeLinkIds = upgradeRes.suggestedLinks.map((l) => l.noteId);
    expect(upgradeLinkIds).toContain(sharedPolicyId);
    expect(upgradeLinkIds.every((id) => id === sharedPolicyId || id === orgSopId)).toBe(true);
    expect(upgradeLinkIds).not.toContain(alicePrivateId);
    expect(upgradeLinkIds).not.toContain(downgradingOrgCandId);
  });
});
