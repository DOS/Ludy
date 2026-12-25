// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 42B Slice 1 (#12670):
// Project Punch List / Snag List, Site Verification Photos & Client Handover Sign-Off Backend.
// Covers:
//   1) Static boundary guard: zero cross-schema SQL (ludy_finance/ludy_crm/ludy_sign) or cross-module imports.
//   2) Punch item CRUD, auto-coding, link validation (assignee/subcontract/task), search, summary,
//      status state machine, RBAC (member vs manager verify/waive/reopen), optimistic concurrency, and locks.
//   3) Site verification photo attach/list/delete, org storage-key enforcement, and blob cleanup queue triggers.
//   4) Client handover lifecycle, manager-only RBAC, open-critical readiness guard + explicit acknowledgement,
//      signed-handover strict immutability, voiding, draft-only delete, archived/template guards, cross-org isolation.
//   5) Client Portal read-only handover visibility via portal_link_open_v2 + zProjectPortalPublicView strict parsing,
//      ensuring zero leakage of client_contact, sign_envelope_id, created_by, draft/voided/private handovers, or internal punch rows.
//   6) PDPL personal-data erasure (redacts mutable rows while preserving immutable signed handovers) and
//      ludy_kernel.org_purge (removes all 3 tables including signed handovers and collects punch photo blob_keys).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLES,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  contract,
  zProjectHandoverDeleteResult,
  zProjectHandoverDetail,
  zProjectHandoverListResult,
  zProjectHandoverMutateResult,
  zProjectPortalPublicView,
  zProjectPunchItemDeleteResult,
  zProjectPunchItemDetail,
  zProjectPunchItemListResult,
  zProjectPunchItemMutateResult,
  zProjectPunchItemPhotoDeleteResult,
  zProjectPunchItemPhotoMutateResult,
  zProjectPunchListSummaryResult,
  type ProjectHandoverDeleteResult,
  type ProjectHandoverDetail,
  type ProjectHandoverListResult,
  type ProjectHandoverMutateResult,
  type ProjectPunchItemDeleteResult,
  type ProjectPunchItemDetail,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoDeleteResult,
  type ProjectPunchItemPhotoMutateResult,
  type ProjectPunchListSummaryResult,
  type ProjectSubcontractMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineCommand, defineQuery, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PUNCH_HANDOVER_SOURCE = fileURLToPath(new URL('../src/punch-handover.ts', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

describe('Wave 42B Slice 1 boundary guard (#12670)', () => {
  it('contains zero cross-schema SQL and zero imports from finance, crm, or sign modules', () => {
    const rawSource = readFileSync(PUNCH_HANDOVER_SOURCE, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_finance\b/);
    expect(codeOnly).not.toMatch(/\bludy_crm\b/);
    expect(codeOnly).not.toMatch(/\bludy_sign\b/);
    expect(codeOnly).not.toMatch(/modules\/finance|modules\/crm|modules\/sign/);
    expect(codeOnly).not.toMatch(/@ludy\/mod-finance|@ludy\/mod-crm|@ludy\/mod-sign/);
  });

  it('registers all 3 Wave 42B tables in offboarding EXPORT_TABLES and keeps photo attach off public oRPC', () => {
    const keys = Object.keys(EXPORT_TABLES);
    expect(keys).toContain('projects.project_punch_items');
    expect(keys).toContain('projects.project_punch_item_photos');
    expect(keys).toContain('projects.project_handovers');
    // Security regression: clients must upload photos via the server HTTP handler
    // (/api/projects/:projectId/punch-items/:itemId/photos), never pass arbitrary storage keys over oRPC.
    expect('attachPhoto' in contract.projects.punchItems).toBe(false);
  });
});

suite('Wave 42B Slice 1 (#12670): punch list, site verification photos & client handover sign-off', () => {
  const dbName = `ludy_test_w42b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  // In-memory stub for cross-module `sign.envelope.get` lookup so all eSign gate rules
  // are tested behaviorally without introducing a cross-module import from @ludy/mod-sign.
  const mockSignEnvelopes = new Map<
    string,
    { id: string; status: string; sourceKind: string | null; sourceId: string | null }
  >();
  const stubSignEnvelopeGet = defineQuery({
    name: 'sign.envelope.get',
    input: z.strictObject({ envelopeId: z.string().uuid() }),
    access: ['owner', 'admin', 'member', 'viewer'],
    handler: async (ctx, input) => {
      const env = mockSignEnvelopes.get(`${ctx.orgId}:${input.envelopeId}`);
      if (!env) throw new DomainError('NOT_FOUND', 404, 'Envelope not found');
      return { envelope: env };
    },
  });

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w42b-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'ludy-auth',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { email, userId };
  }

  async function inviteAndAccept(
    ownerId: string,
    orgId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w42b-s1-app-pw', ludy_worker: 'w42b-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w42b-s1-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'w42b-s1-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(appPool);

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    rt = new Runtime(db, {
      manifests,
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries, stubSignEnvelopeGet],
    });

    const testOrgPurgeCommand = defineCommand({
      name: 'kernel.org.purge',
      input: z.strictObject({ minDays: z.number().int() }),
      risk: 'R3',
      sideEffect: 'irreversible',
      access: 'system',
      handler: async (
        ctx,
        input,
      ): Promise<{
        outcome: string;
        counts: { deleted?: Record<string, number> };
        blobKeys: string[];
      }> => {
        const { rows } = await sql<{
          outcome: string;
          counts: { deleted?: Record<string, number> };
          blob_keys: string[];
        }>`SELECT outcome, counts, blob_keys FROM ludy_kernel.org_purge(${input.minDays}::int)`.execute(ctx.trx);
        const row = rows[0]!;
        return { outcome: row.outcome, counts: row.counts, blobKeys: row.blob_keys };
      },
    });

    workerRt = new Runtime(createDb(workerPool), { manifests }).register({
      commands: [...kernelCommands, ...projectsCommands, testOrgPurgeCommand],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }, 60_000);

  it('enforces punch list lifecycle, photo attachments, handover readiness, signed immutability, portal visibility, PDPL erasure, and org_purge', async () => {
    const owner = await newPerson('owner');
    const member = await newPerson('member');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'BuildCo Vietnam');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');

    await inviteAndAccept(owner.userId, orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    const project = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Villa District 2 Fit-Out',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const otherProject = await exec<{ projectId: string }>(otherOrgId, outsider.userId, 'projects.project.create', {
      name: 'Other Org Project',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const templateProject = await exec<{ templateId: string }>(orgId, owner.userId, 'projects.template.create', {
      name: 'Fit-Out Template',
      tasks: [{ title: 'Site inspection' }],
    });

    // Create a linked task and linked subcontract in the project.
    const taskRes = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: project.projectId,
      title: 'Inspect electrical panel',
      assigneePositionId: null,
    });
    const subRes = await exec<ProjectSubcontractMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create',
      {
        projectId: project.projectId,
        vendorName: 'MEP Subcontractor Co.',
        title: 'Electrical rough-in package',
        contractAmount: '150000000',
        status: 'active',
      },
    );

    // -----------------------------------------------------------------------
    // 1. Punch Items: CRUD, link validation, RBAC, transitions & locks
    // -----------------------------------------------------------------------

    // Reject cross-org assignee, cross-project subcontract, and unknown task.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Bad assignee',
        assigneeMemberId: outsider.userId,
      }),
      'PROJECT_PUNCH_ITEM_ASSIGNEE_NOT_FOUND',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Bad subcontract',
        subcontractId: randomUUID(),
      }),
      'PROJECT_PUNCH_ITEM_SUBCONTRACT_NOT_FOUND',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Bad task',
        taskId: randomUUID(),
      }),
      'PROJECT_PUNCH_ITEM_TASK_NOT_FOUND',
    );

    // Template project rejected cleanly with PROJECT_NOT_FOUND.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.create', {
        projectId: templateProject.templateId,
        title: 'Should not create on template',
      }),
      'PROJECT_NOT_FOUND',
    );

    // Viewer cannot create punch items.
    await expectErrorCode(
      exec(orgId, viewer.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Viewer blocked',
      }),
      'FORBIDDEN',
    );

    // Member creates a critical punch item linked to assignee, subcontract, and task.
    const criticalCreated = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Exposed live wiring in kitchen ceiling',
        description: 'Contact technician minh.nguyen@example.com to re-terminate junction box.',
        location: 'Floor 1 - Kitchen',
        severity: 'critical',
        assigneeMemberId: member.userId,
        subcontractId: subRes.subcontract.id,
        taskId: taskRes.taskId,
        dueDate: '2026-01-10',
      }),
    );
    expect(criticalCreated.item.code).toBe('PL-001');
    expect(criticalCreated.item.severity).toBe('critical');
    expect(criticalCreated.item.status).toBe('open');
    expect(criticalCreated.item.subcontractCode).toBe(subRes.subcontract.code);
    expect(criticalCreated.summary.openCriticalCount).toBe(1);
    expect(criticalCreated.summary.readyForHandover).toBe(false);

    // Duplicate explicit code rejected.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        code: 'PL-001',
        title: 'Duplicate code item',
      }),
      'PROJECT_PUNCH_ITEM_CODE_EXISTS',
    );

    // Long (>9-digit) custom code must NOT break subsequent auto-numbering (int4 overflow regression).
    const longCodeItem = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        code: 'PL-20261225001',
        title: 'Long custom code item',
        severity: 'minor',
      }),
    );
    expect(longCodeItem.item.code).toBe('PL-20261225001');
    await exec(orgId, owner.userId, 'projects.punch_item.delete', {
      projectId: project.projectId,
      punchItemId: longCodeItem.item.id,
    });

    // Create a minor punch item to test auto-numbering after long code, deletion & PDPL redaction later.
    const minorCreated = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Paint touch-up near stair railing for minh.nguyen@example.com',
        location: 'Staircase B',
        severity: 'minor',
      }),
    );
    expect(minorCreated.item.code).toBe('PL-002');

    // Optimistic concurrency stale check on update.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        location: 'Floor 1 - Pantry',
      }),
      'PROJECT_PUNCH_ITEM_STALE',
    );

    // Non-manager member cannot downgrade or delete their own critical punch item to bypass handover readiness.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
        severity: 'minor',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.delete', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
      }),
      'FORBIDDEN',
    );

    // Manager CAN downgrade a critical item's severity and restore it cleanly.
    const downgradedCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, owner.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
        severity: 'major',
      }),
    );
    expect(downgradedCrit.item.severity).toBe('major');
    const restoredCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, owner.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
        severity: 'critical',
      }),
    );
    expect(restoredCrit.item.severity).toBe('critical');

    const updatedCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
        expectedUpdatedAt: restoredCrit.item.updatedAt,
        location: 'Floor 1 - Main Kitchen',
      }),
    );
    expect(updatedCrit.item.location).toBe('Floor 1 - Main Kitchen');

    // Member transitions open -> in_progress -> ready_for_verify.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        status: 'verified',
      }),
      'PROJECT_PUNCH_ITEM_INVALID_TRANSITION',
    );
    const inProg = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        status: 'in_progress',
      }),
    );
    expect(inProg.item.status).toBe('in_progress');

    const readyVerify = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        status: 'ready_for_verify',
        resolutionNote: 'Junction box insulated and grounded.',
      }),
    );
    expect(readyVerify.item.status).toBe('ready_for_verify');

    // Member is DENIED verifying or waiving a punch item (manager/owner/admin only).
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        status: 'verified',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: minorCreated.item.id,
        status: 'waived',
      }),
      'FORBIDDEN',
    );

    // -----------------------------------------------------------------------
    // 2. Site Verification Photos + Blob Cleanup Queue
    // -----------------------------------------------------------------------
    const badPhotoId = randomUUID();
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.photo_attach', {
        photoId: badPhotoId,
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        kind: 'before',
        storageKey: `projects/${otherOrgId}/${badPhotoId}`,
      }),
      'INVALID',
    );

    const beforePhotoId = randomUUID();
    const beforeStorageKey = `projects/${orgId}/${beforePhotoId}`;
    const beforePhoto = zProjectPunchItemPhotoMutateResult.parse(
      await exec<ProjectPunchItemPhotoMutateResult>(
        orgId,
        member.userId,
        'projects.punch_item.photo_attach',
        {
          photoId: beforePhotoId,
          projectId: project.projectId,
          punchItemId: updatedCrit.item.id,
          kind: 'before',
          storageKey: beforeStorageKey,
          caption: 'Before fix by minh.nguyen@example.com',
          filename: 'wiring-before.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 42_000,
          sha256: 'a'.repeat(64),
        },
      ),
    );
    expect(beforePhoto.photo.kind).toBe('before');
    expect(beforePhoto.photo.storageKey).toBe(beforeStorageKey);

    // Duplicate photoId returns 409 CONFLICT rather than raw 23505.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.photo_attach', {
        photoId: beforePhotoId,
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        kind: 'before',
        storageKey: beforeStorageKey,
      }),
      'CONFLICT',
    );

    const verifyPhotoId = randomUUID();
    const verifyStorageKey = `projects/${orgId}/${verifyPhotoId}`;
    await exec<ProjectPunchItemPhotoMutateResult>(
      orgId,
      owner.userId,
      'projects.punch_item.photo_attach',
      {
        photoId: verifyPhotoId,
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        kind: 'verification',
        storageKey: verifyStorageKey,
        caption: 'Site engineer verification check',
        filename: 'wiring-verified.png',
        contentType: 'image/png',
        sizeBytes: 38_500,
        sha256: 'b'.repeat(64),
      },
    );

    // Non-creator member cannot delete owner's verification photo.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.photo_delete', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        photoId: verifyPhotoId,
      }),
      'FORBIDDEN',
    );

    // Creator member deletes their own before photo -> enqueued in task_attachment_blob_cleanup.
    const deletedPhoto = zProjectPunchItemPhotoDeleteResult.parse(
      await exec<ProjectPunchItemPhotoDeleteResult>(
        orgId,
        member.userId,
        'projects.punch_item.photo_delete',
        {
          projectId: project.projectId,
          punchItemId: updatedCrit.item.id,
          photoId: beforePhotoId,
        },
      ),
    );
    expect(deletedPhoto.deleted).toBe(true);
    expect(deletedPhoto.storageKey).toBe(beforeStorageKey);

    const cleanupCheck = await withAdmin((c) =>
      c.query<{ storage_key: string }>(
        `SELECT storage_key FROM ludy_projects.task_attachment_blob_cleanup WHERE org_id = $1 AND storage_key = $2`,
        [orgId, beforeStorageKey],
      ),
    );
    expect(cleanupCheck.rows.map((r) => r.storage_key)).toEqual([beforeStorageKey]);

    // Detail query returns remaining photo + accurate photoCount + canEdit=false for viewer.
    const detailRes = zProjectPunchItemDetail.parse(
      await query<ProjectPunchItemDetail>(orgId, viewer.userId, 'projects.punch_item.get', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
      }),
    );
    expect(detailRes.item.photoCount).toBe(1);
    expect(detailRes.photos).toHaveLength(1);
    expect(detailRes.photos[0]!.id).toBe(verifyPhotoId);
    expect(detailRes.canEdit).toBe(false);

    // Download metadata query returns verified metadata for readers and 404 for unknown/cross-org IDs.
    const downloadMeta = await query<{ photoId: string; storageKey: string; sha256: string }>(
      orgId,
      viewer.userId,
      'projects.punch_item.photo_download_meta',
      { photoId: verifyPhotoId },
    );
    expect(downloadMeta.photoId).toBe(verifyPhotoId);
    expect(downloadMeta.storageKey).toBe(verifyStorageKey);
    expect(downloadMeta.sha256).toBe('b'.repeat(64));

    await expectErrorCode(
      query(orgId, viewer.userId, 'projects.punch_item.photo_download_meta', {
        photoId: randomUUID(),
      }),
      'PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOrgId, outsider.userId, 'projects.punch_item.photo_download_meta', {
        photoId: verifyPhotoId,
      }),
      'PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND',
    );

    // List + summary queries with search filter.
    const listRes = zProjectPunchItemListResult.parse(
      await query<ProjectPunchItemListResult>(orgId, viewer.userId, 'projects.punch_item.list', {
        projectId: project.projectId,
        severity: 'critical',
        search: 'kitchen',
      }),
    );
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0]!.id).toBe(updatedCrit.item.id);

    const summaryRes = zProjectPunchListSummaryResult.parse(
      await query<ProjectPunchListSummaryResult>(orgId, viewer.userId, 'projects.punch_item.summary', {
        projectId: project.projectId,
      }),
    );
    expect(summaryRes.summary.total).toBe(2);
    expect(summaryRes.summary.openCriticalCount).toBe(1);
    expect(summaryRes.summary.readyForHandover).toBe(false);

    // -----------------------------------------------------------------------
    // 3. Handover: RBAC, Open-Critical Readiness Guard, Sign & Immutability
    // -----------------------------------------------------------------------

    // Non-manager member cannot create handovers.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Unauthorized Handover',
        handoverDate: '2026-12-25',
      }),
      'FORBIDDEN',
    );

    // Owner creates HO-001 (draft, portalVisible=true initially).
    const ho1 = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Phase 1 Structural & MEP Handover',
        handoverDate: '2026-12-25',
        scopeSummary: 'Completed all structural and electrical works for Floor 1.',
        clientName: 'Tran Van An',
        clientContact: 'private-client@example.com',
        portalVisible: true,
      }),
    );
    expect(ho1.handover.handoverNumber).toBe('HO-001');
    expect(ho1.handover.status).toBe('draft');

    // Duplicate handover number rejected.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        handoverNumber: 'HO-001',
        title: 'Duplicate HO',
        handoverDate: '2026-12-26',
      }),
      'PROJECT_HANDOVER_NUMBER_EXISTS',
    );

    // Long (>9-digit) custom handover number must not break subsequent auto-numbering.
    const hoLong = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        handoverNumber: 'HO-20261225001',
        title: 'Long custom handover number',
        handoverDate: '2026-12-26',
      }),
    );
    expect(hoLong.handover.handoverNumber).toBe('HO-20261225001');
    await exec(orgId, owner.userId, 'projects.handover.delete', {
      projectId: project.projectId,
      handoverId: hoLong.handover.id,
    });

    // Cannot sign directly from draft.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
        signedByClientName: 'Tran Van An',
      }),
      'PROJECT_HANDOVER_INVALID_TRANSITION',
    );

    // mark_ready BLOCKED while critical punch item PL-001 is still open (ready_for_verify).
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
        acknowledgeOpenCritical: false,
      }),
      'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
    );

    // Explicit acknowledgement overrides open-critical block on mark_ready,
    // but signing while critical items remain open STILL requires a fresh acknowledgeOpenCritical=true at sign time.
    const ho1Ready = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
        acknowledgeOpenCritical: true,
      }),
    );
    expect(ho1Ready.handover.status).toBe('ready');
    expect(ho1Ready.handover.openCriticalAcknowledged).toBe(true);

    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
        signedByClientName: 'Tran Van An',
      }),
      'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
    );

    // Void HO-001 -> clears portalVisible to false; cannot edit or delete once voided.
    const ho1Voided = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.void', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
      }),
    );
    expect(ho1Voided.handover.status).toBe('voided');
    expect(ho1Voided.handover.portalVisible).toBe(false);
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.update', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
        title: 'Edit voided',
      }),
      'PROJECT_HANDOVER_LOCKED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.delete', {
        projectId: project.projectId,
        handoverId: ho1.handover.id,
      }),
      'PROJECT_HANDOVER_LOCKED',
    );

    // Now owner verifies critical punch item PL-001 -> locked against edits/deletes/photo attach!
    const verifiedCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: updatedCrit.item.id,
        status: 'verified',
      }),
    );
    expect(verifiedCrit.item.status).toBe('verified');
    expect(verifiedCrit.item.verifiedBy).toBe(owner.userId);
    expect(verifiedCrit.item.verifiedAt).not.toBeNull();
    expect(verifiedCrit.summary.openCriticalCount).toBe(0);
    expect(verifiedCrit.summary.readyForHandover).toBe(true);

    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.update', {
        projectId: project.projectId,
        punchItemId: verifiedCrit.item.id,
        title: 'Cannot edit verified',
      }),
      'PROJECT_PUNCH_ITEM_LOCKED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.delete', {
        projectId: project.projectId,
        punchItemId: verifiedCrit.item.id,
      }),
      'PROJECT_PUNCH_ITEM_LOCKED',
    );

    // Member cannot reopen verified item.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.projectId,
        punchItemId: verifiedCrit.item.id,
        status: 'open',
      }),
      'FORBIDDEN',
    );

    // -----------------------------------------------------------------------
    // 3b. Handover eSign Envelope Gate (sourceKind, project binding, status, private project)
    // -----------------------------------------------------------------------
    const secondOrgProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Second Org Project', visibility: 'org', budgetCurrency: 'VND' },
    );
    const privateProject = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Private Executive Project', visibility: 'private', budgetCurrency: 'VND' },
    );

    const wrongKindEnvId = randomUUID();
    const otherProjEnvId = randomUUID();
    const declinedEnvId = randomUUID();
    const voidedEnvId = randomUUID();
    const expiredEnvId = randomUUID();
    const sentEnvId = randomUUID();
    const completedEnvId = randomUUID();
    const privateEnvId = randomUUID();

    mockSignEnvelopes.set(`${orgId}:${wrongKindEnvId}`, {
      id: wrongKindEnvId,
      status: 'completed',
      sourceKind: 'crm_quote',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${otherProjEnvId}`, {
      id: otherProjEnvId,
      status: 'completed',
      sourceKind: 'project_acceptance',
      sourceId: secondOrgProject.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${declinedEnvId}`, {
      id: declinedEnvId,
      status: 'declined',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${voidedEnvId}`, {
      id: voidedEnvId,
      status: 'voided',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${expiredEnvId}`, {
      id: expiredEnvId,
      status: 'expired',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${sentEnvId}`, {
      id: sentEnvId,
      status: 'sent',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${completedEnvId}`, {
      id: completedEnvId,
      status: 'completed',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    mockSignEnvelopes.set(`${orgId}:${privateEnvId}`, {
      id: privateEnvId,
      status: 'completed',
      sourceKind: 'project_acceptance',
      sourceId: privateProject.projectId,
    });

    // Unknown or cross-org signEnvelopeId MUST reject with PROJECT_HANDOVER_SIGN_ENVELOPE_NOT_FOUND
    // (maps DomainError with status === 404 from sign.envelope.get).
    const unknownEnvId = randomUUID();
    const otherOrgEnvId = randomUUID();
    mockSignEnvelopes.set(`${otherOrgId}:${otherOrgEnvId}`, {
      id: otherOrgEnvId,
      status: 'completed',
      sourceKind: 'project_acceptance',
      sourceId: project.projectId,
    });
    for (const missingEnvId of [unknownEnvId, otherOrgEnvId]) {
      await expectErrorCode(
        exec(orgId, owner.userId, 'projects.handover.create', {
          projectId: project.projectId,
          title: 'Unknown or cross-org eSign handover',
          handoverDate: '2026-12-26',
          signEnvelopeId: missingEnvId,
        }),
        'PROJECT_HANDOVER_SIGN_ENVELOPE_NOT_FOUND',
      );
    }

    // Wrong sourceKind, another project's envelope, and declined/voided/expired envelopes are all rejected at link time.
    for (const badEnvId of [
      wrongKindEnvId,
      otherProjEnvId,
      declinedEnvId,
      voidedEnvId,
      expiredEnvId,
    ]) {
      await expectErrorCode(
        exec(orgId, owner.userId, 'projects.handover.create', {
          projectId: project.projectId,
          title: 'Invalid eSign handover',
          handoverDate: '2026-12-26',
          signEnvelopeId: badEnvId,
        }),
        'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID',
      );
    }

    // Private projects cannot attach any eSign envelope.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.create', {
        projectId: privateProject.projectId,
        title: 'Private project eSign blocked',
        handoverDate: '2026-12-26',
        signEnvelopeId: privateEnvId,
      }),
      'PROJECT_HANDOVER_PRIVATE_ESIGN_FORBIDDEN',
    );

    // Owner creates HO-002 (portalVisible=true) with an in-flight ('sent') envelope for this project,
    // marks ready while 0 critical snags are open, and verifies sign rejects non-completed envelope.
    const ho2 = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Final Villa Handover minh.nguyen@example.com',
        handoverDate: '2026-12-26',
        scopeSummary: 'All critical snags verified and closed.',
        clientName: 'Le Thi Bich',
        clientContact: 'secret-handover-contact@example.com',
        signEnvelopeId: sentEnvId,
        portalVisible: true,
      }),
    );
    expect(ho2.handover.handoverNumber).toBe('HO-002');
    expect(ho2.handover.signEnvelopeId).toBe(sentEnvId);

    const ho2Ready = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
      }),
    );
    expect(ho2Ready.handover.status).toBe('ready');
    expect(ho2Ready.handover.openCriticalAcknowledged).toBe(false);

    // Signing with the linked non-completed ('sent') envelope MUST reject.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
        signedByClientName: 'Le Thi Bich (Client Director)',
      }),
      'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID',
    );

    // Regression: if a new critical punch item is opened AFTER mark_ready while openCriticalAcknowledged=false,
    // sign MUST reject with PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS until resolved.
    const lateCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Late critical defect found before sign-off',
        severity: 'critical',
      }),
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
        signedByClientName: 'Le Thi Bich (Client Director)',
        signEnvelopeId: completedEnvId,
      }),
      'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
    );
    await exec(orgId, owner.userId, 'projects.punch_item.delete', {
      projectId: project.projectId,
      punchItemId: lateCrit.item.id,
    });

    // Signing with a valid completed project_acceptance envelope for THIS project succeeds!
    const ho2Signed = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
        signedByClientName: 'Le Thi Bich (Client Director)',
        signEnvelopeId: completedEnvId,
      }),
    );
    expect(ho2Signed.handover.status).toBe('signed');
    expect(ho2Signed.handover.signEnvelopeId).toBe(completedEnvId);
    expect(ho2Signed.handover.openCriticalAcknowledged).toBe(false);
    expect(ho2Signed.handover.signedByClientName).toBe('Le Thi Bich (Client Director)');
    expect(ho2Signed.handover.signedAt).not.toBeNull();

    // Signed handover is STRICTLY IMMUTABLE across update, void, delete, mark_ready, sign.
    for (const [cmd, payload] of [
      ['projects.handover.update', { projectId: project.projectId, handoverId: ho2.handover.id, title: 'Tamper' }],
      ['projects.handover.void', { projectId: project.projectId, handoverId: ho2.handover.id }],
      ['projects.handover.delete', { projectId: project.projectId, handoverId: ho2.handover.id }],
      ['projects.handover.mark_ready', { projectId: project.projectId, handoverId: ho2.handover.id }],
      [
        'projects.handover.sign',
        { projectId: project.projectId, handoverId: ho2.handover.id, signedByClientName: 'Other' },
      ],
    ] as const) {
      await expectErrorCode(exec(orgId, owner.userId, cmd, payload), 'PROJECT_HANDOVER_SIGNED_IMMUTABLE');
    }

    // Security regression: setting custom GUC ludy.org_purge CANNOT bypass project_handovers_signed_immutable!
    await expect(
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT set_config('ludy.org_purge', $1, true)`, [orgId]);
          await c.query(`DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2`, [
            orgId,
            ho2.handover.id,
          ]);
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      }),
    ).rejects.toThrow(/PROJECT_HANDOVER_SIGNED_IMMUTABLE/);

    // Create a hidden ready handover (portalVisible=false) and a draft handover (portalVisible=true)
    // plus a disposable draft handover to verify draft delete.
    const ho3Hidden = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Internal Draft For minh.nguyen@example.com',
        handoverDate: '2026-12-27',
        clientName: 'minh.nguyen@example.com',
        clientContact: 'hidden-contact@example.com',
        portalVisible: false,
      }),
    );
    await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
      projectId: project.projectId,
      handoverId: ho3Hidden.handover.id,
    });

    const ho4Draft = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Draft Portal Handover Not Ready',
        handoverDate: '2026-12-28',
        portalVisible: true,
      }),
    );

    const ho5ToDelete = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Disposable Draft',
        handoverDate: '2026-12-29',
      }),
    );
    const ho5Deleted = zProjectHandoverDeleteResult.parse(
      await exec<ProjectHandoverDeleteResult>(orgId, owner.userId, 'projects.handover.delete', {
        projectId: project.projectId,
        handoverId: ho5ToDelete.handover.id,
      }),
    );
    expect(ho5Deleted.deleted).toBe(true);

    // Handover list & get queries.
    const hoList = zProjectHandoverListResult.parse(
      await query<ProjectHandoverListResult>(orgId, viewer.userId, 'projects.handover.list', {
        projectId: project.projectId,
      }),
    );
    expect(hoList.items.map((h) => h.handoverNumber)).toEqual(['HO-004', 'HO-003', 'HO-002', 'HO-001']);

    const hoDetail = zProjectHandoverDetail.parse(
      await query<ProjectHandoverDetail>(orgId, viewer.userId, 'projects.handover.get', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
      }),
    );
    expect(hoDetail.handover.status).toBe('signed');

    // Cross-org isolation: outsider cannot list/read/mutate orgId's punch items or handovers.
    await expectErrorCode(
      query(otherOrgId, outsider.userId, 'projects.punch_item.list', { projectId: project.projectId }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOrgId, outsider.userId, 'projects.handover.get', {
        projectId: project.projectId,
        handoverId: ho2.handover.id,
      }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      exec(otherOrgId, outsider.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Cross org inject',
        handoverDate: '2026-12-25',
      }),
      'PROJECT_NOT_FOUND',
    );
    expect(otherProject.projectId).not.toBe(project.projectId);

    // -----------------------------------------------------------------------
    // 4. Client Portal Read-Only Handover Visibility (portal_link_open_v2)
    // -----------------------------------------------------------------------
    const tokenHash = createHash('sha256').update('wave42b-s1-handover-portal-token').digest('hex');
    await exec(
      orgId,
      owner.userId,
      'projects.portal.link.create',
      {
        projectId: project.projectId,
        label: 'Client Handover Portal',
        expiresInDays: 30,
        tokenHash,
      },
    );

    const { rows: portalRows } = await sql<{ page: unknown }>`
      SELECT page FROM ludy_projects.portal_link_open_v2(${tokenHash}, NULL::text)`.execute(db);
    expect(portalRows).toHaveLength(1);
    const parsedPortal = zProjectPortalPublicView.parse(portalRows[0]!.page);
    expect(parsedPortal.requiresEmailOtp).toBe(false);
    if (parsedPortal.requiresEmailOtp === false) {
      // Only HO-002 (signed + portalVisible=true) is exposed; HO-001 (voided),
      // HO-003 (portalVisible=false), and HO-004 (draft) MUST be omitted.
      expect(parsedPortal.handovers).toHaveLength(1);
      expect(parsedPortal.handovers![0]).toMatchObject({
        id: ho2.handover.id,
        handoverNumber: 'HO-002',
        status: 'signed',
        clientName: 'Le Thi Bich',
        signedByClientName: 'Le Thi Bich (Client Director)',
      });
      expect(parsedPortal.punchReadiness).toEqual({
        total: 2,
        openCritical: 0,
        openMajor: 0,
        openMinor: 1,
        readyForVerify: 0,
        verified: 1,
        waived: 0,
      });

      const serialized = JSON.stringify(parsedPortal);
      expect(serialized).not.toContain('secret-handover-contact@example.com');
      expect(serialized).not.toContain('hidden-contact@example.com');
      expect(serialized).not.toContain('clientContact');
      expect(serialized).not.toContain('signEnvelopeId');
      expect(serialized).not.toContain(completedEnvId);
      expect(serialized).not.toContain('Exposed live wiring');
      expect(serialized).not.toContain(verifyStorageKey);
    }

    // -----------------------------------------------------------------------
    // 5. PDPL Personal-Data Erasure (mutable rows redacted, signed untouched & reported in kept)
    // -----------------------------------------------------------------------
    const eraseRes = await rt.execute<{
      erased: Array<{ column: string; rows: number }>;
      kept: Array<{ column: string; rows: number; reason: string }>;
    }>(
      'kernel.personal_data.erase',
      { value: 'minh.nguyen@example.com' },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(
      eraseRes.kept.some((k) => k.column === 'ludy_projects.project_handovers.title' && k.rows >= 1),
    ).toBe(true);

    const afterEraseMinor = await query<ProjectPunchItemDetail>(
      orgId,
      owner.userId,
      'projects.punch_item.get',
      { projectId: project.projectId, punchItemId: minorCreated.item.id },
    );
    expect(afterEraseMinor.item.title).not.toContain('minh.nguyen@example.com');

    const afterEraseHiddenHo = await query<ProjectHandoverDetail>(
      orgId,
      owner.userId,
      'projects.handover.get',
      { projectId: project.projectId, handoverId: ho3Hidden.handover.id },
    );
    expect(afterEraseHiddenHo.handover.title).not.toContain('minh.nguyen@example.com');
    expect(afterEraseHiddenHo.handover.clientName).not.toContain('minh.nguyen@example.com');

    // Signed handover HO-002 stays strictly immutable even though its title contained the email.
    const afterEraseSignedHo = await query<ProjectHandoverDetail>(
      orgId,
      owner.userId,
      'projects.handover.get',
      { projectId: project.projectId, handoverId: ho2.handover.id },
    );
    expect(afterEraseSignedHo.handover.title).toContain('minh.nguyen@example.com');
    expect(afterEraseSignedHo.handover.status).toBe('signed');

    // Deleting a non-verified punch item succeeds and returns summary.
    const minorDeleted = zProjectPunchItemDeleteResult.parse(
      await exec<ProjectPunchItemDeleteResult>(orgId, owner.userId, 'projects.punch_item.delete', {
        projectId: project.projectId,
        punchItemId: minorCreated.item.id,
      }),
    );
    expect(minorDeleted.deleted).toBe(true);
    expect(minorDeleted.summary.total).toBe(1);

    // Regression: removing a linked task or deleting a linked subcontract clears task_id / subcontract_id
    // via ON DELETE SET NULL while preserving the punch item (and satisfies Runtime write-declaration guard #1710).
    await exec(orgId, owner.userId, 'projects.task.remove', {
      projectId: project.projectId,
      taskId: taskRes.taskId,
    });
    await exec(orgId, owner.userId, 'projects.subcontract.delete', {
      projectId: project.projectId,
      subcontractId: subRes.subcontract.id,
    });
    const afterParentDeletes = zProjectPunchItemDetail.parse(
      await query<ProjectPunchItemDetail>(orgId, owner.userId, 'projects.punch_item.get', {
        projectId: project.projectId,
        punchItemId: criticalCreated.item.id,
      }),
    );
    expect(afterParentDeletes.item.id).toBe(criticalCreated.item.id);
    expect(afterParentDeletes.item.taskId).toBeNull();
    expect(afterParentDeletes.item.subcontractId).toBeNull();
    expect(afterParentDeletes.item.subcontractCode).toBeNull();

    // -----------------------------------------------------------------------
    // 6. Archived Project Guard
    // -----------------------------------------------------------------------
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: project.projectId });
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.create', {
        projectId: project.projectId,
        title: 'Blocked on archived project',
      }),
      'PROJECT_ARCHIVED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.projectId,
        title: 'Blocked handover on archived project',
        handoverDate: '2026-12-30',
      }),
      'PROJECT_ARCHIVED',
    );

    // Ensure ho4Draft is referenced so no unused var lint issue.
    expect(ho4Draft.handover.status).toBe('draft');

    // -----------------------------------------------------------------------
    // 7. org_purge deletes ALL 3 tables (including signed handovers) and collects photo blob_keys
    // -----------------------------------------------------------------------
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');

      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', owner.userId, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            orgId,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            command,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }
    });

    const purgeResult = await workerRt.execute<{
      outcome: string;
      counts: { deleted?: Record<string, number> };
      blobKeys: string[];
    }>(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'operator' }, orgId, idempotencyKey: randomUUID() },
    );

    expect(purgeResult.outcome).toBe('ok');
    expect(purgeResult.counts.deleted?.['ludy_projects.project_handovers']).toBeGreaterThanOrEqual(1);
    expect(purgeResult.blobKeys).toContain(verifyStorageKey);

    const remaining = await withAdmin((c) =>
      c.query<{ punch: string; photos: string; handovers: string }>(
        `SELECT
           (SELECT count(*)::text FROM ludy_projects.project_punch_items WHERE org_id = $1) AS punch,
           (SELECT count(*)::text FROM ludy_projects.project_punch_item_photos WHERE org_id = $1) AS photos,
           (SELECT count(*)::text FROM ludy_projects.project_handovers WHERE org_id = $1) AS handovers`,
        [orgId],
      ),
    );
    expect(remaining.rows[0]).toEqual({ punch: '0', photos: '0', handovers: '0' });
  }, 120_000);
});
