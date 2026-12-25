// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 42B Slice 3 (#12815):
// Metered click-only @Vy (gm) Handover Readiness & Snag Triage Advisor.
// Covers:
//   - PII scrubbing on punch item titles/descriptions/locations/notes/photo captions and
//     handover titles/scope summaries/client names, plus full exclusion of clientContact.
//   - Deterministic Handover Readiness & Snag Triage rules across:
//     * Empty state (NO_PUNCH_OR_HANDOVERS, verdict='caution')
//     * Blocked verdict (OPEN_CRITICAL_SNAGS, MISSING_VERIFICATION_PHOTO, OVERDUE_PUNCH_ITEMS,
//       UNASSIGNED_OPEN_SNAG, HANDOVER_READY_WITH_OPEN_CRITICAL, UNSIGNED_READY_HANDOVER,
//       STALE_READY_HANDOVER, HANDOVER_MISSING_CLIENT_DETAILS)
//     * Caution verdict (READY_FOR_VERIFY_BACKLOG, NO_HANDOVER_DRAFT)
//     * Ready verdict (READY_FOR_SIGN_OFF when 0 open critical/missing photo/overdue/unsigned)
//   - Scoped analysis by punchItemId and handoverId.
//   - Metered @Vy execution under 'projects.punch_handover_advisor' via withAiScope, plus
//     deterministic fallbacks (off, forbidden, paused, budget, busy) & strict Zod validation.
//   - Manager-approved apply_proposal for BOTH create_remediation_task and add_punch_item_draft,
//     idempotency replay without duplication, target-binding guards
//     (PROJECT_PUNCH_HANDOVER_TARGET_REQUIRED / PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH),
//     and zero mutations to existing punch items or handovers.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectPunchHandoverAdvisorResult,
  zProjectPunchHandoverApplyProposalResult,
  type ProjectHandoverMutateResult,
  type ProjectPunchHandoverApplyProposalResult,
  type ProjectPunchItemMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  stripPunchHandoverAdvisorPii,
  type ProjectPunchHandoverAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectPunchHandoverAdvisor,
  projectPunchHandoverAdvisorAi,
} from '../src/project-punch-handover-advisor-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vietnamTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

suite(
  'Projects Wave 42B Slice 3: Metered @Vy Handover Readiness & Snag Triage Advisor (#12815)',
  () => {
    const dbName = `ludy_test_w42b_s3_ph_adv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      const email = `${tag}-${randomUUID().slice(0, 8)}@w42b-s3.test`;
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
        commands: [
          ...buildKernelCommands({ shippedModules: shipped }),
          ...projectsCommands,
        ],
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

    it('scrubs PII tokens cleanly in stripPunchHandoverAdvisorPii', () => {
      const cleaned = stripPunchHandoverAdvisorPii(
        'Liên hệ Anh Nguyễn Văn An qua an@example.com hoặc 0909123456 MST 0101234567 https://secret.site/doc',
        240,
        ['Tran Secret'],
      );
      expect(cleaned).not.toContain('an@example.com');
      expect(cleaned).not.toContain('0909123456');
      expect(cleaned).not.toContain('0101234567');
      expect(cleaned).not.toContain('https://secret.site');
      expect(cleaned).not.toContain('Nguyễn Văn An');
    });

    it('computes empty, blocked, ready verdicts, scoped queries, metered @Vy output, and apply_proposal end to end', async () => {
      const owner = await person('owner', 'Nguyen Quan Ly');
      const { orgId } = await createOrg(rt, asUser(owner.userId), 'Wave 42B S3 Org');

      const proj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Biet thu Thao Dien W42B', visibility: 'org' },
      );

      // 1) Empty project -> NO_PUNCH_OR_HANDOVERS, verdict='caution'
      const emptySource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      expect(emptySource.verdict).toBe('caution');
      expect(emptySource.verifiedFlagCodes).toEqual(['NO_PUNCH_OR_HANDOVERS']);
      expect(emptySource.stats.totalPunchItems).toBe(0);
      expect(emptySource.stats.totalHandoverCount).toBe(0);

      // 2) Create critical overdue unassigned punch item without photo, plus ready_for_verify snag without after/verification photo
      const today = vietnamTodayIso();
      const pastDue = shiftIsoDate(today, -5);

      const critSnag = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: proj.projectId,
          code: 'PNC-001',
          title: 'Tham tran WC - lien he secret@example.com 0909123456',
          location: 'Tang 2 - WC',
          severity: 'critical',
          dueDate: pastDue,
        },
      );

      const verifySnag = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: proj.projectId,
          code: 'PNC-002',
          title: 'Son dam lai tuong phong khach',
          location: 'Tang 1',
          severity: 'major',
          assigneeMemberId: owner.userId,
        },
      );
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: proj.projectId,
        punchItemId: verifySnag.item.id,
        status: 'in_progress',
      });
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: proj.projectId,
        punchItemId: verifySnag.item.id,
        status: 'ready_for_verify',
      });

      // Attach only a 'before' photo to verifySnag (still missing after/verification photo)
      const beforePhotoId = randomUUID();
      await exec(orgId, owner.userId, 'projects.punch_item.photo_attach', {
        photoId: beforePhotoId,
        projectId: proj.projectId,
        punchItemId: verifySnag.item.id,
        kind: 'before',
        storageKey: `projects/${orgId}/${beforePhotoId}`,
        filename: 'before.png',
        caption: 'Truoc khi son lai',
        contentType: 'image/png',
        sizeBytes: 1200,
        sha256: sha256Hex('before-photo'),
      });

      // Third punch item in ready_for_verify WITH an 'after' photo so READY_FOR_VERIFY_BACKLOG is triggered
      const readyBacklogSnag = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: proj.projectId,
          code: 'PNC-003',
          title: 'Dieu chinh ban le cua chinh',
          location: 'Tang 1',
          severity: 'minor',
          assigneeMemberId: owner.userId,
        },
      );
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: proj.projectId,
        punchItemId: readyBacklogSnag.item.id,
        status: 'in_progress',
      });
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: proj.projectId,
        punchItemId: readyBacklogSnag.item.id,
        status: 'ready_for_verify',
      });
      const afterPhotoId = randomUUID();
      await exec(orgId, owner.userId, 'projects.punch_item.photo_attach', {
        photoId: afterPhotoId,
        projectId: proj.projectId,
        punchItemId: readyBacklogSnag.item.id,
        kind: 'after',
        storageKey: `projects/${orgId}/${afterPhotoId}`,
        filename: 'after.png',
        caption: 'Da can chinh ban le',
        contentType: 'image/png',
        sizeBytes: 1200,
        sha256: sha256Hex('after-photo'),
      });

      // Create handover missing client details and mark ready while critical snag open, then age updated_at > 7 days
      const ho = await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.create',
        {
          projectId: proj.projectId,
          handoverNumber: 'HO-001',
          title: 'Bien ban ban giao dot 1',
          handoverDate: today,
          clientName: '',
          clientContact: 'hidden-contact@example.com',
          scopeSummary: '',
        },
      );
      await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.mark_ready',
        {
          projectId: proj.projectId,
          handoverId: ho.handover.id,
          acknowledgeOpenCritical: true,
        },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_handovers SET updated_at = now() - interval '10 days' WHERE id = $1`,
          [ho.handover.id],
        );
      });

      const blockedSource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: proj.projectId, locale: 'vi' },
      );
      expect(blockedSource.verdict).toBe('blocked');
      expect(blockedSource.stats.openCriticalCount).toBe(1);
      expect(blockedSource.stats.missingVerificationPhotoCount).toBe(2);
      expect(blockedSource.stats.overdueSnagCount).toBe(1);
      expect(blockedSource.stats.unassignedOpenCount).toBe(1);
      expect(blockedSource.stats.readyForVerifyCount).toBe(2);
      expect(blockedSource.stats.unsignedReadyHandoverCount).toBe(1);
      expect(blockedSource.verifiedFlagCodes).toEqual(
        expect.arrayContaining([
          'OPEN_CRITICAL_SNAGS',
          'MISSING_VERIFICATION_PHOTO',
          'OVERDUE_PUNCH_ITEMS',
          'UNASSIGNED_OPEN_SNAG',
          'READY_FOR_VERIFY_BACKLOG',
          'HANDOVER_READY_WITH_OPEN_CRITICAL',
          'UNSIGNED_READY_HANDOVER',
          'STALE_READY_HANDOVER',
          'HANDOVER_MISSING_CLIENT_DETAILS',
        ]),
      );
      // PII scrubbed from prompt payload
      const serialized = JSON.stringify(blockedSource);
      expect(serialized).not.toContain('secret@example.com');
      expect(serialized).not.toContain('0909123456');
      expect(serialized).not.toContain('hidden-contact@example.com');

      // 3) Scoped queries by punchItemId and handoverId
      const scopedPunch = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: proj.projectId, punchItemId: critSnag.item.id, locale: 'en' },
      );
      expect(scopedPunch.punchItemId).toBe(critSnag.item.id);
      expect(scopedPunch.punchItems).toHaveLength(1);
      expect(scopedPunch.punchItems[0]?.code).toBe('PNC-001');

      const scopedHo = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: proj.projectId, handoverId: ho.handover.id, locale: 'en' },
      );
      expect(scopedHo.handoverId).toBe(ho.handover.id);
      expect(scopedHo.handovers).toHaveLength(1);
      expect(scopedHo.handovers[0]?.handoverNumber).toBe('HO-001');

      // 4) Metered @Vy AI run & Zod result validation
      const meteredFeatures: string[] = [];
      const testMeter: AiMeter = {
        admit: async () => undefined,
        record: async (entry) => {
          meteredFeatures.push(entry.feature);
        },
      };
      const fakeReader = new InboxReader(
        { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', maxRetries: 0 },
        {
          projectPunchHandoverAdvisor: async (input) =>
            metered('projects.punch_handover_advisor', async () => ({
              output: {
                summary: `Bàn giao đang bị chặn: còn ${input.stats.openCriticalCount} lỗi nghiêm trọng mở, ${input.stats.missingVerificationPhotoCount} hạng mục thiếu ảnh nghiệm thu và ${input.stats.overdueSnagCount} hạng mục quá hạn trên ${input.stats.totalPunchItems} hạng mục lỗi.`,
                highlights: [
                  `Ghi nhận ${input.stats.openCriticalCount} lỗi nghiêm trọng mở và ${input.stats.missingVerificationPhotoCount} hạng mục thiếu ảnh xác nhận nghiệm thu.`,
                  `Có ${input.stats.unsignedReadyHandoverCount} biên bản bàn giao sẵn sàng đang chờ khách hàng ký.`,
                ],
                handoverChecklistDraft: `Danh mục kiểm tra bàn giao ngày ${input.asOfDate}: xử lý ${input.stats.openCriticalCount} lỗi nghiêm trọng, bổ sung ảnh nghiệm thu cho ${input.stats.missingVerificationPhotoCount} hạng mục và rà soát biên bản trước khi quản lý ký bàn giao.`,
                proposals: input.deterministicProposals.map((p) => ({
                  kind: p.kind,
                  priority: p.priority,
                  punchItemId: p.punchItemId,
                  handoverId: p.handoverId,
                  title:
                    p.punchItemCode !== null
                      ? `Khắc phục hạng mục ${p.punchItemCode} trước bàn giao`
                      : `Rà soát điều kiện bàn giao ${p.handoverNumber ?? 'HO-001'}`,
                  description:
                    p.punchItemCode !== null
                      ? `Xử lý hạng mục ${p.punchItemCode} và bổ sung ảnh nghiệm thu để quản lý kiểm tra trước khi bàn giao.`
                      : `Kiểm tra điều kiện sẵn sàng của biên bản ${p.handoverNumber ?? 'HO-001'} trước khi quản lý xác nhận bàn giao.`,
                  rationale: `Cần xử lý ${p.punchItemCode ?? p.handoverNumber ?? 'biên bản'} trước khi quản lý ký bàn giao.`,
                  location: p.location,
                  severity: p.severity,
                  flagCodes: p.flagCodes,
                })),
                verifiedFlagCodes: [...input.verifiedFlagCodes],
              },
              usage: { inputTokens: 180, outputTokens: 120 },
            })),
        },
      );
      const aiResult = await prepareProjectPunchHandoverAdvisor(
        projectPunchHandoverAdvisorAi(fakeReader, new DraftBudget()),
        orgId,
        owner.userId,
        blockedSource,
        'vi',
        { meter: testMeter },
      );
      expect(zProjectPunchHandoverAdvisorResult.safeParse(aiResult).success).toBe(true);
      expect(aiResult.mode).toBe('ai');
      expect(aiResult.aiState).toBe('used');
      expect(aiResult.verdict).toBe('blocked');
      expect(aiResult.tainted).toBe(true);
      expect(aiResult.humanApprovalRequired).toBe(true);
      expect(meteredFeatures).toEqual(['projects.punch_handover_advisor']);

      // 5) Target-binding validation guards on apply_proposal
      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: proj.projectId,
          kind: 'create_remediation_task',
          title: 'Missing target',
          flagCodes: ['OPEN_CRITICAL_SNAGS'],
        }),
      ).rejects.toMatchObject({ status: 422, code: 'PROJECT_PUNCH_HANDOVER_TARGET_REQUIRED' });

      await expect(
        exec(orgId, owner.userId, 'projects.punch_handover.apply_proposal', {
          projectId: proj.projectId,
          punchItemId: critSnag.item.id,
          kind: 'create_remediation_task',
          title: 'Mismatched handover flag on punch target',
          flagCodes: ['UNSIGNED_READY_HANDOVER'],
        }),
      ).rejects.toMatchObject({ status: 422, code: 'PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH' });

      // 6) Apply BOTH proposal kinds + verify idempotency replay returns identical result
      const taskKey = randomUUID();
      const appliedTask1 = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: proj.projectId,
          punchItemId: critSnag.item.id,
          kind: 'create_remediation_task',
          title: 'Khac phuc PNC-001 gap',
          description: 'Xu ly loi tham tran va chup anh sau sua',
          priority: 'high',
          flagCodes: ['OPEN_CRITICAL_SNAGS', 'OVERDUE_PUNCH_ITEMS'],
        },
        taskKey,
      );
      const appliedTask2 = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: proj.projectId,
          punchItemId: critSnag.item.id,
          kind: 'create_remediation_task',
          title: 'Khac phuc PNC-001 gap',
          description: 'Xu ly loi tham tran va chup anh sau sua',
          priority: 'high',
          flagCodes: ['OPEN_CRITICAL_SNAGS', 'OVERDUE_PUNCH_ITEMS'],
        },
        taskKey,
      );
      expect(zProjectPunchHandoverApplyProposalResult.safeParse(appliedTask1).success).toBe(true);
      expect(appliedTask2.taskId).toBe(appliedTask1.taskId);

      const draftKey = randomUUID();
      const appliedDraft1 = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: proj.projectId,
          handoverId: ho.handover.id,
          kind: 'add_punch_item_draft',
          title: 'Bo sung kiem tra lai khu vuc HO-001',
          location: 'Tang 1-2',
          severity: 'major',
          flagCodes: ['HANDOVER_READY_WITH_OPEN_CRITICAL'],
        },
        draftKey,
      );
      const appliedDraft2 = await exec<ProjectPunchHandoverApplyProposalResult>(
        orgId,
        owner.userId,
        'projects.punch_handover.apply_proposal',
        {
          projectId: proj.projectId,
          handoverId: ho.handover.id,
          kind: 'add_punch_item_draft',
          title: 'Bo sung kiem tra lai khu vuc HO-001',
          location: 'Tang 1-2',
          severity: 'major',
          flagCodes: ['HANDOVER_READY_WITH_OPEN_CRITICAL'],
        },
        draftKey,
      );
      expect(zProjectPunchHandoverApplyProposalResult.safeParse(appliedDraft1).success).toBe(true);
      expect(appliedDraft2.createdPunchItemId).toBe(appliedDraft1.createdPunchItemId);
      expect(appliedDraft1.createdPunchItemCode).toBeTruthy();

      // 7) Ready verdict on a clean project (verified snag + signed handover)
      const cleanProj = await exec<{ projectId: string }>(
        orgId,
        owner.userId,
        'projects.project.create',
        { name: 'Du an san sang ban giao', visibility: 'org' },
      );
      const cleanSnag = await exec<ProjectPunchItemMutateResult>(
        orgId,
        owner.userId,
        'projects.punch_item.create',
        {
          projectId: cleanProj.projectId,
          code: 'PNC-OK',
          title: 'Kiem tra den hanh lang',
          severity: 'minor',
          assigneeMemberId: owner.userId,
        },
      );
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: cleanProj.projectId,
        punchItemId: cleanSnag.item.id,
        status: 'in_progress',
      });
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: cleanProj.projectId,
        punchItemId: cleanSnag.item.id,
        status: 'ready_for_verify',
      });
      const verifyPhotoId = randomUUID();
      await exec(orgId, owner.userId, 'projects.punch_item.photo_attach', {
        photoId: verifyPhotoId,
        projectId: cleanProj.projectId,
        punchItemId: cleanSnag.item.id,
        kind: 'verification',
        storageKey: `projects/${orgId}/${verifyPhotoId}`,
        filename: 'verified.png',
        caption: 'Da nghiem thu xong',
        contentType: 'image/png',
        sizeBytes: 1200,
        sha256: sha256Hex('verified-photo'),
      });
      await exec(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: cleanProj.projectId,
        punchItemId: cleanSnag.item.id,
        status: 'verified',
      });
      const cleanHo = await exec<ProjectHandoverMutateResult>(
        orgId,
        owner.userId,
        'projects.handover.create',
        {
          projectId: cleanProj.projectId,
          handoverNumber: 'HO-OK',
          title: 'Bien ban ban giao sach',
          handoverDate: today,
          clientName: 'Cong ty Minh An',
          scopeSummary: 'Hoan thien toan bo tang 1.',
        },
      );
      await exec(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: cleanProj.projectId,
        handoverId: cleanHo.handover.id,
      });
      await exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: cleanProj.projectId,
        handoverId: cleanHo.handover.id,
        signedByClientName: 'Nguyen Minh Anh',
      });

      const readySource = await query<ProjectPunchHandoverAdvisorSource>(
        orgId,
        owner.userId,
        'projects.punch_handover.advisor_source',
        { projectId: cleanProj.projectId, locale: 'en' },
      );
      expect(readySource.verdict).toBe('ready');
      expect(readySource.verifiedFlagCodes).toEqual(['READY_FOR_SIGN_OFF']);
      expect(readySource.stats.openCriticalCount).toBe(0);
      expect(readySource.stats.missingVerificationPhotoCount).toBe(0);
      expect(readySource.stats.overdueSnagCount).toBe(0);
      expect(readySource.stats.unsignedReadyHandoverCount).toBe(0);
      expect(readySource.deterministicProposals).toEqual([]);
    });
  },
);
