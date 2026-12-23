// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37C Slice 1 (#11829): Comprehensive PG17 + HTTP Edge DB integration tests for:
//   1. Pre-Handover Snag/Punch List CRUD, status transitions, link_task, dispatch_work_order
//   2. Post-Handover Warranty & Retention Holdback CRUD, manager-only retention redaction,
//      Finance proposal retention release (kernel.proposal.request), mark_retention_status,
//      and preventive maintenance task spawner
//   3. Handover Pack integration: snapshot.snags counts, client-safe markdown, and
//      requireZeroCriticalSnags guard on publish_to_portal
//   4. Client Portal Warranty Card & Tainted Defect Intake HTTP Edge:
//      portal_link_open_v2 (strict zero retention/cost leakage, v1 parity),
//      POST /api/projects/portal/defect (x-portal-token, optional OTP, auto warranty SLA, 400 query token),
//      POST /api/projects/portal/defect/photo (4-MIME magic-byte allowlist, SVG/HTML rejection with zero
//      orphan blobs, 1-photo-per-defect cap)
//   5. Manager-only numeric Today alerts (retentionReleaseDueSoon, warrantyExpiringSoon, warrantyDefectSlaBreach)
//      with strict RBAC, private-project isolation, and zero PII.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  zProjectHandoverPackMutateResult,
  zProjectHandoverPackPublishToPortalResult,
  zProjectPortalDefectSubmitResult,
  zProjectSnagDeleteResult,
  zProjectSnagDispatchWorkOrderResult,
  zProjectSnagLinkTaskResult,
  zProjectSnagListResult,
  zProjectSnagMutateResult,
  zProjectWarrantyDeleteResult,
  zProjectWarrantyListResult,
  zProjectWarrantyMutateResult,
  zProjectWarrantyRequestRetentionReleaseResult,
  zProjectWarrantySpawnMaintenanceTaskResult,
  zProjectWarrantySummaryResult,
  type ProjectHandoverPackMutateResult,
  type ProjectHandoverPackPublishToPortalResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
  type ProjectSnagDeleteResult,
  type ProjectSnagDispatchWorkOrderResult,
  type ProjectSnagLinkTaskResult,
  type ProjectSnagListResult,
  type ProjectSnagMutateResult,
  type ProjectWarrantyDeleteResult,
  type ProjectWarrantyListResult,
  type ProjectWarrantyMutateResult,
  type ProjectWarrantyRequestRetentionReleaseResult,
  type ProjectWarrantySpawnMaintenanceTaskResult,
  type ProjectWarrantySummaryResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  contentGeneration,
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import {
  derivePortalSessionKey,
  mintPortalSessionCookie,
  portalView,
  portalViewLegacyV1,
} from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wave37c-s1-snags-warranty-0123456789';
const ISSUER = 'https://issuer.wave37c.test';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const enc = new TextEncoder();
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const PDF_BYTES = enc.encode('%PDF-1.4\n% Wave 37C defect report photo\n%%EOF\n');
const SVG_BYTES = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_BYTES = enc.encode('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>');

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

function isoDayOffset(days: number): string {
  const d = new Date(Date.now() + days * 86_400_000);
  const vn = new Date(d.getTime() + 7 * 3_600_000);
  return vn.toISOString().slice(0, 10);
}

suite('Wave 37C Slice 1 (#11829): Snag Lists, Warranties, Retention Holdback, Portal Defect Intake & Today Alerts', () => {
  const dbName = `ludy_w37c_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let sessionKey: Buffer;
  const store = new MemoryStore();

  type Person = { id: string; email: string };
  let owner: Person;
  let projOwner: Person;
  let member: Person;
  let viewer: Person;

  let orgId = '';
  let projectId = '';
  let privateProjectId = '';
  let clientPartyId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const exec = <T>(who: Person, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId, idempotencyKey: randomUUID() });

  const query = <T>(who: Person, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w37c-s1.test`;
    const id = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  async function inviteAndJoin(inviter: Person, who: Person, role: 'admin' | 'member' | 'viewer') {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: who.email, role },
      { actor: asMfa(inviter), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(who) },
    );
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();

    appPool = createPool({ connectionString: appUrl, max: 8 });
    db = createDb(appPool);

    const shipped = ['kernel', 'projects', 'finance'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...financeCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...financeQueries,
        ...projectsQueries,
      ],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
      TRUSTED_PROXY_HOPS: '1',
    });
    sessionKey = derivePortalSessionKey(undefined, config.AUTH_JWT_SECRET);
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
    });

    owner = await createPerson('owner');
    projOwner = await createPerson('proj-owner');
    member = await createPerson('member');
    viewer = await createPerson('viewer');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Noi that Minh An')).orgId;
    await inviteAndJoin(owner, projOwner, 'member');
    await inviteAndJoin(owner, member, 'member');
    await inviteAndJoin(owner, viewer, 'viewer');

    const party = await exec<{ partyId: string }>(owner, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty TNHH Khach Hang ABC',
      taxCode: '0319876543',
      address: '123 Le Loi, Quan 1, TP.HCM',
      email: 'khachhang@example.com',
    });
    clientPartyId = party.partyId;

    projectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Thi cong van phong Quan 1',
        visibility: 'org',
        ownerUserId: projOwner.id,
        clientPartyId,
        budgetAmount: '500000000',
        budgetCurrency: 'VND',
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>(owner, 'projects.project.create', {
        name: 'Du an rieng tu Noi bo',
        visibility: 'private',
        ownerUserId: owner.id,
      })
    ).projectId;
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('supports snag/punch list CRUD, transitions, link_task, and dispatch_work_order', async () => {
    const created1 = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.create', {
        projectId,
        title: 'Nứt nhẹ chân tường phòng họp A',
        description: 'Vết nứt dài 30cm cần xử lý bả matit và sơn lại',
        location: 'Tầng 3 - Phòng họp A',
        severity: 'critical',
        assigneeUserId: member.id,
      }),
    );
    expect(created1.snag.code).toBe('SNAG-001');
    expect(created1.snag.seqNo).toBe(1);
    expect(created1.snag.origin).toBe('internal');
    expect(created1.snag.tainted).toBe(false);
    expect(created1.snag.status).toBe('open');
    expect(created1.summary.openCritical).toBe(1);

    const created2 = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(projOwner, 'projects.snag.create', {
        projectId,
        title: 'Cửa kính lễ tân hơi cấn bản lề',
        severity: 'minor',
      }),
    );
    expect(created2.snag.code).toBe('SNAG-002');
    expect(created2.summary.total).toBe(2);

    // Update & transition snag 1: open -> in_progress -> fixed -> verified
    const updated = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.update', {
        projectId,
        snagId: created1.snag.id,
        coverageVerdict: 'covered',
        location: 'Tầng 3 - Phòng họp A (mặt đông)',
      }),
    );
    expect(updated.snag.coverageVerdict).toBe('covered');

    const inProg = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.transition', {
        projectId,
        snagId: created1.snag.id,
        status: 'in_progress',
      }),
    );
    expect(inProg.snag.status).toBe('in_progress');

    const fixed = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.transition', {
        projectId,
        snagId: created1.snag.id,
        status: 'fixed',
        resolutionNote: 'Đã bả lại và sơn phủ 2 lớp',
      }),
    );
    expect(fixed.snag.status).toBe('fixed');
    expect(fixed.snag.fixedAt).not.toBeNull();

    // Non-manager cannot verify, downgrade, mark wont_fix, or delete even their own critical snag
    await expectErrorCode(
      exec(member, 'projects.snag.transition', {
        projectId,
        snagId: created1.snag.id,
        status: 'verified',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.snag.transition', {
        projectId,
        snagId: created1.snag.id,
        status: 'wont_fix',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.snag.update', {
        projectId,
        snagId: created1.snag.id,
        severity: 'minor',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.snag.delete', {
        projectId,
        snagId: created1.snag.id,
      }),
      'FORBIDDEN',
    );

    const verified = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(projOwner, 'projects.snag.transition', {
        projectId,
        snagId: created1.snag.id,
        status: 'verified',
        resolutionNote: 'Đã nghiệm thu thực tế đạt yêu cầu',
      }),
    );
    expect(verified.snag.status).toBe('verified');
    expect(verified.snag.verifiedBy).toBe(projOwner.id);
    expect(verified.snag.verifiedAt).not.toBeNull();
    expect(verified.summary.openCritical).toBe(0);

    // Link task (auto-creates a project task)
    const linked = zProjectSnagLinkTaskResult.parse(
      await exec<ProjectSnagLinkTaskResult>(member, 'projects.snag.link_task', {
        projectId,
        snagId: created2.snag.id,
      }),
    );
    expect(linked.createdTask).toBe(true);
    expect(linked.snag.linkedTaskId).toBe(linked.taskId);

    // Repeated auto-create link_task is rejected with 409 instead of creating an orphaned duplicate task
    await expectErrorCode(
      exec(member, 'projects.snag.link_task', {
        projectId,
        snagId: created2.snag.id,
      }),
      'PROJECT_SNAG_TASK_ALREADY_LINKED',
    );

    // Dispatch subcontractor work order (manager only)
    await expectErrorCode(
      exec(member, 'projects.snag.dispatch_work_order', {
        projectId,
        snagId: created2.snag.id,
        vendorName: 'Đội thi công nhôm kính Hùng Phát',
        agreedAmount: '1500000',
      }),
      'FORBIDDEN',
    );

    const dispatched = zProjectSnagDispatchWorkOrderResult.parse(
      await exec<ProjectSnagDispatchWorkOrderResult>(projOwner, 'projects.snag.dispatch_work_order', {
        projectId,
        snagId: created2.snag.id,
        vendorName: 'Đội thi công nhôm kính Hùng Phát',
        vendorKind: 'company',
        agreedAmount: '1500000.1250',
        vatRate: 'KCT',
      }),
    );
    expect(dispatched.workOrderId).toBeTruthy();
    expect(dispatched.snag.linkedWorkOrderId).toBe(dispatched.workOrderId);
    const woRow = await admin((c) =>
      c.query<{ agreed_amount: string }>(
        `SELECT agreed_amount::text AS agreed_amount FROM ludy_projects.project_work_order WHERE org_id = $1 AND id = $2`,
        [orgId, dispatched.workOrderId],
      ),
    );
    expect(woRow.rows[0]?.agreed_amount).toBe('1500000.1250');

    // Duplicate work order dispatch refused
    await expectErrorCode(
      exec(projOwner, 'projects.snag.dispatch_work_order', {
        projectId,
        snagId: created2.snag.id,
        vendorName: 'Đội khác',
        agreedAmount: '500000',
      }),
      'PROJECT_SNAG_WORK_ORDER_ALREADY_LINKED',
    );

    // List & get & delete
    const listed = zProjectSnagListResult.parse(
      await query<ProjectSnagListResult>(member, 'projects.snag.list', { projectId }),
    );
    expect(listed.items.length).toBe(2);

    const fetched = zProjectSnagMutateResult.parse(
      await query<ProjectSnagMutateResult>(viewer, 'projects.snag.get', {
        projectId,
        snagId: created1.snag.id,
      }),
    );
    expect(fetched.snag.code).toBe('SNAG-001');

    // Only manager can delete snag
    await expectErrorCode(
      exec(member, 'projects.snag.delete', { projectId, snagId: created2.snag.id }),
      'FORBIDDEN',
    );
    const deleted = zProjectSnagDeleteResult.parse(
      await exec<ProjectSnagDeleteResult>(projOwner, 'projects.snag.delete', {
        projectId,
        snagId: created2.snag.id,
      }),
    );
    expect(deleted.deleted).toBe(true);
    expect(deleted.summary.total).toBe(1);
  });

  it('supports warranty CRUD, manager-only retention redaction, Finance retention release proposal, status transitions, and maintenance spawner', async () => {
    const startOn = isoDayOffset(-10);
    const endOn = isoDayOffset(20); // within 30 days -> triggers warrantyExpiringSoon!
    const retentionDueOn = isoDayOffset(7); // within 14 days -> triggers retentionReleaseDueSoon!
    const maintDueOn = isoDayOffset(5);

    // Member cannot create warranty
    await expectErrorCode(
      exec(member, 'projects.warranty.create', {
        projectId,
        title: 'Bảo hành trái phép',
        warrantyStartOn: startOn,
        warrantyEndOn: endOn,
      }),
      'FORBIDDEN',
    );

    const created = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(projOwner, 'projects.warranty.create', {
        projectId,
        title: 'Bảo hành hoàn thiện nội thất 12 tháng',
        scopeMd: 'Bảo hành toàn bộ hệ thống gỗ, sơn tường và chiếu sáng',
        warrantyStartOn: startOn,
        warrantyEndOn: endOn,
        slaResponseHours: 24,
        slaResolutionHours: 72,
        retentionAmount: '25000000',
        retentionCurrency: 'VND',
        retentionReleaseDueOn: retentionDueOn,
        maintenanceCadence: 'quarterly',
        maintenanceNextDueOn: maintDueOn,
        note: 'Giữ lại 5% tổng giá trị hợp đồng',
      }),
    );
    expect(created.warranty.code).toBe('WAR-001');
    expect(created.warranty.retentionAmount).toBe('25000000.0000');
    expect(created.warranty.retentionStatus).toBe('held');
    expect(created.warranty.retentionCurrency).toBe('VND');

    // Non-managing member & viewer see warranty scope/dates but retention fields are strictly redacted to null
    for (const nonManager of [member, viewer]) {
      const listView = zProjectWarrantyListResult.parse(
        await query<ProjectWarrantyListResult>(nonManager, 'projects.warranty.list', { projectId }),
      );
      expect(listView.canManage).toBe(false);
      expect(listView.items[0]!.title).toBe('Bảo hành hoàn thiện nội thất 12 tháng');
      expect(listView.items[0]!.retentionAmount).toBeNull();
      expect(listView.items[0]!.retentionCurrency).toBeNull();
      expect(listView.items[0]!.retentionStatus).toBeNull();
      expect(listView.items[0]!.retentionReleaseDueOn).toBeNull();
      expect(listView.items[0]!.retentionFinanceProposalId).toBeNull();
      expect(listView.items[0]!.note).toBeNull();

      const summaryView = zProjectWarrantySummaryResult.parse(
        await query<ProjectWarrantySummaryResult>(nonManager, 'projects.warranty.summary', { projectId }),
      );
      expect(summaryView.canManage).toBe(false);
      expect(summaryView.retentionHeldByCurrency).toBeNull();
      expect(summaryView.nextRetentionDueOn).toBeNull();
    }

    // Manager sees full retention summary
    const mgrSummary = zProjectWarrantySummaryResult.parse(
      await query<ProjectWarrantySummaryResult>(projOwner, 'projects.warranty.summary', { projectId }),
    );
    expect(mgrSummary.canManage).toBe(true);
    expect(mgrSummary.activeCount).toBe(1);
    expect(mgrSummary.expiringSoonCount).toBe(1);
    expect(mgrSummary.retentionHeldByCurrency?.VND).toBe('25000000.0000');
    expect(mgrSummary.nextRetentionDueOn).toBe(retentionDueOn);

    // Plain project member can create AND update snags linked to a warranty without hitting owner-only warranty UPDATE RLS
    const memberWarrantySnag = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.create', {
        projectId,
        warrantyId: created.warranty.id,
        title: 'Bóng đèn hành lang tầng 2 chập chờn',
        severity: 'minor',
      }),
    );
    expect(memberWarrantySnag.snag.warrantyId).toBe(created.warranty.id);
    expect(memberWarrantySnag.snag.slaDueAt).not.toBeNull();

    // Manager can downgrade to wont_fix then member cannot upgrade to critical
    const mgrWontFix = await exec<ProjectSnagMutateResult>(projOwner, 'projects.snag.transition', {
      projectId,
      snagId: memberWarrantySnag.snag.id,
      status: 'wont_fix',
    });
    expect(mgrWontFix.snag.status).toBe('wont_fix');
    
    // Member cannot upgrade severity of an existing wont_fix to critical
    await expectErrorCode(
      exec(member, 'projects.snag.update', {
        projectId,
        snagId: memberWarrantySnag.snag.id,
        severity: 'critical',
      }),
      'FORBIDDEN',
    );

    // Non-manager cannot clear an existing warranty link / SLA deadline, while manager can unlink and member can attach to an unlinked internal snag
    await expectErrorCode(
      exec(member, 'projects.snag.update', {
        projectId,
        snagId: memberWarrantySnag.snag.id,
        warrantyId: null,
      }),
      'FORBIDDEN',
    );

    const unlinkedByManager = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(projOwner, 'projects.snag.update', {
        projectId,
        snagId: memberWarrantySnag.snag.id,
        warrantyId: null,
      }),
    );
    expect(unlinkedByManager.snag.warrantyId).toBeNull();
    expect(unlinkedByManager.snag.slaDueAt).toBeNull();

    const relinkedByMember = zProjectSnagMutateResult.parse(
      await exec<ProjectSnagMutateResult>(member, 'projects.snag.update', {
        projectId,
        snagId: memberWarrantySnag.snag.id,
        warrantyId: created.warranty.id,
      }),
    );
    expect(relinkedByMember.snag.warrantyId).toBe(created.warranty.id);
    expect(relinkedByMember.snag.slaDueAt).not.toBeNull();

    // Spawn preventive maintenance task -> creates task and advances maintenanceNextDueOn by 3 months
    const spawned = zProjectWarrantySpawnMaintenanceTaskResult.parse(
      await exec<ProjectWarrantySpawnMaintenanceTaskResult>(projOwner, 'projects.warranty.spawn_maintenance_task', {
        projectId,
        warrantyId: created.warranty.id,
        runPlaybook: false,
      }),
    );
    expect(spawned.spawnedMode).toBe('task');
    expect(spawned.taskId).toBeTruthy();
    expect(spawned.nextMaintenanceDueOn).not.toBe(maintDueOn);

    // Explicit older dueOn spawns the ad-hoc task without moving maintenanceNextDueOn backwards
    const olderSpawn = zProjectWarrantySpawnMaintenanceTaskResult.parse(
      await exec<ProjectWarrantySpawnMaintenanceTaskResult>(projOwner, 'projects.warranty.spawn_maintenance_task', {
        projectId,
        warrantyId: created.warranty.id,
        dueOn: startOn,
        runPlaybook: false,
      }),
    );
    expect(olderSpawn.nextMaintenanceDueOn).toBe(spawned.nextMaintenanceDueOn);

    // Create a second warranty to test Finance retention release proposal + mark_retention_status
    const war2 = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(owner, 'projects.warranty.create', {
        projectId,
        title: 'Bảo hành hệ thống M&E',
        warrantyStartOn: startOn,
        warrantyEndOn: isoDayOffset(90),
        retentionAmount: '10000000',
        retentionCurrency: 'VND',
        retentionReleaseDueOn: isoDayOffset(60),
      }),
    );
    expect(war2.warranty.code).toBe('WAR-002');

    // Marking released directly without a Finance proposal is refused while Finance is active
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'released',
      }),
      'PROJECT_WARRANTY_RETENTION_PROPOSAL_REQUIRED',
    );

    // Request Finance retention release proposal (human approval gate; never auto-posts)
    const releaseProp = zProjectWarrantyRequestRetentionReleaseResult.parse(
      await exec<ProjectWarrantyRequestRetentionReleaseResult>(projOwner, 'projects.warranty.request_retention_release', {
        projectId,
        warrantyId: war2.warranty.id,
        voucherDate: isoDayOffset(0),
      }),
    );
    expect(releaseProp.proposalId).toBeTruthy();
    expect(releaseProp.voucherCommand).toBe('finance.journal_voucher.record');
    expect(releaseProp.vndAmount).toBe('10000000');
    expect(releaseProp.warranty.retentionStatus).toBe('release_proposed');
    expect(releaseProp.warranty.retentionFinanceProposalId).toBe(releaseProp.proposalId);

    // Duplicate retention release proposal refused AND marking back to 'held' while proposal is pending is refused
    await expectErrorCode(
      exec(owner, 'projects.warranty.request_retention_release', {
        projectId,
        warrantyId: war2.warranty.id,
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'held',
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );

    // An expired proposal is still resubmittable via kernel.proposal.resubmit, so it MUST keep blocking
    // duplicate requests, held/forfeited resets, voiding, and deletion.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'expired' WHERE org_id = $1 AND id = $2`, [
        orgId,
        releaseProp.proposalId,
      ]),
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.request_retention_release', {
        projectId,
        warrantyId: war2.warranty.id,
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'held',
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'forfeited',
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.update', {
        projectId,
        warrantyId: war2.warranty.id,
        status: 'voided',
      }),
      'PROJECT_WARRANTY_RETENTION_LOCKED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.delete', {
        projectId,
        warrantyId: war2.warranty.id,
      }),
      'PROJECT_WARRANTY_RETENTION_LOCKED',
    );
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'released',
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );

    // Restore proposal to pending, approve & execute it in Finance, then reverse the posted journal entry:
    // verify released is refused after reversal, while held reset & re-proposal both succeed.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'pending' WHERE org_id = $1 AND id = $2`, [
        orgId,
        releaseProp.proposalId,
      ]),
    );
    const approvedRelease = await rt.execute<{ voucherId: string; journalEntryId: string; code: string }>(
      'kernel.proposal.approve',
      { id: releaseProp.proposalId, revision: 1 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(approvedRelease.journalEntryId).toBeTruthy();

    // Reverse the posted journal entry via Finance approval flow
    const revProp = await exec<{ proposalId: string }>(projOwner, 'kernel.proposal.request', {
      command: 'finance.journal.reverse',
      input: {
        entryId: approvedRelease.journalEntryId,
        entryDate: isoDayOffset(0),
        reason: 'Đảo bút toán giải tỏa tiền giữ lại bảo hành để hạch toán lại',
      },
    });
    await rt.execute(
      'kernel.proposal.approve',
      { id: revProp.proposalId, revision: 1 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    // After reversal, marking released is refused, while resetting to held succeeds and unlocks re-proposal
    await expectErrorCode(
      exec(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'released',
      }),
      'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
    );
    const reopenedHeld = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'held',
      }),
    );
    expect(reopenedHeld.warranty.retentionStatus).toBe('held');
    expect(reopenedHeld.warranty.retentionFinanceProposalId).toBeNull();

    // Re-propose, approve/execute, and mark released -> locks retention amount edits
    const releaseProp2 = zProjectWarrantyRequestRetentionReleaseResult.parse(
      await exec<ProjectWarrantyRequestRetentionReleaseResult>(projOwner, 'projects.warranty.request_retention_release', {
        projectId,
        warrantyId: war2.warranty.id,
        voucherDate: isoDayOffset(0),
      }),
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: releaseProp2.proposalId, revision: 1 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const released = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(owner, 'projects.warranty.mark_retention_status', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionStatus: 'released',
      }),
    );
    expect(released.warranty.retentionStatus).toBe('released');
    expect(released.warranty.retentionReleasedAt).not.toBeNull();

    await expectErrorCode(
      exec(owner, 'projects.warranty.update', {
        projectId,
        warrantyId: war2.warranty.id,
        retentionAmount: '5000000',
      }),
      'PROJECT_WARRANTY_RETENTION_LOCKED',
    );

    // Non-VND (USD) retention release preserves [FX amount x rate] suffix even with a long custom description
    const warUsd = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(owner, 'projects.warranty.create', {
        projectId,
        title: 'Bảo hành thiết bị nhập khẩu USD',
        warrantyStartOn: startOn,
        warrantyEndOn: isoDayOffset(150),
        retentionAmount: '1000',
        retentionCurrency: 'USD',
        retentionReleaseDueOn: isoDayOffset(90),
      }),
    );
    const usdRelease = zProjectWarrantyRequestRetentionReleaseResult.parse(
      await exec<ProjectWarrantyRequestRetentionReleaseResult>(owner, 'projects.warranty.request_retention_release', {
        projectId,
        warrantyId: warUsd.warranty.id,
        exchangeRate: '25000',
        voucherDate: isoDayOffset(0),
        description: `Giải tỏa tiền giữ lại bảo hành thiết bị nhập khẩu ${'X'.repeat(240)}`,
      }),
    );
    expect(usdRelease.vndAmount).toBe('25000000');
    expect(usdRelease.exchangeRate).toBe('25000');
    const usdPropRow = await admin((c) =>
      c.query<{ description: string }>(
        `SELECT payload->>'description' AS description FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgId, usdRelease.proposalId],
      ),
    );
    expect(usdPropRow.rows[0]?.description.length).toBeLessThanOrEqual(300);
    expect(usdPropRow.rows[0]?.description).toContain('[FX 1000.0000 USD x 25000]');

    // Create & delete a 4th warranty
    const war3 = zProjectWarrantyMutateResult.parse(
      await exec<ProjectWarrantyMutateResult>(owner, 'projects.warranty.create', {
        projectId,
        title: 'Thẻ bảo hành nháp cần xóa',
        warrantyStartOn: startOn,
        warrantyEndOn: isoDayOffset(120),
      }),
    );
    const delWar3 = zProjectWarrantyDeleteResult.parse(
      await exec<ProjectWarrantyDeleteResult>(owner, 'projects.warranty.delete', {
        projectId,
        warrantyId: war3.warranty.id,
      }),
    );
    expect(delWar3.deleted).toBe(true);
  });

  it('integrates snags into handover pack snapshot and enforces requireZeroCriticalSnags guard on publish_to_portal', async () => {
    const critSnag = await exec<ProjectSnagMutateResult>(projOwner, 'projects.snag.create', {
      projectId,
      title: 'Rò rỉ nước điều hòa khu pantry',
      severity: 'critical',
    });

    const draft = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(projOwner, 'projects.handover_pack.generate_draft', {
        projectId,
        kind: 'completion',
      }),
    );
    expect(draft.openCriticalSnagCount).toBe(1);
    expect(draft.pack.snapshot.snags?.openCriticalSnagCount).toBe(1);
    expect(draft.pack.snapshot.snags?.activeWarrantyCount).toBeGreaterThanOrEqual(1);
    // Client summary markdown includes snag/warranty summary and strictly omits retention amounts
    expect(draft.pack.clientSummaryMd).toContain('Danh mục tồn đọng');
    expect(draft.pack.clientSummaryMd).not.toContain('25000000');
    expect(draft.pack.clientSummaryMd).not.toContain('25,000,000');

    await exec(projOwner, 'projects.handover_pack.approve', {
      projectId,
      packId: draft.pack.id,
    });

    // Create an active portal link so publish_to_portal has a target
    const rawToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>(projOwner, 'projects.portal.link.create', {
      projectId,
      label: 'Cổng bàn giao khách hàng ABC',
      tokenHash: tokenSha256(rawToken),
      expiresInDays: 30,
      allowClientFeedback: true,
      showDueDate: true,
    });

    // Guard blocks publish when requireZeroCriticalSnags = true even after member marks snag 'fixed' without manager verification
    await exec(member, 'projects.snag.transition', {
      projectId,
      snagId: critSnag.snag.id,
      status: 'fixed',
      resolutionNote: 'Đề nghị kiểm tra lại ống thoát nước',
    });
    await expectErrorCode(
      exec(projOwner, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: draft.pack.id,
        requireZeroCriticalSnags: true,
      }),
      'HANDOVER_PACK_CRITICAL_SNAGS_OPEN',
    );

    // Verify the critical snag -> publish_to_portal succeeds with openCriticalSnagCount = 0
    await exec(projOwner, 'projects.snag.transition', {
      projectId,
      snagId: critSnag.snag.id,
      status: 'verified',
      resolutionNote: 'Đã thay ống thoát nước ngưng',
    });

    const published = zProjectHandoverPackPublishToPortalResult.parse(
      await exec<ProjectHandoverPackPublishToPortalResult>(projOwner, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: draft.pack.id,
        requireZeroCriticalSnags: true,
      }),
    );
    expect(published.openCriticalSnagCount).toBe(0);
    expect(published.portalUpdateId).toBeTruthy();
  });

  it('serves Client Portal warranty card (zero retention leakage), defect intake, photo upload with magic-byte enforcement, and Today alerts', async () => {
    // 1. Private project refuses enabling allowDefectIntake
    const privToken = randomBytes(32).toString('base64url');
    await expectErrorCode(
      exec(owner, 'projects.portal.link.create', {
        projectId: privateProjectId,
        label: 'Link rieng tu',
        tokenHash: tokenSha256(privToken),
        expiresInDays: 30,
        allowDefectIntake: true,
      }),
      'PORTAL_DEFECT_PRIVATE_PROJECT_FORBIDDEN',
    );

    // 2. Fail-closed link (showWarrantyCard = false, allowDefectIntake = false) hides warrantyCard and rejects defect submit
    const closedToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>(projOwner, 'projects.portal.link.create', {
      projectId,
      label: 'Link mặc định tắt bảo hành',
      tokenHash: tokenSha256(closedToken),
      expiresInDays: 30,
    });
    const closedView = (await portalView(rt, { token: closedToken })) as ProjectPortalPublicView;
    expect(closedView.requiresEmailOtp).toBe(false);
    if (!closedView.requiresEmailOtp) {
      expect(closedView.warrantyCard).toBeNull();
      expect(closedView.allowDefectIntake).toBe(false);
    }
    const disabledResp = await app.request('/api/projects/portal/defect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: closedToken,
      },
      body: JSON.stringify({
        title: 'Báo lỗi khi chưa bật',
        reporterName: 'Anh Nam',
      }),
    });
    expect(disabledResp.status).toBe(403);

    // 3. Opt-in OTP-gated link with showWarrantyCard = true & allowDefectIntake = true
    const clientEmail = 'khachhang@example.com';
    const openToken = randomBytes(32).toString('base64url');
    const createdLink = await exec<ProjectPortalLinkMutateResult>(projOwner, 'projects.portal.link.create', {
      projectId,
      label: 'Cổng bảo hành khách hàng ABC',
      tokenHash: tokenSha256(openToken),
      expiresInDays: 30,
      allowedEmails: [clientEmail],
      showWarrantyCard: true,
      allowDefectIntake: true,
    });
    expect(createdLink.link.showWarrantyCard).toBe(true);
    expect(createdLink.link.allowDefectIntake).toBe(true);

    // Query token strictly rejected with 400
    const queryTokenResp = await app.request(`/api/projects/portal/defect?token=${openToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: openToken },
      body: JSON.stringify({ title: 'Bad query', reporterName: 'Client' }),
    });
    expect(queryTokenResp.status).toBe(400);

    // Without OTP session -> 401 PORTAL_OTP_REQUIRED
    const unauthDefectResp = await app.request('/api/projects/portal/defect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PORTAL_TOKEN_HEADER]: openToken },
      body: JSON.stringify({ title: 'Cửa bị kẹt', reporterName: 'Chị Lan' }),
    });
    expect(unauthDefectResp.status).toBe(401);

    // Mint valid OTP session token
    const emailHash = sha256Hex(clientEmail);
    const cookie = mintPortalSessionCookie(sessionKey, {
      orgId,
      portalLinkId: createdLink.link.id,
      tokenHash: tokenSha256(openToken),
      emailHash,
      linkExpiresAt: createdLink.link.expiresAt,
    });

    // portal_link_open_v2 returns warrantyCard without any retention/internal fields; v1 remains valid
    const openView = (await portalView(rt, { token: openToken }, emailHash)) as ProjectPortalPublicView;
    expect(openView.requiresEmailOtp).toBe(false);
    if (!openView.requiresEmailOtp) {
      expect(openView.allowDefectIntake).toBe(true);
      expect(openView.warrantyCard).not.toBeNull();
      expect(openView.warrantyCard!.warranties.length).toBeGreaterThanOrEqual(1);
      const rawJson = JSON.stringify(openView.warrantyCard);
      expect(rawJson).not.toContain('retention');
      expect(rawJson).not.toContain('25000000');
      expect(rawJson).not.toContain('Giữ lại 5%');
    }
    const v1View = await portalViewLegacyV1(rt, { token: openToken }, emailHash);
    expect(v1View).not.toBeNull();

    // Submit tainted defect ticket via HTTP edge
    const submitResp = await app.request('/api/projects/portal/defect', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PORTAL_TOKEN_HEADER]: openToken,
        [PORTAL_SESSION_HEADER]: cookie.value,
      },
      body: JSON.stringify({
        title: 'Đèn hành lang nhấp nháy',
        description: 'Khu vực lối vào thang máy tầng 3',
        location: 'Hành lang tầng 3',
        severity: 'major',
        reporterName: 'Chị Lan (Khách hàng)',
        reporterContact: '0909123456',
      }),
    });
    expect(submitResp.status).toBe(201);
    const submitted = zProjectPortalDefectSubmitResult.parse(await submitResp.json());
    expect(submitted.defectTicket.tainted).toBe(true);
    expect(submitted.defectTicket.code).toMatch(/^SNAG-\d{3,}$/);
    expect(submitted.defectTicket.warrantyId).toBeTruthy();
    expect(submitted.defectTicket.slaDueAt).toBeTruthy();
    expect(submitted.defectTicket.hasPhoto).toBe(false);

    // Reject SVG and HTML uploads with 415 and leave zero orphan blobs
    const blobsBefore = store.blobs.size;
    for (const [badName, badBytes, badMime] of [
      ['xss.svg', SVG_BYTES, 'image/svg+xml'],
      ['evil.html', HTML_BYTES, 'text/html'],
    ] as const) {
      const form = new FormData();
      form.append('snagId', submitted.defectTicket.id);
      form.append('file', new Blob([new Uint8Array(badBytes)], { type: badMime }), badName);
      const resp = await app.request('/api/projects/portal/defect/photo', {
        method: 'POST',
        headers: {
          [PORTAL_TOKEN_HEADER]: openToken,
          [PORTAL_SESSION_HEADER]: cookie.value,
        },
        body: form,
      });
      expect(resp.status).toBe(415);
    }
    expect(store.blobs.size).toBe(blobsBefore);

    // Upload valid PNG photo (even with malicious filename extension -> normalized to .png)
    const goodForm = new FormData();
    goodForm.append('snagId', submitted.defectTicket.id);
    goodForm.append('file', new Blob([new Uint8Array(PNG_BYTES)], { type: 'image/png' }), 'anh-loi.html');
    const photoResp = await app.request('/api/projects/portal/defect/photo', {
      method: 'POST',
      headers: {
        [PORTAL_TOKEN_HEADER]: openToken,
        [PORTAL_SESSION_HEADER]: cookie.value,
      },
      body: goodForm,
    });
    expect(photoResp.status).toBe(201);
    const withPhoto = zProjectPortalDefectSubmitResult.parse(await photoResp.json());
    expect(withPhoto.defectTicket.hasPhoto).toBe(true);
    expect(withPhoto.defectTicket.photoContentType).toBe('image/png');
    expect(withPhoto.defectTicket.photoFilename).toMatch(/\.png$/);
    expect(store.blobs.size).toBe(blobsBefore + 1);

    // Second upload to same defect ticket rejected with 409 and leaves zero orphan blobs
    const dupForm = new FormData();
    dupForm.append('snagId', submitted.defectTicket.id);
    dupForm.append('file', new Blob([new Uint8Array(PDF_BYTES)], { type: 'application/pdf' }), 'second.pdf');
    const dupResp = await app.request('/api/projects/portal/defect/photo', {
      method: 'POST',
      headers: {
        [PORTAL_TOKEN_HEADER]: openToken,
        [PORTAL_SESSION_HEADER]: cookie.value,
      },
      body: dupForm,
    });
    expect(dupResp.status).toBe(409);
    expect(store.blobs.size).toBe(blobsBefore + 1);

    // Backdate defect SLA so warrantyDefectSlaBreach triggers in Today alerts
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_snag
            SET sla_due_at = now() - interval '4 hours'
          WHERE org_id = $1 AND id = $2`,
        [orgId, submitted.defectTicket.id],
      );
    });

    // Manager receives all 3 numeric Today alerts with zero PII
    const mgrToday = await query<TodayItem[]>(projOwner, 'projects.today', {});
    const mgrKeys = new Set(mgrToday.map((i) => i.title.key));
    expect(mgrKeys.has('projects.retentionReleaseDueSoon')).toBe(true);
    expect(mgrKeys.has('projects.warrantyExpiringSoon')).toBe(true);
    expect(mgrKeys.has('projects.warrantyDefectSlaBreach')).toBe(true);

    const retentionAlert = mgrToday.find((i) => i.title.key === 'projects.retentionReleaseDueSoon')!;
    expect(retentionAlert.count).toBe(1);
    expect(retentionAlert.amount).toBe('25000000.00');
    expect(retentionAlert.currency).toBe('VND');

    const slaAlert = mgrToday.find((i) => i.title.key === 'projects.warrantyDefectSlaBreach')!;
    expect(slaAlert.severity).toBe('block');
    expect(slaAlert.count).toBe(1);
    expect(JSON.stringify(mgrToday)).not.toContain('Đèn hành lang nhấp nháy');
    expect(JSON.stringify(mgrToday)).not.toContain('Chị Lan');
    expect(JSON.stringify(mgrToday)).not.toContain('Bảo hành hoàn thiện nội thất');

    // Non-managing member and viewer NEVER receive any of the 3 manager-only warranty/retention/SLA alerts
    for (const nonMgr of [member, viewer]) {
      const items = await query<TodayItem[]>(nonMgr, 'projects.today', {});
      const keys = new Set(items.map((i) => i.title.key));
      expect(keys.has('projects.retentionReleaseDueSoon')).toBe(false);
      expect(keys.has('projects.warrantyExpiringSoon')).toBe(false);
      expect(keys.has('projects.warrantyDefectSlaBreach')).toBe(false);
    }

    // 4. Creator who is a plain member cannot strip OTP, extend expiry, or rotate a link after a manager enables warranty flags
    const memberToken = randomBytes(32).toString('base64url');
    const memberCreatedLink = await exec<ProjectPortalLinkMutateResult>(member, 'projects.portal.link.create', {
      projectId,
      label: 'Liên kết do thành viên tạo',
      tokenHash: tokenSha256(memberToken),
      expiresInDays: 14,
      allowedEmails: [clientEmail],
    });
    await exec<ProjectPortalLinkMutateResult>(projOwner, 'projects.portal.link.update', {
      portalLinkId: memberCreatedLink.link.id,
      showWarrantyCard: true,
      allowDefectIntake: true,
    });
    await expectErrorCode(
      exec(member, 'projects.portal.link.update', {
        portalLinkId: memberCreatedLink.link.id,
        allowedEmails: null,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.portal.link.update', {
        portalLinkId: memberCreatedLink.link.id,
        expiresInDays: 90,
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.portal.link.rotate', {
        portalLinkId: memberCreatedLink.link.id,
        tokenHash: tokenSha256(randomBytes(32).toString('base64url')),
      }),
      'FORBIDDEN',
    );
    const mgrExtended = await exec<ProjectPortalLinkMutateResult>(projOwner, 'projects.portal.link.update', {
      portalLinkId: memberCreatedLink.link.id,
      expiresInDays: 45,
    });
    expect(mgrExtended.link.showWarrantyCard).toBe(true);
    expect(mgrExtended.link.allowDefectIntake).toBe(true);
  });
});
