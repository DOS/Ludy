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
  type ProjectPortalLinkCreateResult,
  type ProjectPunchItemDeleteResult,
  type ProjectPunchItemDetail,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoDeleteResult,
  type ProjectPunchItemPhotoMutateResult,
  type ProjectPunchListSummaryResult,
  type ProjectSubcontractMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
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

  it('registers all 3 Wave 42B tables in offboarding EXPORT_TABLES', () => {
    expect(EXPORT_TABLES).toContain('projects.project_punch_items');
    expect(EXPORT_TABLES).toContain('projects.project_punch_item_photos');
    expect(EXPORT_TABLES).toContain('projects.project_handovers');
  });
});

suite('Wave 42B Slice 1 (#12670): punch list, site verification photos & client handover sign-off', () => {
  const dbName = `ludy_test_w42b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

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

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);

    rt = new Runtime(db, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), adminPool?.end()]);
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

    const project = await exec<{ id: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Villa District 2 Fit-Out',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const otherProject = await exec<{ id: string }>(otherOrgId, outsider.userId, 'projects.project.create', {
      name: 'Other Org Project',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const templateProject = await exec<{ id: string }>(orgId, owner.userId, 'projects.template.create', {
      name: 'Fit-Out Template',
      tasks: [{ title: 'Site inspection' }],
    });

    // Create a linked task and linked subcontract in the project.
    const taskRes = await exec<{ taskId: string }>(orgId, owner.userId, 'projects.task.create', {
      projectId: project.id,
      title: 'Inspect electrical panel',
    });
    const subRes = await exec<ProjectSubcontractMutateResult>(
      orgId,
      owner.userId,
      'projects.subcontract.create',
      {
        projectId: project.id,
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
        projectId: project.id,
        title: 'Bad assignee',
        assigneeMemberId: outsider.userId,
      }),
      'PROJECT_PUNCH_ITEM_ASSIGNEE_NOT_FOUND',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Bad subcontract',
        subcontractId: randomUUID(),
      }),
      'PROJECT_PUNCH_ITEM_SUBCONTRACT_NOT_FOUND',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Bad task',
        taskId: randomUUID(),
      }),
      'PROJECT_PUNCH_ITEM_TASK_NOT_FOUND',
    );

    // Template project rejected cleanly with PROJECT_NOT_FOUND.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.create', {
        projectId: templateProject.id,
        title: 'Should not create on template',
      }),
      'PROJECT_NOT_FOUND',
    );

    // Viewer cannot create punch items.
    await expectErrorCode(
      exec(orgId, viewer.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Viewer blocked',
      }),
      'FORBIDDEN',
    );

    // Member creates a critical punch item linked to assignee, subcontract, and task.
    const criticalCreated = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Exposed live wiring in kitchen ceiling',
        description: 'Contact technician Minh Nguyen 0912345678 to re-terminate junction box.',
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
        projectId: project.id,
        code: 'PL-001',
        title: 'Duplicate code item',
      }),
      'PROJECT_PUNCH_ITEM_CODE_EXISTS',
    );

    // Create a minor punch item to test deletion & PDPL redaction later.
    const minorCreated = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Paint touch-up near stair railing for Minh Nguyen',
        location: 'Staircase B',
        severity: 'minor',
      }),
    );
    expect(minorCreated.item.code).toBe('PL-002');

    // Optimistic concurrency stale check on update.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.update', {
        projectId: project.id,
        punchItemId: criticalCreated.item.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        location: 'Floor 1 - Pantry',
      }),
      'PROJECT_PUNCH_ITEM_STALE',
    );

    const updatedCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.update', {
        projectId: project.id,
        punchItemId: criticalCreated.item.id,
        expectedUpdatedAt: criticalCreated.item.updatedAt,
        location: 'Floor 1 - Main Kitchen',
      }),
    );
    expect(updatedCrit.item.location).toBe('Floor 1 - Main Kitchen');

    // Member transitions open -> in_progress -> ready_for_verify.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
        status: 'verified',
      }),
      'PROJECT_PUNCH_ITEM_INVALID_TRANSITION',
    );
    const inProg = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
        status: 'in_progress',
      }),
    );
    expect(inProg.item.status).toBe('in_progress');

    const readyVerify = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
        status: 'ready_for_verify',
        resolutionNote: 'Junction box insulated and grounded.',
      }),
    );
    expect(readyVerify.item.status).toBe('ready_for_verify');

    // Member is DENIED verifying or waiving a punch item (manager/owner/admin only).
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
        status: 'verified',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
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
        projectId: project.id,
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
          projectId: project.id,
          punchItemId: updatedCrit.item.id,
          kind: 'before',
          storageKey: beforeStorageKey,
          caption: 'Before fix by Minh Nguyen',
          filename: 'wiring-before.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 42_000,
          sha256: 'a'.repeat(64),
        },
      ),
    );
    expect(beforePhoto.photo.kind).toBe('before');
    expect(beforePhoto.photo.storageKey).toBe(beforeStorageKey);

    const verifyPhotoId = randomUUID();
    const verifyStorageKey = `projects/${orgId}/${verifyPhotoId}`;
    await exec<ProjectPunchItemPhotoMutateResult>(
      orgId,
      owner.userId,
      'projects.punch_item.photo_attach',
      {
        photoId: verifyPhotoId,
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
        kind: 'verification',
        storageKey: verifyStorageKey,
        caption: 'Site engineer verification check',
        filename: 'wiring-verified.png',
        contentType: 'image/png',
        sizeBytes: 38_500,
      },
    );

    // Non-creator member cannot delete owner's verification photo.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.photo_delete', {
        projectId: project.id,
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
          projectId: project.id,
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

    // Detail query returns remaining photo + accurate photoCount.
    const detailRes = zProjectPunchItemDetail.parse(
      await query<ProjectPunchItemDetail>(orgId, viewer.userId, 'projects.punch_item.get', {
        projectId: project.id,
        punchItemId: updatedCrit.item.id,
      }),
    );
    expect(detailRes.item.photoCount).toBe(1);
    expect(detailRes.photos).toHaveLength(1);
    expect(detailRes.photos[0]!.id).toBe(verifyPhotoId);

    // List + summary queries with search filter.
    const listRes = zProjectPunchItemListResult.parse(
      await query<ProjectPunchItemListResult>(orgId, viewer.userId, 'projects.punch_item.list', {
        projectId: project.id,
        severity: 'critical',
        search: 'kitchen',
      }),
    );
    expect(listRes.items).toHaveLength(1);
    expect(listRes.items[0]!.id).toBe(updatedCrit.item.id);

    const summaryRes = zProjectPunchListSummaryResult.parse(
      await query<ProjectPunchListSummaryResult>(orgId, viewer.userId, 'projects.punch_item.summary', {
        projectId: project.id,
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
        projectId: project.id,
        title: 'Unauthorized Handover',
        handoverDate: '2026-12-25',
      }),
      'FORBIDDEN',
    );

    // Owner creates HO-001 (draft, portalVisible=false initially).
    const ho1 = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Phase 1 Structural & MEP Handover',
        handoverDate: '2026-12-25',
        scopeSummary: 'Completed all structural and electrical works for Floor 1.',
        clientName: 'Tran Van An',
        clientContact: '0909888777 - private-client@example.com',
        portalVisible: true,
      }),
    );
    expect(ho1.handover.handoverNumber).toBe('HO-001');
    expect(ho1.handover.status).toBe('draft');

    // Duplicate handover number rejected.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        handoverNumber: 'HO-001',
        title: 'Duplicate HO',
        handoverDate: '2026-12-26',
      }),
      'PROJECT_HANDOVER_NUMBER_EXISTS',
    );

    // Cannot sign directly from draft.
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.id,
        handoverId: ho1.handover.id,
        signedByClientName: 'Tran Van An',
      }),
      'PROJECT_HANDOVER_INVALID_TRANSITION',
    );

    // mark_ready BLOCKED while critical punch item PL-001 is still open (ready_for_verify).
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.id,
        handoverId: ho1.handover.id,
        acknowledgeOpenCritical: false,
      }),
      'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
    );

    // Explicit acknowledgement overrides open-critical block and records audit flag.
    const ho1Ready = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.id,
        handoverId: ho1.handover.id,
        acknowledgeOpenCritical: true,
      }),
    );
    expect(ho1Ready.handover.status).toBe('ready');
    expect(ho1Ready.handover.openCriticalAcknowledged).toBe(true);

    // Void HO-001 -> clears portalVisible to false; cannot edit or delete once voided.
    const ho1Voided = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.void', {
        projectId: project.id,
        handoverId: ho1.handover.id,
      }),
    );
    expect(ho1Voided.handover.status).toBe('voided');
    expect(ho1Voided.handover.portalVisible).toBe(false);
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.update', {
        projectId: project.id,
        handoverId: ho1.handover.id,
        title: 'Edit voided',
      }),
      'PROJECT_HANDOVER_LOCKED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.delete', {
        projectId: project.id,
        handoverId: ho1.handover.id,
      }),
      'PROJECT_HANDOVER_LOCKED',
    );

    // Now owner verifies critical punch item PL-001 -> locked against edits/deletes/photo attach!
    const verifiedCrit = zProjectPunchItemMutateResult.parse(
      await exec<ProjectPunchItemMutateResult>(orgId, owner.userId, 'projects.punch_item.transition', {
        projectId: project.id,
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
        projectId: project.id,
        punchItemId: verifiedCrit.item.id,
        title: 'Cannot edit verified',
      }),
      'PROJECT_PUNCH_ITEM_LOCKED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.delete', {
        projectId: project.id,
        punchItemId: verifiedCrit.item.id,
      }),
      'PROJECT_PUNCH_ITEM_LOCKED',
    );

    // Member cannot reopen verified item.
    await expectErrorCode(
      exec(orgId, member.userId, 'projects.punch_item.transition', {
        projectId: project.id,
        punchItemId: verifiedCrit.item.id,
        status: 'open',
      }),
      'FORBIDDEN',
    );

    // Owner creates HO-002 (portalVisible=true), marks ready without needing open-critical ack, and signs it.
    const ho2 = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Final Villa Handover Minh Nguyen',
        handoverDate: '2026-12-26',
        scopeSummary: 'All critical snags verified and closed.',
        clientName: 'Le Thi Bich',
        clientContact: 'secret-handover-phone-0988111222',
        portalVisible: true,
      }),
    );
    expect(ho2.handover.handoverNumber).toBe('HO-002');

    const ho2Ready = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
        projectId: project.id,
        handoverId: ho2.handover.id,
      }),
    );
    expect(ho2Ready.handover.status).toBe('ready');
    expect(ho2Ready.handover.openCriticalAcknowledged).toBe(false);

    const ho2Signed = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.sign', {
        projectId: project.id,
        handoverId: ho2.handover.id,
        signedByClientName: 'Le Thi Bich (Client Director)',
      }),
    );
    expect(ho2Signed.handover.status).toBe('signed');
    expect(ho2Signed.handover.signedByClientName).toBe('Le Thi Bich (Client Director)');
    expect(ho2Signed.handover.signedAt).not.toBeNull();

    // Signed handover is STRICTLY IMMUTABLE across update, void, delete, mark_ready, sign.
    for (const [cmd, payload] of [
      ['projects.handover.update', { projectId: project.id, handoverId: ho2.handover.id, title: 'Tamper' }],
      ['projects.handover.void', { projectId: project.id, handoverId: ho2.handover.id }],
      ['projects.handover.delete', { projectId: project.id, handoverId: ho2.handover.id }],
      ['projects.handover.mark_ready', { projectId: project.id, handoverId: ho2.handover.id }],
      [
        'projects.handover.sign',
        { projectId: project.id, handoverId: ho2.handover.id, signedByClientName: 'Other' },
      ],
    ] as const) {
      await expectErrorCode(exec(orgId, owner.userId, cmd, payload), 'PROJECT_HANDOVER_SIGNED_IMMUTABLE');
    }

    // Create a hidden ready handover (portalVisible=false) and a draft handover (portalVisible=true)
    // plus a disposable draft handover to verify draft delete.
    const ho3Hidden = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Internal Draft For Minh Nguyen',
        handoverDate: '2026-12-27',
        clientName: 'Minh Nguyen',
        clientContact: 'hidden-contact@example.com',
        portalVisible: false,
      }),
    );
    await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.mark_ready', {
      projectId: project.id,
      handoverId: ho3Hidden.handover.id,
    });

    const ho4Draft = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Draft Portal Handover Not Ready',
        handoverDate: '2026-12-28',
        portalVisible: true,
      }),
    );

    const ho5ToDelete = zProjectHandoverMutateResult.parse(
      await exec<ProjectHandoverMutateResult>(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Disposable Draft',
        handoverDate: '2026-12-29',
      }),
    );
    const ho5Deleted = zProjectHandoverDeleteResult.parse(
      await exec<ProjectHandoverDeleteResult>(orgId, owner.userId, 'projects.handover.delete', {
        projectId: project.id,
        handoverId: ho5ToDelete.handover.id,
      }),
    );
    expect(ho5Deleted.deleted).toBe(true);

    // Handover list & get queries.
    const hoList = zProjectHandoverListResult.parse(
      await query<ProjectHandoverListResult>(orgId, viewer.userId, 'projects.handover.list', {
        projectId: project.id,
      }),
    );
    expect(hoList.items.map((h) => h.handoverNumber)).toEqual(['HO-004', 'HO-003', 'HO-002', 'HO-001']);

    const hoDetail = zProjectHandoverDetail.parse(
      await query<ProjectHandoverDetail>(orgId, viewer.userId, 'projects.handover.get', {
        projectId: project.id,
        handoverId: ho2.handover.id,
      }),
    );
    expect(hoDetail.handover.status).toBe('signed');

    // Cross-org isolation: outsider cannot list/read/mutate orgId's punch items or handovers.
    await expectErrorCode(
      query(otherOrgId, outsider.userId, 'projects.punch_item.list', { projectId: project.id }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      query(otherOrgId, outsider.userId, 'projects.handover.get', {
        projectId: project.id,
        handoverId: ho2.handover.id,
      }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      exec(otherOrgId, outsider.userId, 'projects.handover.create', {
        projectId: project.id,
        title: 'Cross org inject',
        handoverDate: '2026-12-25',
      }),
      'PROJECT_NOT_FOUND',
    );
    expect(otherProject.id).not.toBe(project.id);

    // -----------------------------------------------------------------------
    // 4. Client Portal Read-Only Handover Visibility (portal_link_open_v2)
    // -----------------------------------------------------------------------
    const portalLink = await exec<ProjectPortalLinkCreateResult>(
      orgId,
      owner.userId,
      'projects.portal.link.create',
      {
        projectId: project.id,
        label: 'Client Handover Portal',
        expiryDays: 30,
      },
    );
    const rawToken = portalLink.path.split('#')[1]!;
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');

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
      expect(serialized).not.toContain('secret-handover-phone-0988111222');
      expect(serialized).not.toContain('hidden-contact@example.com');
      expect(serialized).not.toContain('clientContact');
      expect(serialized).not.toContain('signEnvelopeId');
      expect(serialized).not.toContain('Exposed live wiring');
      expect(serialized).not.toContain(verifyStorageKey);
    }

    // -----------------------------------------------------------------------
    // 5. PDPL Personal-Data Erasure (mutable rows redacted, signed untouched)
    // -----------------------------------------------------------------------
    await rt.execute(
      'kernel.personal_data.erase',
      { query: 'Minh Nguyen' },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const afterEraseMinor = await query<ProjectPunchItemDetail>(
      orgId,
      owner.userId,
      'projects.punch_item.get',
      { projectId: project.id, punchItemId: minorCreated.item.id },
    );
    expect(afterEraseMinor.item.title).not.toContain('Minh Nguyen');

    const afterEraseHiddenHo = await query<ProjectHandoverDetail>(
      orgId,
      owner.userId,
      'projects.handover.get',
      { projectId: project.id, handoverId: ho3Hidden.handover.id },
    );
    expect(afterEraseHiddenHo.handover.title).not.toContain('Minh Nguyen');
    expect(afterEraseHiddenHo.handover.clientName).not.toContain('Minh Nguyen');

    // Signed handover HO-002 stays strictly immutable even though its title contained "Minh Nguyen".
    const afterEraseSignedHo = await query<ProjectHandoverDetail>(
      orgId,
      owner.userId,
      'projects.handover.get',
      { projectId: project.id, handoverId: ho2.handover.id },
    );
    expect(afterEraseSignedHo.handover.title).toContain('Minh Nguyen');
    expect(afterEraseSignedHo.handover.status).toBe('signed');

    // Deleting a non-verified punch item succeeds and returns summary.
    const minorDeleted = zProjectPunchItemDeleteResult.parse(
      await exec<ProjectPunchItemDeleteResult>(orgId, owner.userId, 'projects.punch_item.delete', {
        projectId: project.id,
        punchItemId: minorCreated.item.id,
      }),
    );
    expect(minorDeleted.deleted).toBe(true);
    expect(minorDeleted.summary.total).toBe(1);

    // -----------------------------------------------------------------------
    // 6. Archived Project Guard
    // -----------------------------------------------------------------------
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: project.id });
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.punch_item.create', {
        projectId: project.id,
        title: 'Blocked on archived project',
      }),
      'PROJECT_ARCHIVED',
    );
    await expectErrorCode(
      exec(orgId, owner.userId, 'projects.handover.create', {
        projectId: project.id,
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
    const purgeResult = await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
        await c.query(`SELECT set_config('app.actor_type', 'system', true)`);
        const res = await c.query<{ outcome: string; counts: Record<string, number>; blob_keys: string[] }>(
          `SELECT outcome, counts, blob_keys FROM ludy_kernel.org_purge(0)`,
        );
        await c.query('COMMIT');
        return res.rows[0]!;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    expect(purgeResult.outcome).toBe('purged');
    expect(purgeResult.blob_keys).toContain(verifyStorageKey);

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
