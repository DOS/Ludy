// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 34D Slice 3 (Refs #10721):
//   - Bounded shared-only query `notes.vy.wiki_sop_audit_inputs` (ADR-0037):
//     * `viewer` denied with 403; non-whole-org scoped member denied with 403.
//     * Private notes (`visibility = 'private'`) structurally excluded; private `notebookId` returns 404.
//     * Shared `'org'` pages (stale > 90d, overdue SOP review, unverified SOP, orphan page) and active
//       Onboarding SOP Pack coverage stats aggregated with zero member PII.
//   - Kernel orchestrator `prepareNotesWikiSopAudit`:
//     * Short-circuits `empty`, `off`, `paused` (org kill-switch), `budget`, and `busy` (`DraftBudget`) at 0 tokens.
//     * Metered AI-on via `withAiScope` under `'wiki.sop_audit'` returns `aiState: 'used'`, `source: 'ai'`,
//       `tainted: true`, `humanApprovalRequired: true`, strictly validating against `zNoteWikiSopAuditResult`.
//     * Strictly zero DB writes during audit; explicit human `notes.note.create` saves a new draft
//       (`sopStatus: 'draft'`, `tainted: true`) without modifying the existing active SOP.
//     * Cross-org isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zNoteWikiSopAuditResult,
  type NotebookWritten,
  type NoteWritten,
  type SopOnboardingPackWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  notesCommands,
  notesQueries,
  type NotesWikiSopAuditInputs,
} from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  notesWikiSopAuditAi,
  prepareNotesWikiSopAudit,
} from '../src/notes-wiki-sop-audit-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Notes Wave 34D Slice 3: Metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter on PG17 (#10721)', () => {
  const dbName = `ludy_test_w34d_s3_wiki_sop_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    try {
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootPool.end();
    }
  });

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test-w34d-s3',
        subject: `${who}-${tag}`,
        email: `${who}-${tag}@example.com`,
        name: `User ${who}`,
      });
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, asUser(owner), `Wiki Audit Org ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
      [orgId, member, viewer],
    );

    return { owner, member, viewer, orgId, tag };
  }

  it('enforces viewer 403, ADR-0037 private-note exclusion, private notebook 404, metered AI-on, short-circuits, zero DB writes, and cross-org isolation', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();

    // 1. Viewer is rejected with 403.
    await expect(
      rt.query<NotesWikiSopAuditInputs>(
        'notes.vy.wiki_sop_audit_inputs',
        {},
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Empty org short-circuits at 0 tokens.
    const emptySource = await rt.query<NotesWikiSopAuditInputs>(
      'notes.vy.wiki_sop_audit_inputs',
      {},
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(emptySource.pages).toEqual([]);
    expect(emptySource.packs).toEqual([]);

    let spyCalls = 0;
    const spyReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'stub' },
      {
        notesWikiSopAudit: async () => {
          spyCalls += 1;
          return { output: null };
        },
      },
    );
    const emptyRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(spyReader, new DraftBudget()),
      orgA.orgId,
      orgA.owner,
      emptySource,
      'vi',
    );
    expect(emptyRes.aiState).toBe('empty');
    expect(emptyRes.source).toBe('deterministic');
    expect(emptyRes.tainted).toBe(true);
    expect(emptyRes.humanApprovalRequired).toBe(true);
    expect(spyCalls).toBe(0);

    // 3. Seed shared ('org') notebook + private notebook + private note + shared SOP & wiki pages + Onboarding SOP Pack.
    const sharedNb = await rt.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Sổ Wiki vận hành', visibility: 'org' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const privateNb = await rt.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Ghi chú mật cá nhân', visibility: 'private' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<NoteWritten>(
      'notes.note.create',
      {
        title: 'PRIVATE-SECRET-DO-NOT-LEAK',
        body: 'Nội dung riêng tư tuyệt mật của riêng chủ sở hữu.',
        visibility: 'private',
        notebookId: privateNb.notebookId,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const activeSop = await rt.execute<NoteWritten>(
      'notes.note.create',
      {
        title: 'Quy trình tiếp nhận khách hàng mới',
        body: 'Bước 1: Ghi nhận nhu cầu. Bước 2: Phản hồi trong 4 giờ làm việc.',
        visibility: 'org',
        notebookId: sharedNb.notebookId,
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2025-01-15',
        tags: ['sop', 'khach-hang'],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const secondPage = await rt.execute<NoteWritten>(
      'notes.note.create',
      {
        title: 'Hướng dẫn bàn giao dự án',
        body: 'Danh mục kiểm tra bàn giao trước khi ký biên bản nghiệm thu.',
        visibility: 'org',
        notebookId: sharedNb.notebookId,
        docKind: 'note',
        tags: ['wiki'],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Backdate activeSop updated_at by 120 days and clear verification to trigger stale_page + unverified_sop findings.
    await adminPool.query(
      `UPDATE ludy_notes.note
          SET updated_at = now() - interval '120 days',
              verified_at = NULL,
              verified_by = NULL
        WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, activeSop.noteId],
    );

    // Create Onboarding SOP Pack and assign member with overdue date so ack gap is recorded without member PII.
    const packCreated = await rt.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.create',
      {
        title: 'Bộ SOP hội nhập kinh doanh',
        roleLabel: 'Kinh doanh',
        items: [{ noteId: activeSop.noteId, required: true }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'notes.onboarding_pack.assign',
      {
        packId: packCreated.pack.id,
        assigneeUserIds: [orgA.member],
        dueOn: '2025-02-01',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Private notebookId must return 404 (no existence oracle).
    await expect(
      rt.query<NotesWikiSopAuditInputs>(
        'notes.vy.wiki_sop_audit_inputs',
        { notebookId: privateNb.notebookId },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org isolation: Org B cannot read Org A's shared notebook.
    await expect(
      rt.query<NotesWikiSopAuditInputs>(
        'notes.vy.wiki_sop_audit_inputs',
        { notebookId: sharedNb.notebookId },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Query scoped to shared org notebook.
    const source = await rt.query<NotesWikiSopAuditInputs>(
      'notes.vy.wiki_sop_audit_inputs',
      { notebookId: sharedNb.notebookId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );

    expect(source.notebookId).toBe(sharedNb.notebookId);
    expect(source.pages.map((p) => p.id).sort()).toEqual([activeSop.noteId, secondPage.noteId].sort());
    expect(JSON.stringify(source)).not.toContain('PRIVATE-SECRET-DO-NOT-LEAK');
    expect(JSON.stringify(source)).not.toContain('@example.com');
    expect(source.packs).toHaveLength(1);
    expect(source.packs[0]?.pendingAckCount).toBe(1);
    expect(source.packs[0]?.overdueAssignees).toBe(1);

    // Snapshot note count before audit to assert strictly zero DB writes during audit.
    const countBefore = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_notes.note WHERE org_id = $1`,
      [orgA.orgId],
    );

    // 4. AI-off deterministic baseline.
    const offRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(null, new DraftBudget()),
      orgA.orgId,
      orgA.member,
      source,
      'vi',
    );
    expect(zNoteWikiSopAuditResult.parse(offRes).aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);
    expect(offRes.counts.stalePages).toBe(1);
    expect(offRes.counts.overdueSopReviews).toBe(1);
    expect(offRes.counts.unverifiedSops).toBe(1);
    expect(offRes.counts.onboardingPendingAcks).toBe(1);

    // 5. Metered AI-on via withAiScope under 'wiki.sop_audit'.
    const meteredFeatures: string[] = [];
    const testMeter: AiMeter = {
      admit: async ({ feature }) => {
        meteredFeatures.push(feature);
      },
      record: async () => {},
    };
    const aiReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'stub' },
      {
        notesWikiSopAudit: async () =>
          metered('wiki.sop_audit', async () => ({
            output: {
              summary: `Điểm độ mới ${offRes.freshnessScore}/100 trên 2 trang dùng chung: 1 SOP quá hạn rà soát, 1 trang cũ trên 90 ngày và 1 lượt xác nhận hội nhập còn thiếu.`,
              drafts: [
                {
                  kind: 'sop_refresh' as const,
                  targetDocKind: 'sop' as const,
                  sourceNoteId: activeSop.noteId,
                  title: 'Bản nháp cập nhật SOP tiếp nhận khách hàng mới',
                  markdown:
                    '# Bản nháp cập nhật SOP tiếp nhận khách hàng mới\n\n## Các bước chính\n1. Tiếp nhận yêu cầu chuẩn.\n2. Phản hồi và xác nhận đầu mối xử lý.',
                  tags: ['sop', 'refresh-draft'],
                  rationale: 'SOP đang quá hạn rà soát và cần người phụ trách duyệt bản nháp mới.',
                },
              ],
            },
            usage: { inputTokens: 150, outputTokens: 200 },
          })),
      },
    );

    const aiRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(aiReader, new DraftBudget()),
      orgA.orgId,
      orgA.member,
      source,
      'vi',
      { meter: testMeter },
    );
    expect(zNoteWikiSopAuditResult.parse(aiRes).aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(meteredFeatures).toEqual(['wiki.sop_audit']);

    // 6. Budget exhaustion -> 'budget' fallback.
    const budgetReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: null, model: 'stub' },
      {
        notesWikiSopAudit: async () => {
          throw new AiBudgetExhaustedError('org', '2027-01-01');
        },
      },
    );
    const budgetRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(budgetReader, new DraftBudget()),
      orgA.orgId,
      orgA.member,
      source,
      'vi',
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');

    // 7. DraftBudget busy -> 'busy' at 0 tokens.
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = tightBudget.take(orgA.orgId, orgA.member);
    if (!held.allowed) {
      throw new Error('Expected DraftBudget ticket to be granted');
    }
    const busyRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(spyReader, tightBudget),
      orgA.orgId,
      orgA.member,
      source,
      'vi',
    );
    held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(spyCalls).toBe(0);

    // 8. Org kill-switch -> aiStopped = true -> 'paused' at 0 tokens.
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'org', '*', 'test pause', $2)`,
      [orgA.orgId, orgA.owner],
    );
    const pausedSource = await rt.query<NotesWikiSopAuditInputs>(
      'notes.vy.wiki_sop_audit_inputs',
      { notebookId: sharedNb.notebookId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(pausedSource.aiStopped).toBe(true);
    const pausedRes = await prepareNotesWikiSopAudit(
      notesWikiSopAuditAi(spyReader, new DraftBudget()),
      orgA.orgId,
      orgA.member,
      pausedSource,
      'vi',
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(spyCalls).toBe(0);

    // Strictly zero DB writes occurred across all audits.
    const countAfter = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_notes.note WHERE org_id = $1`,
      [orgA.orgId],
    );
    expect(countAfter.rows[0]?.cnt).toBe(countBefore.rows[0]?.cnt);

    // 9. Explicit human draft creation via notes.note.create creates a new draft SOP without touching activeSop.
    const proposedDraft = aiRes.drafts[0]!;
    const createdDraft = await rt.execute<NoteWritten>(
      'notes.note.create',
      {
        title: proposedDraft.title,
        body: proposedDraft.markdown,
        tags: proposedDraft.tags,
        visibility: 'org',
        notebookId: sharedNb.notebookId,
        docKind: 'sop',
        sopStatus: 'draft',
        tainted: true,
      },
      { actor: asUser(orgA.member), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(createdDraft.noteId).not.toBe(activeSop.noteId);

    const rowsCheck = await adminPool.query<{ id: string; sop_status: string; tainted: boolean; revision: number }>(
      `SELECT id, sop_status, tainted, revision
         FROM ludy_notes.note
        WHERE org_id = $1 AND id IN ($2, $3)`,
      [orgA.orgId, activeSop.noteId, createdDraft.noteId],
    );
    const activeRow = rowsCheck.rows.find((r) => r.id === activeSop.noteId);
    const draftRow = rowsCheck.rows.find((r) => r.id === createdDraft.noteId);
    expect(activeRow?.sop_status).toBe('active');
    expect(activeRow?.revision).toBe(1);
    expect(draftRow?.sop_status).toBe('draft');
    expect(draftRow?.tainted).toBe(true);
  });
});
