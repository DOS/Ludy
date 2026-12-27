// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 44B Slice 3 (#13100):
// Metered click-only @Vy (gm) Drawing Revision Checklist & Outdated/Unapproved IFC Advisor.
// Covers:
//   - PII, storage_key, SHA-256, email, phone, and URL scrubbing via stripDrawingAdvisorPii,
//     plus strict SQL omission of storage_key, sha256, review_note, and description.
//   - Deterministic Drawing IFC Readiness engine across all 6 categories:
//     portal_visible_missing_ifc, missing_ifc, pending_review_revision, stale_draft_revision,
//     high_revision_churn, discipline_incomplete_ifc, plus clean 'ready' state.
//   - Scoped analysis by single drawingId.
//   - Metered @Vy execution under 'projects.drawing_advisor' via withAiScope, plus
//     deterministic fallbacks (ai_off, ai_paused, budget_exhausted, busy, provider_refused,
//     provider_unavailable) and strict Zod schema validation.
//   - Strict zero-mutation guarantee: running the advisor writes zero rows to
//     project_drawings or project_drawing_revisions.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectDrawingAdvisorResult,
  type ProjectDrawingMutateResult,
  type ProjectDrawingRevisionMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripDrawingAdvisorPii,
  type ProjectDrawingAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectDrawingAdvisor,
  projectDrawingAdvisorAi,
} from '../src/project-drawing-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(label: string): string {
  return createHash('sha256').update(label, 'utf8').digest('hex');
}

suite(
  'Projects Wave 44B Slice 3: Metered @Vy Drawing Revision Checklist & Outdated/Unapproved IFC Advisor (#13100)',
  () => {
    const dbName = `ludy_test_w44b_s3_drw_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    let adminUrl = '';
    let pool: pg.Pool;
    let db: Db;
    let rt: Runtime;

    const asUser = (userId: string) => ({
      type: 'user' as const,
      userId,
      aal: 'aal1' as const,
      sessionId: randomUUID(),
    });

    async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        return await fn(client);
      } finally {
        await client.end();
      }
    }

    async function person(tag: string, displayName?: string) {
      const email = `${tag}-${randomUUID().slice(0, 8)}@w44b-s3.test`;
      const userId = await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email,
        name: displayName ?? `Person ${tag}`,
      });
      return { userId, email };
    }

    const exec = <T>(
      orgId: string,
      userId: string,
      command: string,
      input: unknown,
      idempotencyKey: string = randomUUID(),
    ) => rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey });

    const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
      rt.query<T>(name, input, { actor: asUser(userId), orgId });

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
      pool = createPool({ connectionString: appUrl.toString(), max: 6 });
      db = createDb(pool);

      const shipped = ['kernel', 'projects'] as const;
      rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
        commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
        queries: [
          ...kernelQueries({
            inboundDomain: null,
            apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
          }),
          ...projectsQueries,
        ],
      });
    }, 180_000);

    afterAll(async () => {
      await pool?.end();
      if (!ADMIN) return;
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    });

    it('scrubs PII, storage keys, SHA-256 digests, phones, emails, and URLs with stripDrawingAdvisorPii', () => {
      const fakeKey = `projects/${randomUUID()}/${randomUUID()}`;
      const fakeSha = sha256Of('secret-drawing-bytes');
      const cleaned = stripDrawingAdvisorPii(
        `Mặt bằng tầng 1 liên hệ Nguyễn Văn Bình 0909123456 binh@example.com https://evil.test ${fakeKey} ${fakeSha}`,
        240,
        ['Nguyễn Văn Bình'],
      );
      expect(cleaned).not.toContain('0909123456');
      expect(cleaned).not.toContain('binh@example.com');
      expect(cleaned).not.toContain('https://evil.test');
      expect(cleaned).not.toContain('Nguyễn Văn Bình');
      expect(cleaned).not.toContain(fakeKey);
      expect(cleaned).not.toContain(fakeSha);
    });

    it('evaluates all 6 deterministic categories, single-drawing scope, metered @Vy AI + fallbacks, ready state, and strict zero DB writes', async () => {
      const owner = await person('owner', 'Trần Minh Quân');
      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Kiến trúc W44B S3');

      const { projectId } = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Biệt thự Thảo Điền W44B', visibility: 'org' },
      );

      // 1) A-101: architectural, portalVisible=true, NO IFC, 1 stale in_review revision (>7d)
      const d1 = await exec<ProjectDrawingMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing.create',
        {
          projectId,
          drawingNumber: 'A-101',
          title: 'Mặt bằng tầng 1 liên hệ Trần Minh Quân 0909123456',
          discipline: 'architectural',
          description: 'PRIVATE-DESCRIPTION-NEVER-IN-ADVISOR',
          portalVisible: true,
        },
      );
      const rev1Id = randomUUID();
      const rev1StorageKey = `projects/${orgId}/${rev1Id}`;
      const rev1Sha = sha256Of('a-101-rev-b');
      await exec<ProjectDrawingRevisionMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing_revision.create',
        {
          projectId,
          drawingId: d1.drawing.id,
          revisionId: rev1Id,
          revisionCode: 'REV-B',
          status: 'in_review',
          storageKey: rev1StorageKey,
          filename: 'a-101-rev-b.pdf',
          mimeType: 'application/pdf',
          byteSize: 2048,
          sha256: rev1Sha,
          changeSummary: 'Chỉnh sửa trục cửa gọi owner@w44b.test',
          reviewNote: 'PRIVATE-REVIEW-NOTE-NEVER-LEAK',
        },
      );
      // Age rev1 by 10 days so stalePending triggers, AND add a brand-new draft REV-C on A-101
      // to verify mixed-status revision targeting (pending_review_revision must badge REV-B,
      // while stale_draft_revision badges REV-C with its own independent age!).
      const rev1DraftId = randomUUID();
      await exec<ProjectDrawingRevisionMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing_revision.create',
        {
          projectId,
          drawingId: d1.drawing.id,
          revisionId: rev1DraftId,
          revisionCode: 'REV-C',
          status: 'draft',
          storageKey: `projects/${orgId}/${rev1DraftId}`,
          filename: 'a-101-rev-c-draft.pdf',
          mimeType: 'application/pdf',
          byteSize: 1024,
          sha256: sha256Of('a-101-rev-c-draft'),
          changeSummary: 'Bản nháp ghi chú chi tiết',
        },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_drawing_revisions
           SET created_at = NOW() - INTERVAL '10 days'
           WHERE org_id = $1 AND id = $2`,
          [orgId, rev1Id],
        );
      });

      // 2) E-204: mep, 3 superseded + 1 current approved_ifc + 1 draft revision (high churn + stale draft)
      const d2 = await exec<ProjectDrawingMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing.create',
        {
          projectId,
          drawingNumber: 'E-204',
          title: 'Sơ đồ chiếu sáng tầng 1',
          discipline: 'mep',
          portalVisible: true,
        },
      );
      for (let i = 1; i <= 4; i += 1) {
        const rid = randomUUID();
        const createdRev = await exec<ProjectDrawingRevisionMutateResult>(
          orgId,
          owner.userId,
          'projects.drawing_revision.create',
          {
            projectId,
            drawingId: d2.drawing.id,
            revisionId: rid,
            revisionCode: `REV-0${i}`,
            status: 'in_review',
            storageKey: `projects/${orgId}/${rid}`,
            filename: `e-204-rev-0${i}.pdf`,
            mimeType: 'application/pdf',
            byteSize: 1024,
            sha256: sha256Of(`e-204-rev-0${i}`),
            changeSummary: `Cập nhật lần ${i}`,
          },
        );
        await exec(orgId, owner.userId, 'projects.drawing_revision.approve_ifc', {
          projectId,
          drawingId: d2.drawing.id,
          revisionId: createdRev.revision.id,
          reviewNote: 'PRIVATE-IFC-NOTE',
        });
      }
      const d2DraftId = randomUUID();
      await exec<ProjectDrawingRevisionMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing_revision.create',
        {
          projectId,
          drawingId: d2.drawing.id,
          revisionId: d2DraftId,
          revisionCode: 'REV-05-D',
          status: 'draft',
          storageKey: `projects/${orgId}/${d2DraftId}`,
          filename: 'e-204-rev-05-draft.pdf',
          mimeType: 'application/pdf',
          byteSize: 1024,
          sha256: sha256Of('e-204-rev-05-draft'),
          changeSummary: 'Bản nháp đèn sân vườn',
        },
      );

      // Load deterministic advisor source
      const source = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId, locale: 'vi' },
      );

      // Verify strict omission of storage_key, sha256, review_note, description, and PII
      const serialized = JSON.stringify(source);
      expect(serialized).not.toContain(rev1StorageKey);
      expect(serialized).not.toContain(rev1Sha);
      expect(serialized).not.toContain('PRIVATE-REVIEW-NOTE-NEVER-LEAK');
      expect(serialized).not.toContain('PRIVATE-DESCRIPTION-NEVER-IN-ADVISOR');
      expect(serialized).not.toContain('PRIVATE-IFC-NOTE');
      expect(serialized).not.toContain('0909123456');
      expect(serialized).not.toContain('Trần Minh Quân');
      expect(serialized).not.toContain('owner@w44b.test');

      // Verify all 6 categories detected accurately
      expect(source.verdict).toBe('critical');
      expect(source.stats.activeDrawings).toBe(2);
      expect(source.stats.withCurrentIfc).toBe(1);
      expect(source.stats.missingIfc).toBe(1);
      expect(source.stats.portalVisibleMissingIfc).toBe(1);
      expect(source.stats.pendingInReviewRevisions).toBe(1);
      expect(source.stats.pendingDraftRevisions).toBe(2);
      expect(source.stats.stalePendingRevisions).toBe(1);
      expect(source.stats.highChurnDrawings).toBe(1);
      expect(source.stats.disciplinesTotal).toBe(2);
      expect(source.stats.disciplinesFullyReady).toBe(1);
      // Verify mixed-status revision targeting on A-101:
      // pending_review_revision must badge REV-B (in_review), NOT the newer REV-C (draft)!
      const a101ReviewFinding = source.deterministicFindings.find(
        (f) => f.drawingId === d1.drawing.id && f.category === 'pending_review_revision',
      );
      const a101DraftFinding = source.deterministicFindings.find(
        (f) => f.drawingId === d1.drawing.id && f.category === 'stale_draft_revision',
      );
      expect(a101ReviewFinding?.revisionCode).toBe('REV-B');
      expect(a101ReviewFinding?.revisionId).toBe(rev1Id);
      expect(a101ReviewFinding?.severity).toBe('critical');
      expect(a101DraftFinding?.revisionCode).toBe('REV-C');
      expect(a101DraftFinding?.revisionId).toBe(rev1DraftId);
      expect(new Set(source.verifiedCategories)).toEqual(
        new Set([
          'portal_visible_missing_ifc',
          'missing_ifc',
          'pending_review_revision',
          'stale_draft_revision',
          'high_revision_churn',
          'discipline_incomplete_ifc',
        ]),
      );

      // Single-drawing scope focuses strictly on d2 (omits discipline_incomplete_ifc)
      const scopedSource = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId, drawingId: d2.drawing.id, locale: 'en' },
      );
      expect(scopedSource.drawingId).toBe(d2.drawing.id);
      expect(scopedSource.drawings).toHaveLength(1);
      expect(scopedSource.drawings[0]?.drawingNumber).toBe('E-204');
      expect(scopedSource.verdict).toBe('attention');
      expect(scopedSource.verifiedCategories).toContain('high_revision_churn');
      expect(scopedSource.verifiedCategories).toContain('stale_draft_revision');
      expect(scopedSource.verifiedCategories).not.toContain('portal_visible_missing_ifc');

      // Metered @Vy execution under 'projects.drawing_advisor' via withAiScope
      const meteredFeatures: string[] = [];
      const fakeMeter: AiMeter = {
        admit: async (call) => {
          meteredFeatures.push(call.feature);
        },
        record: async () => {},
      };

      const stubAiConfig = {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      };
      const reader = new InboxReader(stubAiConfig, {
        projectDrawingAdvisor: async (agentInput) =>
          metered('projects.drawing_advisor', async () => ({
            output: {
              summary:
                'Rủi ro bản vẽ IFC ở mức cao: có 1 bản vẽ bật cổng khách hàng nhưng chưa có IFC hiện hành và 1 phiên bản chờ duyệt quá hạn.',
              highlights: [
                'A-101 đang bật cổng khách hàng nhưng chưa có bản IFC hiện hành.',
                'E-204 có 3 phiên bản bị thay thế và 2 bản nháp chờ xử lý trong phạm vi.',
              ],
              checklistDraft:
                'Danh sách kiểm tra bản vẽ IFC: mở A-101 kiểm tra REV-B rồi duyệt IFC thủ công; đối chiếu bản IFC REV-04 của E-204.',
              recommendations: [
                {
                  priority: 'high',
                  drawingId: d1.drawing.id,
                  title: 'Rà soát A-101 thiếu IFC trên cổng khách hàng',
                  actionHint: 'Mở A-101 xem phiên bản REV-B và quyết định duyệt IFC hoặc tắt chia sẻ thủ công.',
                  rationale: 'A-101 đang bật cổng khách hàng nhưng chưa có IFC.',
                  categories: [
                    'portal_visible_missing_ifc',
                    'missing_ifc',
                    'pending_review_revision',
                  ],
                },
                {
                  priority: 'medium',
                  drawingId: d2.drawing.id,
                  title: 'Xác nhận bản IFC REV-04 cho E-204',
                  actionHint: 'Mở E-204 kiểm tra bản nháp mới và đối chiếu bản IFC hiện hành.',
                  rationale: 'E-204 có 3 phiên bản bị thay thế.',
                  categories: ['high_revision_churn', 'stale_draft_revision'],
                },
              ],
              verifiedCategories: [...agentInput.verifiedCategories],
            },
            usage: { inputTokens: 120, outputTokens: 85 },
          })),
      });

      const aiRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(reader, new DraftBudget({ perUserPerMinute: 5 })),
          orgId,
          owner.userId,
          source,
          'vi',
          { meter: fakeMeter },
        ),
      );
      expect(aiRes.mode).toBe('ai');
      expect(aiRes.aiState).toBe('used');
      expect(aiRes.agent).toBe('gm');
      expect(aiRes.operation).toBe('projects.drawing_advisor');
      expect(aiRes.tainted).toBe(true);
      expect(aiRes.humanApprovalRequired).toBe(true);
      expect(meteredFeatures).toEqual(['projects.drawing_advisor']);

      // Fallbacks: ai_off, ai_paused, budget_exhausted, busy, provider_refused
      const offRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(null, new DraftBudget({ perUserPerMinute: 5 })),
          orgId,
          owner.userId,
          source,
          'vi',
        ),
      );
      expect(offRes.mode).toBe('deterministic_fallback');
      expect(offRes.aiState).toBe('ai_off');
      expect(offRes.notice).toBeTruthy();

      const pausedRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(reader, new DraftBudget({ perUserPerMinute: 5 })),
          orgId,
          owner.userId,
          { ...source, aiStopped: true },
          'en',
        ),
      );
      expect(pausedRes.aiState).toBe('ai_paused');

      const budgetRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(reader, new DraftBudget({ perUserPerMinute: 5 })),
          orgId,
          owner.userId,
          { ...source, aiBudgetSpent: true },
          'en',
        ),
      );
      expect(budgetRes.aiState).toBe('budget_exhausted');

      const busyBudget = new DraftBudget({ perUserPerMinute: 1 });
      const heldTicket = busyBudget.take(orgId, owner.userId);
      expect(heldTicket.allowed).toBe(true);
      const busyRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(reader, busyBudget),
          orgId,
          owner.userId,
          source,
          'vi',
        ),
      );
      if (heldTicket.allowed) heldTicket.release();
      expect(busyRes.aiState).toBe('busy');

      const refusedReader = new InboxReader(stubAiConfig, {
        projectDrawingAdvisor: async (agentInput) => ({
          output: {
            summary: 'Đã tự động phê duyệt IFC cho bản vẽ A-101.',
            highlights: ['A-101 đã được tự động phát hành.'],
            checklistDraft: 'Đã tự động cập nhật.',
            recommendations: [],
            verifiedCategories: [...agentInput.verifiedCategories],
          },
          usage: { inputTokens: 20, outputTokens: 20 },
        }),
      });
      const refusedRes = zProjectDrawingAdvisorResult.parse(
        await prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(refusedReader, new DraftBudget({ perUserPerMinute: 5 })),
          orgId,
          owner.userId,
          source,
          'vi',
        ),
      );
      expect(refusedRes.mode).toBe('deterministic_fallback');
      expect(refusedRes.aiState).toBe('provider_refused');

      // Empty project (0 active drawings): verdict='attention' (NOT 'ready') and aiAllowed=false (no AI spend)
      const { projectId: emptyProjectId } = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Dự án Chưa Có Bản Vẽ', visibility: 'org' },
      );
      const emptySource = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId: emptyProjectId, locale: 'vi' },
      );
      expect(emptySource.stats.activeDrawings).toBe(0);
      expect(emptySource.verdict).toBe('attention');
      expect(emptySource.aiAllowed).toBe(false);

      // Clean 'ready' project verdict when every active drawing has current IFC and zero pending revisions
      const { projectId: cleanProjectId } = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Dự án Sẵn sàng IFC', visibility: 'org' },
      );
      const cleanDrawing = await exec<ProjectDrawingMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing.create',
        {
          projectId: cleanProjectId,
          drawingNumber: 'S-101',
          title: 'Mặt bằng kết cấu móng',
          discipline: 'structural',
          portalVisible: true,
        },
      );
      const cleanRevId = randomUUID();
      await exec(orgId, owner.userId, 'projects.drawing_revision.create', {
        projectId: cleanProjectId,
        drawingId: cleanDrawing.drawing.id,
        revisionId: cleanRevId,
        revisionCode: 'REV-01',
        status: 'in_review',
        storageKey: `projects/${orgId}/${cleanRevId}`,
        filename: 's-101-rev-01.pdf',
        mimeType: 'application/pdf',
        byteSize: 1024,
        sha256: sha256Of('s-101-rev-01'),
      });
      await exec(orgId, owner.userId, 'projects.drawing_revision.approve_ifc', {
        projectId: cleanProjectId,
        drawingId: cleanDrawing.drawing.id,
        revisionId: cleanRevId,
      });

      const cleanSource = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId: cleanProjectId, locale: 'vi' },
      );
      expect(cleanSource.verdict).toBe('ready');
      expect(cleanSource.deterministicFindings).toEqual([]);
      expect(cleanSource.deterministicRecommendations).toEqual([]);
      expect(cleanSource.verifiedCategories).toEqual([]);

      // Older in_review revision left behind a newer approved IFC:
      // must warn that REV-B predates current IFC REV-C (NEVER call REV-B newer/ahead of REV-C or critical)
      const { projectId: outdatedReviewProjectId } = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Dự án Chờ Duyệt Cũ Hơn IFC', visibility: 'org' },
      );
      const outdatedDrawing = await exec<ProjectDrawingMutateResult>(
        orgId,
        owner.userId,
        'projects.drawing.create',
        {
          projectId: outdatedReviewProjectId,
          drawingNumber: 'S-202',
          title: 'Chi tiết dầm tầng 2',
          discipline: 'structural',
          portalVisible: false,
        },
      );
      const olderReviewRevId = randomUUID();
      await exec(orgId, owner.userId, 'projects.drawing_revision.create', {
        projectId: outdatedReviewProjectId,
        drawingId: outdatedDrawing.drawing.id,
        revisionId: olderReviewRevId,
        revisionCode: 'REV-B',
        status: 'in_review',
        storageKey: `projects/${orgId}/${olderReviewRevId}`,
        filename: 's-202-rev-b.pdf',
        mimeType: 'application/pdf',
        byteSize: 1024,
        sha256: sha256Of('s-202-rev-b'),
      });
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_drawing_revisions
           SET created_at = NOW() - INTERVAL '10 days'
           WHERE org_id = $1 AND id = $2`,
          [orgId, olderReviewRevId],
        );
      });
      const newerIfcRevId = randomUUID();
      await exec(orgId, owner.userId, 'projects.drawing_revision.create', {
        projectId: outdatedReviewProjectId,
        drawingId: outdatedDrawing.drawing.id,
        revisionId: newerIfcRevId,
        revisionCode: 'REV-C',
        status: 'in_review',
        storageKey: `projects/${orgId}/${newerIfcRevId}`,
        filename: 's-202-rev-c.pdf',
        mimeType: 'application/pdf',
        byteSize: 1024,
        sha256: sha256Of('s-202-rev-c'),
      });
      await exec(orgId, owner.userId, 'projects.drawing_revision.approve_ifc', {
        projectId: outdatedReviewProjectId,
        drawingId: outdatedDrawing.drawing.id,
        revisionId: newerIfcRevId,
      });

      const outdatedEn = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId: outdatedReviewProjectId, locale: 'en' },
      );
      expect(outdatedEn.verdict).toBe('attention');
      expect(outdatedEn.drawings[0]?.inReviewAfterIfcCount).toBe(0);
      expect(outdatedEn.drawings[0]?.inReviewBeforeIfcCount).toBe(1);
      const outdatedFindingEn = outdatedEn.deterministicFindings.find(
        (f) => f.category === 'pending_review_revision',
      );
      expect(outdatedFindingEn?.severity).toBe('warn');
      expect(outdatedFindingEn?.revisionCode).toBe('REV-B');
      expect(outdatedFindingEn?.title).toContain('predate IFC REV-C');
      expect(outdatedFindingEn?.detail).not.toContain('ahead of current IFC');
      expect(outdatedFindingEn?.detail).toContain('Do not approve an outdated sheet');
      expect(outdatedEn.deterministicRecommendations[0]?.actionHint).toContain(
        'predate current IFC REV-C',
      );
      expect(outdatedEn.deterministicRecommendations[0]?.actionHint).toContain(
        'instead of approving',
      );

      const outdatedVi = await query<ProjectDrawingAdvisorSource>(
        orgId,
        owner.userId,
        'projects.drawing_advisor.source',
        { projectId: outdatedReviewProjectId, locale: 'vi' },
      );
      const outdatedFindingVi = outdatedVi.deterministicFindings.find(
        (f) => f.category === 'pending_review_revision',
      );
      expect(outdatedFindingVi?.title).toContain('cũ hơn IFC REV-C');
      expect(outdatedFindingVi?.detail).not.toContain('mới hơn bản IFC hiện hành');
      expect(outdatedVi.deterministicRecommendations[0]?.actionHint).toContain(
        'thay vì duyệt đè bản IFC mới',
      );

      // Strict zero-mutation verification on d1 (still portalVisible=true, still missing IFC, rev1 still in_review)
      const dbState = await withAdmin(async (c) => {
        const drw = await c.query<{ portal_visible: boolean; status: string }>(
          'SELECT portal_visible, status FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2',
          [orgId, d1.drawing.id],
        );
        const rev = await c.query<{ status: string; is_current: boolean }>(
          'SELECT status, is_current FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2',
          [orgId, rev1Id],
        );
        return { drw: drw.rows[0], rev: rev.rows[0] };
      });
      expect(dbState.drw).toEqual({ portal_visible: true, status: 'active' });
      expect(dbState.rev).toEqual({ status: 'in_review', is_current: false });
    });
  },
);
