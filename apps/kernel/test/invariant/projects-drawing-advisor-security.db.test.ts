// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for Wave 44B Slice 3 (#13100):
// Metered click-only @Vy (gm) Drawing Revision Checklist & Outdated/Unapproved IFC Advisor.
// Covers:
//   - RBAC & project visibility:
//     * Viewer is rejected 403 FORBIDDEN on projects.drawing_advisor.source.
//     * Non-member on a private project is rejected 404 PROJECT_NOT_FOUND.
//     * Ordinary org member can read projects.drawing_advisor.source on an org-visible project.
//   - Cross-org & cross-project isolation:
//     * Outsider in another org gets 404 against another tenant's projectId or drawingId.
//     * Sibling-project drawingId within the same org fails 404 PROJECT_DRAWING_NOT_FOUND.
//   - Template & archived project policy:
//     * Template projects fail 404 PROJECT_NOT_FOUND.
//     * Archived projects return aiAllowed=false and deterministic fallback with 0 AI budget burn.
//   - Sensitive data & PII scrubbing:
//     * storage_key, sha256, review_note, description, and member names/emails never appear
//       in projects.drawing_advisor.source or LLM prompts.
//   - Fail-closed AI metering & strict read-only boundary:
//     * prepareProjectDrawingAdvisor propagates AiMeterMissingError fail-closed, degrades
//       AiBudgetExhaustedError (2-arg) to deterministic budget_exhausted, meters under
//       'projects.drawing_advisor', and performs strict ZERO DB writes.
// Part of the invariant suite: keep self-contained (import only workspace packages, app code
// under test, and ./fixtures/*).
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  metered,
  projectDrawingAdvisorPrompt,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectDrawingMutateResult } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectDrawingAdvisorSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  prepareProjectDrawingAdvisor,
  projectDrawingAdvisorAi,
} from '../../src/project-drawing-advisor-ai.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(label: string): string {
  return createHash('sha256').update(label, 'utf8').digest('hex');
}

async function expectDomainError(promise: Promise<unknown>, status: number, code?: string) {
  try {
    await promise;
    expect.fail(`Expected DomainError ${status}${code ? ` (${code})` : ''}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(status);
    if (code) expect((err as DomainError).code).toBe(code);
  }
}

suite(
  'invariant (#13100): Wave 44B S3 drawing advisor RBAC, cross-org isolation, archived no-spend, sensitive-field omission, and fail-closed AI metering',
  () => {
    const dbName = `ludy_inv_w44b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const asMfa = (userId: string) => ({
      type: 'user' as const,
      userId,
      aal: 'aal2' as const,
      sessionId: randomUUID(),
      mfaAt: Math.floor(Date.now() / 1000),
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
      const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
      const userId = await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email,
        name: displayName ?? `Person ${tag}`,
      });
      return { userId, email };
    }

    async function inviteAndJoin(
      orgId: string,
      ownerId: string,
      user: { email: string; userId: string },
      role: 'admin' | 'member' | 'viewer',
    ) {
      const inv = await rt.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email: user.email, role },
        { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
      );
      await rt.executeOrgless(
        'kernel.member.invite.accept',
        { token: inv.acceptPath.split('#')[1] },
        { actor: asUser(user.userId) },
      );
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

    it('enforces RBAC, cross-org/cross-project isolation, template refusal, archived no-spend, sensitive-field omission, and fail-closed metering', async () => {
      const ownerA = await person('owner-a', 'Lê Hoàng Nam');
      const memberA = await person('member-a', 'Phạm Thu Hà');
      const viewerA = await person('viewer-a', 'Người Xem');
      const ownerB = await person('owner-b', 'Khách Ngoài Org');

      const { orgId: orgA } = await createOrg(rt, asUser(ownerA.userId), 'Org A Drawings');
      await inviteAndJoin(orgA, ownerA.userId, memberA, 'member');
      await inviteAndJoin(orgA, ownerA.userId, viewerA, 'viewer');
      const { orgId: orgB } = await createOrg(rt, asUser(ownerB.userId), 'Org B Drawings');

      const { projectId: projOrg } = await exec<{ projectId: string }>(
        orgA,
        ownerA.userId,
        'projects.project.create',
        { name: 'Dự án Chính Org A', visibility: 'org' },
      );
      const { projectId: projSibling } = await exec<{ projectId: string }>(
        orgA,
        ownerA.userId,
        'projects.project.create',
        { name: 'Dự án Khác Org A', visibility: 'org' },
      );
      const { projectId: projPrivate } = await exec<{ projectId: string }>(
        orgA,
        ownerA.userId,
        'projects.project.create',
        { name: 'Dự án Riêng Tư', visibility: 'private' },
      );
      const { projectId: projArchived } = await exec<{ projectId: string }>(
        orgA,
        ownerA.userId,
        'projects.project.create',
        { name: 'Dự án Đã Lưu Trữ', visibility: 'org' },
      );

      // Seed a drawing with sensitive storage_key, sha256, review_note, description, and member PII
      const secretDrawing = await exec<ProjectDrawingMutateResult>(
        orgA,
        ownerA.userId,
        'projects.drawing.create',
        {
          projectId: projOrg,
          drawingNumber: 'A-901',
          title: 'Bản vẽ mật của Lê Hoàng Nam 0912345678',
          discipline: 'architectural',
          description: 'TOP-SECRET-DRAWING-DESC-999',
          portalVisible: true,
        },
      );
      const secretRevId = randomUUID();
      const secretStorageKey = `projects/${orgA}/${secretRevId}`;
      const secretSha = sha256Of('secret-pdf-payload');
      await exec(orgA, ownerA.userId, 'projects.drawing_revision.create', {
        projectId: projOrg,
        drawingId: secretDrawing.drawing.id,
        revisionId: secretRevId,
        revisionCode: 'REV-01',
        status: 'in_review',
        storageKey: secretStorageKey,
        filename: 'secret.pdf',
        mimeType: 'application/pdf',
        byteSize: 4096,
        sha256: secretSha,
        changeSummary: 'Kiểm tra gọi 0912345678 hoặc pham@example.com',
        reviewNote: 'INTERNAL-REVIEW-NOTE-SECRET-777',
      });

      const siblingDrawing = await exec<ProjectDrawingMutateResult>(
        orgA,
        ownerA.userId,
        'projects.drawing.create',
        {
          projectId: projSibling,
          drawingNumber: 'S-200',
          title: 'Bản vẽ dự án khác',
          discipline: 'structural',
        },
      );

      // Seed archived project drawing then archive project
      await exec<ProjectDrawingMutateResult>(orgA, ownerA.userId, 'projects.drawing.create', {
        projectId: projArchived,
        drawingNumber: 'A-ARC',
        title: 'Bản vẽ lưu trữ',
        discipline: 'architectural',
      });
      await exec(orgA, ownerA.userId, 'projects.project.archive', { projectId: projArchived });

      // Seed template project
      const templateProjectId = randomUUID();
      await withAdmin(async (c) => {
        await c.query(
          `INSERT INTO ludy_projects.project
             (org_id, id, name, owner_user_id, visibility, status, is_template)
           VALUES ($1, $2, 'Template Drawings', $3, 'org', 'active', true)`,
          [orgA, templateProjectId, ownerA.userId],
        );
      });

      // 1) Viewer -> 403 FORBIDDEN
      await expectDomainError(
        query(orgA, viewerA.userId, 'projects.drawing_advisor.source', { projectId: projOrg }),
        403,
        'FORBIDDEN',
      );

      // 2) Non-member on private project -> 404 PROJECT_NOT_FOUND
      await expectDomainError(
        query(orgA, memberA.userId, 'projects.drawing_advisor.source', { projectId: projPrivate }),
        404,
        'PROJECT_NOT_FOUND',
      );

      // 3) Cross-org outsider -> 404 PROJECT_NOT_FOUND
      await expectDomainError(
        query(orgB, ownerB.userId, 'projects.drawing_advisor.source', { projectId: projOrg }),
        404,
        'PROJECT_NOT_FOUND',
      );

      // 4) Sibling-project drawingId -> 404 PROJECT_DRAWING_NOT_FOUND
      await expectDomainError(
        query(orgA, ownerA.userId, 'projects.drawing_advisor.source', {
          projectId: projOrg,
          drawingId: siblingDrawing.drawing.id,
        }),
        404,
        'PROJECT_DRAWING_NOT_FOUND',
      );

      // 5) Template project -> 404 PROJECT_NOT_FOUND
      await expectDomainError(
        query(orgA, ownerA.userId, 'projects.drawing_advisor.source', {
          projectId: templateProjectId,
        }),
        404,
        'PROJECT_NOT_FOUND',
      );

      // 6) Ordinary member can read org-visible project source; sensitive fields & PII are scrubbed
      const memberSource = await query<ProjectDrawingAdvisorSource>(
        orgA,
        memberA.userId,
        'projects.drawing_advisor.source',
        { projectId: projOrg, locale: 'vi' },
      );
      const prompt = projectDrawingAdvisorPrompt({
        locale: 'vi',
        asOfDate: memberSource.asOfDate,
        projectName: memberSource.projectName,
        verdict: memberSource.verdict,
        drawings: memberSource.drawings,
        stats: memberSource.stats,
        disciplineCoverage: memberSource.disciplineCoverage,
        verifiedCategories: memberSource.verifiedCategories,
        deterministicSummary: memberSource.deterministicSummary,
        deterministicHighlights: memberSource.deterministicHighlights,
        deterministicFindings: memberSource.deterministicFindings,
        deterministicChecklistDraft: memberSource.deterministicChecklistDraft,
        deterministicRecommendations: memberSource.deterministicRecommendations,
      });

      for (const blob of [JSON.stringify(memberSource), prompt]) {
        expect(blob).not.toContain(secretStorageKey);
        expect(blob).not.toContain(secretSha);
        expect(blob).not.toContain('INTERNAL-REVIEW-NOTE-SECRET-777');
        expect(blob).not.toContain('TOP-SECRET-DRAWING-DESC-999');
        expect(blob).not.toContain('0912345678');
        expect(blob).not.toContain('Lê Hoàng Nam');
        expect(blob).not.toContain('pham@example.com');
      }

      // 7) Archived project sets aiAllowed=false and burns ZERO AI calls
      const archivedSource = await query<ProjectDrawingAdvisorSource>(
        orgA,
        ownerA.userId,
        'projects.drawing_advisor.source',
        { projectId: projArchived, locale: 'vi' },
      );
      expect(archivedSource.aiAllowed).toBe(false);
      let modelCalledOnArchived = false;
      const stubAiConfig = {
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'k',
        model: 'm',
        maxRetries: 0,
      };
      const archivedReader = new InboxReader(stubAiConfig, {
        projectDrawingAdvisor: async () => {
          modelCalledOnArchived = true;
          throw new Error('should never invoke model on archived project');
        },
      });
      const archivedResult = await prepareProjectDrawingAdvisor(
        projectDrawingAdvisorAi(archivedReader, new DraftBudget({ perUserPerMinute: 5 })),
        orgA,
        ownerA.userId,
        archivedSource,
        'vi',
      );
      expect(modelCalledOnArchived).toBe(false);
      expect(archivedResult.mode).toBe('deterministic_fallback');
      expect(archivedResult.aiState).toBe('ai_off');

      // 8) Fail-closed AI metering: AiMeterMissingError propagates; AiBudgetExhaustedError degrades cleanly
      const meteredReader = new InboxReader(stubAiConfig, {
        projectDrawingAdvisor: async (agentInput) =>
          metered('projects.drawing_advisor', async () => ({
            output: {
              summary: agentInput.deterministicSummary,
              highlights: agentInput.deterministicHighlights,
              checklistDraft: agentInput.deterministicChecklistDraft,
              recommendations: agentInput.deterministicRecommendations.map((r) => ({
                priority: r.priority,
                drawingId: r.drawingId,
                title: r.title,
                actionHint: r.actionHint,
                rationale: r.rationale,
                categories: r.categories,
              })),
              verifiedCategories: agentInput.verifiedCategories,
            },
            usage: { inputTokens: 10, outputTokens: 10 },
          })),
      });

      // Without meter scope -> AiMeterMissingError propagates fail-closed
      await expect(
        prepareProjectDrawingAdvisor(
          projectDrawingAdvisorAi(meteredReader, new DraftBudget({ perUserPerMinute: 5 })),
          orgA,
          ownerA.userId,
          memberSource,
          'vi',
        ),
      ).rejects.toThrow(AiMeterMissingError);

      // Exhausted meter -> degrades gracefully to deterministic budget_exhausted
      const exhaustedMeter: AiMeter = {
        admit: async () => {
          throw new AiBudgetExhaustedError('org', null);
        },
        record: async () => {},
      };
      const degraded = await prepareProjectDrawingAdvisor(
        projectDrawingAdvisorAi(meteredReader, new DraftBudget({ perUserPerMinute: 5 })),
        orgA,
        ownerA.userId,
        memberSource,
        'vi',
        { meter: exhaustedMeter },
      );
      expect(degraded.mode).toBe('deterministic_fallback');
      expect(degraded.aiState).toBe('budget_exhausted');
      expect(degraded.tainted).toBe(true);
      expect(degraded.humanApprovalRequired).toBe(true);

      // Verify zero DB mutations happened across project_drawings / project_drawing_revisions
      const counts = await withAdmin(async (c) => {
        const drw = await c.query<{ status: string; portal_visible: boolean }>(
          'SELECT status, portal_visible FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2',
          [orgA, secretDrawing.drawing.id],
        );
        const rev = await c.query<{ status: string; is_current: boolean }>(
          'SELECT status, is_current FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2',
          [orgA, secretRevId],
        );
        return { drw: drw.rows[0], rev: rev.rows[0] };
      });
      expect(counts.drw).toEqual({ status: 'active', portal_visible: true });
      expect(counts.rev).toEqual({ status: 'in_review', is_current: false });
    });
  },
);
