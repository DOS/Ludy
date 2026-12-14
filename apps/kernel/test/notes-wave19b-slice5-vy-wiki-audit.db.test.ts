// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 19B Slice 5 (#8782, Epic #8774):
// member-scoped @Vy Stale & Conflicting SOP/Wiki Auditor (runNotesAuditWiki).
// Verifies AI-on, AI-off deterministic fallback, DB & mid-run budget exhaustion,
// strict ZERO private-note leak (even if LLM tries to hallucinate/echo a private noteId),
// mid-flight note revocation / conversion to private TOCTOU stripping on BOTH AI and fallback paths,
// live DB title population (never trusting model-echoed titles), counts-only PII-free member_vy_result
// storage under feature 'notes.organize', vy.use permission gate, and EXTENSION_ROUTES exclusion.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { EXTENSION_ROUTES } from '../src/auth-extension.ts';
import { runNotesAuditWiki, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const okMeter: AiMeter = {
  admit: async () => {},
  record: async () => {},
};

const ALICE_PRIVATE_MARKER = 'BI_MAT_RIENG_ALICE_9911';
const BOB_PRIVATE_MARKER = 'BI_MAT_RIENG_BOB_8822';

suite('Wave 19B Slice 5 @Vy Stale & Conflicting SOP/Wiki Auditor PG17 integration (#8782)', () => {
  const dbName = `ludy_test_notes_wiki_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'notes-wiki-audit',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@example.com`,
        name: null,
      }),
    });
    const owner = await makePerson('owner');
    const alice = await makePerson('alice');
    const bob = await makePerson('bob');
    const { orgId } = await createOrg(app, asUser(owner.userId), `Notes Wiki Audit ${tag}`);

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, alice.userId, bob.userId],
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}, aal: 'aal1' | 'aal2' = 'aal1') =>
      app.execute<O>(name, input, { actor: asUser(userId, aal), orgId });

    return { orgId, owner, alice, bob, exec };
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

  it('audits shared org SOPs/Wiki with AI-off fallback, AI-on merge, budget fallback, zero private-note leak, counts-only storage, and EXTENSION_ROUTES exclusion', async () => {
    const { orgId, owner, alice, bob, exec } = await setupOrg();

    // Shared org SOP 1: active, verified, OVERDUE review + broken wikilink.
    const { noteId: overdueSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'SOP Hoàn tiền khách hàng lỗi kỹ thuật',
      body: '## Mục tiêu\nHoàn tiền trong 7 ngày khi đơn hàng gặp lỗi kỹ thuật. Xem [[Tài liệu không tồn tại]].',
      tags: ['hoan-tien', 'cskh'],
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    await exec(owner.userId, 'notes.note.set_sop_status', {
      noteId: overdueSopId,
      expectedRevision: 1,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2025-01-01',
    });

    // Shared org SOP 2: active, UNVERIFIED (legacy/imported row with verified_at = NULL), no reviewDueOn,
    // long body without ## headings, overlapping keywords with SOP 1.
    const { noteId: unverifiedConflictSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'Quy trình hoàn tiền khách hàng lỗi kỹ thuật 2024',
      body: 'Hoàn tiền cho khách hàng trong 14 ngày nếu sản phẩm lỗi kỹ thuật và đủ chứng từ đối chiếu. '.repeat(6),
      tags: ['hoan-tien', 'cskh'],
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
    });
    await sqlAdmin(
      `UPDATE ludy_notes.note SET verified_by = NULL, verified_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgId, unverifiedConflictSopId],
    );

    // Private notes (Alice's own private SOP + Bob's private SOP) MUST NEVER be read, scanned, or leaked.
    const { noteId: alicePrivateId } = await exec<{ noteId: string }>(alice.userId, 'notes.note.create', {
      title: `SOP Hoàn tiền riêng tư Alice (${ALICE_PRIVATE_MARKER})`,
      body: `Nội dung bí mật riêng của Alice (${ALICE_PRIVATE_MARKER}) với [[Link hỏng riêng tư]].`,
      tags: ['hoan-tien', 'cskh'],
      visibility: 'private',
      docKind: 'sop',
      sopStatus: 'active',
    });
    const { noteId: bobPrivateId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: `SOP Hoàn tiền riêng tư Bob (${BOB_PRIVATE_MARKER})`,
      body: `Nội dung bí mật riêng của Bob (${BOB_PRIVATE_MARKER}) với [[Link hỏng của Bob]].`,
      tags: ['hoan-tien', 'cskh'],
      visibility: 'private',
      docKind: 'sop',
      sopStatus: 'active',
    });
    const forgedId = randomUUID();

    // 1. vy.use permission gate -> 403 VY_NOT_ALLOWED.
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: false },
      'aal2',
    );
    await expect(
      runNotesAuditWiki(makeDeps(null), orgId, asUser(alice.userId), { language: 'vi' }),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    await exec(
      owner.userId,
      'kernel.member.permission.set',
      { userId: alice.userId, permission: 'vy.use', allowed: true },
      'aal2',
    );

    // 2. AI-off deterministic fallback: scans ONLY the 2 shared org docs, NEVER private notes.
    const offRes = await runNotesAuditWiki(makeDeps(null), orgId, asUser(alice.userId), { language: 'vi' });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(true);
    expect(offRes.scannedCount).toBe(2);

    const offKinds = new Set(offRes.findings.map((f) => f.kind));
    expect(offKinds.has('overdue_review')).toBe(true);
    expect(offKinds.has('unverified_sop')).toBe(true);
    expect(offKinds.has('broken_wikilink')).toBe(true);
    expect(offKinds.has('potential_conflict')).toBe(true);
    expect(offKinds.has('missing_structure')).toBe(true);

    const serializedOff = JSON.stringify(offRes);
    expect(serializedOff).not.toContain(alicePrivateId);
    expect(serializedOff).not.toContain(bobPrivateId);
    expect(serializedOff).not.toContain(ALICE_PRIVATE_MARKER);
    expect(serializedOff).not.toContain(BOB_PRIVATE_MARKER);

    // 3. AI-on run: verifies prompt NEVER receives private notes, strips hallucinated/private noteIds,
    // populates live DB titles, and stores counts-only PII-free metadata in member_vy_result.
    const capturedPrompts: string[] = [];
    const hostileModel: ModelPort = {
      generate: vi.fn(async (_who, prompt) => {
        capturedPrompts.push(`${prompt.system}\n${prompt.user}`);
        return {
          text: JSON.stringify({
            summary: 'Hai SOP hoàn tiền đang mâu thuẫn thời hạn 7 ngày và 14 ngày.',
            findings: [
              {
                kind: 'potential_conflict',
                severity: 'high',
                title: 'Mâu thuẫn thời hạn hoàn tiền 7 ngày vs 14 ngày',
                detail: 'SOP chính quy định 7 ngày còn bản 2024 quy định 14 ngày cho cùng lỗi kỹ thuật.',
                noteIds: [overdueSopId, unverifiedConflictSopId],
                suggestedAction: 'create_todo',
                suggestedTodoTitle: 'Thống nhất thời hạn hoàn tiền',
              },
              {
                kind: 'overdue_review',
                severity: 'high',
                title: 'Attempt to echo Alice private note',
                detail: 'Leaked private note attempt.',
                noteIds: [alicePrivateId],
                suggestedAction: 'open_note',
              },
              {
                kind: 'overdue_review',
                severity: 'high',
                title: 'Attempt to echo Bob private note',
                detail: 'Leaked Bob private note attempt.',
                noteIds: [bobPrivateId],
                suggestedAction: 'open_note',
              },
              {
                kind: 'overdue_review',
                severity: 'high',
                title: 'Hallucinated UUID',
                detail: 'Unknown note.',
                noteIds: [forgedId],
                suggestedAction: 'open_note',
              },
            ],
          }),
          usage: { inputTokens: 180, outputTokens: 110 },
        };
      }),
    };

    const aiDeps = makeDeps(hostileModel);
    const aiRes = await runNotesAuditWiki(aiDeps, orgId, asUser(alice.userId), { language: 'vi' });
    expect(aiRes.ai).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.scannedCount).toBe(2);

    // Model prompt NEVER saw either private note.
    expect(capturedPrompts[0]).not.toContain(alicePrivateId);
    expect(capturedPrompts[0]).not.toContain(bobPrivateId);
    expect(capturedPrompts[0]).not.toContain(ALICE_PRIVATE_MARKER);
    expect(capturedPrompts[0]).not.toContain(BOB_PRIVATE_MARKER);

    // Returned findings NEVER contain private or forged noteIds, and titles match live DB rows.
    const allReturnedIds = aiRes.findings.flatMap((f) => f.noteIds);
    expect(allReturnedIds).not.toContain(alicePrivateId);
    expect(allReturnedIds).not.toContain(bobPrivateId);
    expect(allReturnedIds).not.toContain(forgedId);
    const conflictFinding = aiRes.findings.find((f) => f.kind === 'potential_conflict');
    expect(conflictFinding?.title).toContain('7 ngày vs 14 ngày');
    expect(conflictFinding?.noteTitles).toEqual([
      'SOP Hoàn tiền khách hàng lỗi kỹ thuật',
      'Quy trình hoàn tiền khách hàng lỗi kỹ thuật 2024',
    ]);

    // member_vy_result stores counts ONLY under feature 'notes.organize' (zero titles, bodies, or PII).
    const resultRows = await sqlAdmin<{ feature: string; body: string | null; private_read: boolean }>(
      `SELECT feature, body, private_read
         FROM ludy_kernel.member_vy_result
        WHERE org_id = $1 AND feature = 'notes.organize'`,
      [orgId],
    );
    expect(resultRows).toHaveLength(1);
    expect(resultRows[0]?.private_read).toBe(true);
    expect(resultRows[0]?.body).not.toContain('hoàn tiền');
    expect(resultRows[0]?.body).not.toContain(ALICE_PRIVATE_MARKER);
    expect(resultRows[0]?.body).not.toContain(BOB_PRIVATE_MARKER);
    const parsedCounts = JSON.parse(resultRows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(parsedCounts).toMatchObject({
      v: 1,
      kind: 'wiki_audit',
      scannedCount: 2,
      findingsCount: aiRes.findings.length,
    });

    // 4a. DB budget exhaustion falls back deterministically with ai='budget' and tainted=true.
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'module', 'notes', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'notes'), true, $2)`,
      [orgId, owner.userId],
    );
    const dbBudgetRes = await runNotesAuditWiki(aiDeps, orgId, asUser(alice.userId), { language: 'vi' });
    expect(dbBudgetRes.ai).toBe('budget');
    expect(dbBudgetRes.tainted).toBe(true);
    expect(dbBudgetRes.scannedCount).toBe(2);
    expect(dbBudgetRes.findings.some((f) => f.kind === 'overdue_review')).toBe(true);
    await sqlAdmin(`DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1`, [orgId]);

    // 4b. Mid-run AiBudgetExhaustedError also falls back cleanly to ai='budget'.
    const midBudgetModel: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('module', null);
      }),
    };
    const midBudgetRes = await runNotesAuditWiki(makeDeps(midBudgetModel), orgId, asUser(alice.userId), {
      language: 'vi',
    });
    expect(midBudgetRes.ai).toBe('budget');
    expect(midBudgetRes.tainted).toBe(true);
    expect(midBudgetRes.scannedCount).toBe(2);

    // 5. Extension token refusal: notes.auditWiki is NEVER allowlisted on EXTENSION_ROUTES.
    expect(EXTENSION_ROUTES.some((r) => r.path.includes('auditWiki'))).toBe(false);
  });

  it('enforces post-generation TOCTOU re-verification when a shared org note is converted to private or trashed mid-flight', async () => {
    const { orgId, owner, alice, bob, exec } = await setupOrg();

    const { noteId: liveOrgSopId } = await exec<{ noteId: string }>(owner.userId, 'notes.note.create', {
      title: 'SOP Giao nhận hàng hóa chuẩn',
      body: '## Mục tiêu\nKiểm tra đủ hàng hóa trước khi bàn giao vận chuyển.',
      tags: ['giao-nhan', 'van-hanh'],
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'draft',
    });
    await exec(owner.userId, 'notes.note.set_sop_status', {
      noteId: liveOrgSopId,
      expectedRevision: 1,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2025-01-01',
    });

    const { noteId: bobRevokingSopId } = await exec<{ noteId: string }>(bob.userId, 'notes.note.create', {
      title: 'SOP Giao nhận hàng hóa nội bộ Bob',
      body: 'Bản nháp giao nhận hàng hóa mà Bob sẽ chuyển về riêng tư giữa chừng.',
      tags: ['giao-nhan', 'van-hanh'],
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
    });

    // Case 1: Model succeeds, but Bob converts bobRevokingSopId to private mid-flight ->
    // TOCTOU strips bobRevokingSopId, drops findings referencing it (including the conflict pair),
    // and replaces AI summary with fresh deterministic summary so zero revoked content leaks.
    const revokeMidFlightModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(bob.userId, 'notes.note.set_visibility', {
          noteId: bobRevokingSopId,
          visibility: 'private',
        });
        return {
          text: JSON.stringify({
            summary: 'Bản SOP Giao nhận hàng hóa nội bộ Bob đang mâu thuẫn với SOP Giao nhận hàng hóa chuẩn.',
            findings: [
              {
                kind: 'potential_conflict',
                severity: 'high',
                title: 'Xung đột giao nhận hàng hóa',
                detail: 'Hai tài liệu giao nhận hàng hóa trùng nhau.',
                noteIds: [liveOrgSopId, bobRevokingSopId],
                suggestedAction: 'create_todo',
              },
              {
                kind: 'unverified_sop',
                severity: 'medium',
                title: 'SOP Bob chưa xác nhận',
                detail: 'SOP nội bộ Bob chưa xác nhận hiệu lực.',
                noteIds: [bobRevokingSopId],
                suggestedAction: 'open_note',
              },
            ],
          }),
          usage: { inputTokens: 120, outputTokens: 80 },
        };
      }),
    };

    const resAfterRevoke = await runNotesAuditWiki(
      makeDeps(revokeMidFlightModel),
      orgId,
      asUser(alice.userId),
      { language: 'vi' },
    );
    // Mid-flight revocation fails closed on ALL AI-authored prose and falls back deterministically over live docs only.
    expect(resAfterRevoke.ai).toBe('unavailable');
    expect(resAfterRevoke.tainted).toBe(true);
    expect(resAfterRevoke.scannedCount).toBe(1);
    expect(resAfterRevoke.summary).not.toContain('nội bộ Bob');
    expect(resAfterRevoke.findings.flatMap((f) => f.noteIds)).not.toContain(bobRevokingSopId);
    expect(resAfterRevoke.findings.some((f) => f.kind === 'potential_conflict')).toBe(false);
    expect(resAfterRevoke.findings.some((f) => f.kind === 'overdue_review' && f.noteIds.includes(liveOrgSopId))).toBe(true);

    // Case 2: In-place mid-flight body redaction on a shared org SOP -> fails closed and discards stale AI prose.
    const redactMidFlightModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(owner.userId, 'notes.note.update', {
          noteId: liveOrgSopId,
          revision: 2,
          body: '## Mục tiêu\nNội dung đã biên tập lại sau khi gỡ thông tin nhạy cảm.',
        });
        return {
          text: JSON.stringify({
            summary: 'Bản cũ trước khi gỡ thông tin nhạy cảm.',
            findings: [],
          }),
          usage: { inputTokens: 90, outputTokens: 40 },
        };
      }),
    };
    const resAfterRedact = await runNotesAuditWiki(
      makeDeps(redactMidFlightModel),
      orgId,
      asUser(alice.userId),
      { language: 'vi' },
    );
    expect(resAfterRedact.ai).toBe('unavailable');
    expect(resAfterRedact.tainted).toBe(true);
    expect(resAfterRedact.summary).not.toContain('Bản cũ trước khi gỡ');

    // Case 3: Re-share, then Bob converts to private AND model fails -> fallback re-reads fresh docs & strips it too!
    await exec(bob.userId, 'notes.note.set_visibility', {
      noteId: bobRevokingSopId,
      visibility: 'org',
    });
    const revokeOnErrorModel: ModelPort = {
      generate: vi.fn(async () => {
        await exec(bob.userId, 'notes.note.set_visibility', {
          noteId: bobRevokingSopId,
          visibility: 'private',
        });
        throw new Error('upstream timeout');
      }),
    };

    const fallbackAfterRevoke = await runNotesAuditWiki(
      makeDeps(revokeOnErrorModel),
      orgId,
      asUser(alice.userId),
      { language: 'vi' },
    );
    expect(fallbackAfterRevoke.ai).toBe('unavailable');
    expect(fallbackAfterRevoke.tainted).toBe(true);
    expect(fallbackAfterRevoke.scannedCount).toBe(1);
    expect(fallbackAfterRevoke.findings.flatMap((f) => f.noteIds)).not.toContain(bobRevokingSopId);
    expect(fallbackAfterRevoke.findings.some((f) => f.noteIds.includes(liveOrgSopId))).toBe(true);
  });
});
