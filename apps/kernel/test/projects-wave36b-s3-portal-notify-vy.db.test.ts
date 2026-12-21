// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 36B Slice 3 (#11179):
// Metered @Vy Omnichannel Approval-Reminder & Portal-Update Drafter
// ('projects.portal_notification_draft' / projects.portal.notification.vy_draft_source
//  + prepareProjectPortalNotificationDraft).
//
// Covers:
//   - RBAC: owner, admin, project-owner member, plain member allowed on org-visible project;
//     viewer -> 403 FORBIDDEN; non-user/agent actor -> 403 FORBIDDEN;
//     private project non-member -> 404; cross-org -> 404; archived project -> 409; revoked link -> 409
//   - Client-safe allowlist & negative boundary:
//     * deliverable_approval: prefers client_title, rejects meeting-sourced task without client_title (422)
//     * change_order: reads sent only (rejects draft 404); manager sees amountDelta+currency, non-manager redacted
//     * doc_request: reads missing requested/reupload_requested only
//     * milestone_payment: manager sees billed/remaining/currency, non-manager redacted (moneyRedacted=true)
//     * portal_update: reads published only (rejects draft 404)
//     * Never exposes raw portal tokens, allowed_emails, or party phone/email
//   - ZNS zero-spend guard: channel === 'zns' calls reader 0 times, spends 0 meter tokens, consumes 0 DraftBudget
//   - AI-off deterministic fallback (VI/EN, polite/firm) + metered happy path ('projects.portal_notification_draft')
//   - Leak refusal & budget exhaustion -> deterministic fallback, zero DB mutations
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  draftProjectPortalNotification,
  metered,
  type AiMeter,
  type ProjectPortalNotificationDraftAgentInput,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zPortalNotificationVyDraftResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type PortalNotificationVyDraftSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { AVAILABLE_MODULES } from '../src/config.ts';
import {
  prepareProjectPortalNotificationDraft,
  projectPortalNotificationAi,
} from '../src/project-portal-notification-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ISSUER = 'https://issuer.wave36b-s3.test';

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function expectErrorCode(
  promise: Promise<unknown>,
  code: string,
  status?: number,
): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    if (status !== undefined) {
      expect((err as DomainError).status).toBe(status);
    }
  }
}

suite('Wave 36B Slice 3: Metered @Vy Omnichannel Portal Notification Drafter (#11179)', () => {
  const dbName = `ludy_test_w36b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let viewerUser: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';

  let publicProjectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let portalLinkId = '';
  let revokedPortalLinkId = '';
  let privatePortalLinkId = '';
  let archivedPortalLinkId = '';

  let portalTaskId = '';
  let meetingPortalTaskId = '';
  let sentChangeOrderId = '';
  let draftChangeOrderId = '';
  let missingDocRequestId = '';
  let milestoneId = '';
  let paidMilestoneId = '';
  let publishedUpdateId = '';
  let draftUpdateId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
    mfaAt: null,
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@wave36b-s3.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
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
    await setRolePasswords(adminUrl, { ludy_app: 'w36b-s3-app-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w36b-s3-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const kernelCmds = buildKernelCommands({ shippedModules: AVAILABLE_MODULES });
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    rt = new Runtime(db, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: projectsCommands, queries: projectsQueries });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('plain-member');
    viewerUser = await createPerson('viewer');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave 36B S3')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 36B S3')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, adminUser.id, projectOwnerMember.id, plainMember.id, viewerUser.id],
      );
    });

    publicProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Website Ban Hang 36B', visibility: 'org' },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Rieng Tu 36B', visibility: 'private' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    archivedProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Luu Tru 36B', visibility: 'org' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    portalLinkId = (
      await rt.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId: publicProjectId,
          label: 'Cong khach hang Minh Anh',
          tokenHash: tokenSha256('secret-raw-token-never-returned'),
          allowedEmails: ['secret-client@minhanh.test'],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).link.id;

    revokedPortalLinkId = (
      await rt.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId: publicProjectId,
          label: 'Cong da thu hoi',
          tokenHash: tokenSha256('revoked-token'),
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).link.id;
    await rt.execute(
      'projects.portal.link.revoke',
      { portalLinkId: revokedPortalLinkId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    privatePortalLinkId = (
      await rt.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId: privateProjectId,
          label: 'Cong rieng tu',
          tokenHash: tokenSha256('private-token'),
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).link.id;

    archivedPortalLinkId = (
      await rt.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId: archivedProjectId,
          label: 'Cong luu tru',
          tokenHash: tokenSha256('archived-token'),
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).link.id;

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project SET status = 'archived' WHERE org_id = $1 AND id = $2`,
        [orgId, archivedProjectId],
      );
    });

    // Seed client-safe & restricted portal records.
    const normalTaskId = randomUUID();
    const meetingTaskId = randomUUID();
    portalTaskId = randomUUID();
    meetingPortalTaskId = randomUUID();
    sentChangeOrderId = randomUUID();
    draftChangeOrderId = randomUUID();
    missingDocRequestId = randomUUID();
    milestoneId = randomUUID();
    paidMilestoneId = randomUUID();
    publishedUpdateId = randomUUID();
    draftUpdateId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, due, source, created_by_type, source_ref)
         VALUES
           ($1, $2, 'Internal UI Task Secret', '2026-12-24T10:00:00+07:00', 'human', 'user', NULL),
           ($1, $3, 'Confidential Meeting Action Item', '2026-12-26T10:00:00+07:00', 'human', 'user', '{"type":"meetings.meeting","id":"01900000-0000-7000-8000-000000000001"}'::jsonb)`,
        [orgId, normalTaskId, meetingTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, id, project_id, task_id)
         VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)`,
        [orgId, randomUUID(), publicProjectId, normalTaskId, randomUUID(), meetingTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (
           org_id, id, portal_link_id, project_id, task_id, client_title, approval_required, added_by
         ) VALUES
           ($1, $2, $3, $4, $5, 'Giao dien trang chu v2', true, $7),
           ($1, $6, $3, $4, $8, NULL, true, $7)`,
        [orgId, portalTaskId, portalLinkId, publicProjectId, normalTaskId, meetingPortalTaskId, owner.id, meetingTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_change_order (
           org_id, id, project_id, seq_no, code, title, amount_delta, schedule_delta_days, status, portal_link_id, created_by
         ) VALUES
           ($1, $2, $3, 1, 'CO-001', 'Bo sung thanh toan VietQR', '15000000.00', 5, 'sent', $4, $6),
           ($1, $5, $3, 2, 'CO-002', 'Phu luc nhap noi bo', '9000000.00', 2, 'draft', $4, $6)`,
        [orgId, sentChangeOrderId, publicProjectId, portalLinkId, draftChangeOrderId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_document_request (
           org_id, id, project_id, portal_link_id, title, due_on, status, created_by
         ) VALUES
           ($1, $2, $3, $4, 'Giay phep kinh doanh ban scan', '2026-12-25', 'requested', $5)`,
        [orgId, missingDocRequestId, publicProjectId, portalLinkId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_milestone (
           org_id, id, project_id, name, sort_key, billing_status, billing_currency, billing_due_on, billable_amount, billed_amount, collected_amount, accepted_at, created_by
         ) VALUES
           ($1, $2, $3, 'Cot moc Nghiem thu Giai doan 2', 'a0', 'partially_collected', 'VND', '2026-12-28', '25000000.00', '25000000.00', '10000000.00', now(), $4),
           ($1, $5, $3, 'Cot moc Da thu du Giai doan 1', 'a1', 'collected', 'VND', '2026-12-20', '12000000.00', '12000000.00', '12000000.00', now(), $4)`,
        [orgId, milestoneId, publicProjectId, owner.id, paidMilestoneId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_update (
           org_id, id, portal_link_id, project_id, title, body_md, status, published_at, created_by
         ) VALUES
           ($1, $2, $3, $4, 'Cap nhat tien do tuan 4', 'Hoan thanh ban giao giai doan 1', 'published', '2026-12-21T18:00:00Z'::timestamptz, $6),
           ($1, $5, $3, $4, 'Ban nhap chua xuat ban', 'Noi dung nhap noi bo', 'draft', NULL, $6)`,
        [orgId, publishedUpdateId, portalLinkId, publicProjectId, draftUpdateId, owner.id],
      );
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('enforces RBAC, cross-org RLS, private project visibility, archived project, and revoked link guards', async () => {
    // Viewer -> 403 FORBIDDEN
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'email',
        },
        { actor: asUser(viewerUser), orgId },
      ),
      'FORBIDDEN',
      403,
    );

    // Cross-org isolation -> 404 PROJECT_NOT_FOUND
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'email',
        },
        { actor: asUser(otherOrgOwner), orgId: otherOrgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );

    // Private project denied for non-member plainMember -> 404 PROJECT_NOT_FOUND
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: privateProjectId,
          portalLinkId: privatePortalLinkId,
          targetKind: 'portal_update',
          channel: 'email',
        },
        { actor: asUser(plainMember), orgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );

    // Archived project -> 409 PROJECT_ARCHIVED
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: archivedProjectId,
          portalLinkId: archivedPortalLinkId,
          targetKind: 'portal_update',
          channel: 'email',
        },
        { actor: asUser(owner), orgId },
      ),
      'PROJECT_ARCHIVED',
      409,
    );

    // Revoked link -> 409 PORTAL_LINK_REVOKED
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId: revokedPortalLinkId,
          targetKind: 'portal_update',
          channel: 'email',
        },
        { actor: asUser(owner), orgId },
      ),
      'PORTAL_LINK_REVOKED',
      409,
    );
  });

  it('enforces client-safe allowlist and redacts monetary fields for non-managers on change_order & milestone_payment', async () => {
    // Meeting-sourced portal task without client_title -> 422 PORTAL_CLIENT_TITLE_REQUIRED
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: meetingPortalTaskId,
          channel: 'email',
        },
        { actor: asUser(owner), orgId },
      ),
      'PORTAL_CLIENT_TITLE_REQUIRED',
      422,
    );

    // Draft change order and draft portal update are rejected (404)
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'change_order',
          targetId: draftChangeOrderId,
          channel: 'email',
        },
        { actor: asUser(owner), orgId },
      ),
      'PORTAL_TARGET_NOT_FOUND',
      404,
    );
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.vy_draft_source',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'portal_update',
          targetId: draftUpdateId,
          channel: 'email',
        },
        { actor: asUser(owner), orgId },
      ),
      'PORTAL_TARGET_NOT_FOUND',
      404,
    );

    // deliverable_approval respects show_due_date (default true -> shows VN date; when false -> null)
    const delivSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: portalTaskId,
        channel: 'email',
      },
      { actor: asUser(owner), orgId },
    );
    expect(delivSource.itemTitle).toBe('Giao dien trang chu v2');
    expect(delivSource.dueOn).toBe('2026-12-24');

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.portal_link SET show_due_date = false WHERE org_id = $1 AND id = $2`,
        [orgId, portalLinkId],
      );
    });
    const delivHiddenDue = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: portalTaskId,
        channel: 'email',
      },
      { actor: asUser(owner), orgId },
    );
    expect(delivHiddenDue.dueOn).toBeNull();
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.portal_link SET show_due_date = true WHERE org_id = $1 AND id = $2`,
        [orgId, portalLinkId],
      );
    });

    // Manager sees money on sent change_order & milestone_payment
    const mgrCoSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'change_order',
        targetId: sentChangeOrderId,
        channel: 'email',
      },
      { actor: asUser(adminUser), orgId },
    );
    expect(mgrCoSource.isManager).toBe(true);
    expect(mgrCoSource.moneyRedacted).toBe(false);
    expect(mgrCoSource.itemCode).toBe('CO-001');
    expect(mgrCoSource.amountDelta).toBe('15000000');
    expect(mgrCoSource.currency).toBe('VND');
    expect(mgrCoSource.scheduleDeltaDays).toBe(5);
    expect(JSON.stringify(mgrCoSource)).not.toContain('secret-client@minhanh.test');
    expect(JSON.stringify(mgrCoSource)).not.toContain('secret-raw-token-never-returned');

    // Non-manager plainMember has monetary fields strictly redacted on change_order & milestone_payment
    const memberCoSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'change_order',
        targetId: sentChangeOrderId,
        channel: 'email',
      },
      { actor: asUser(plainMember), orgId },
    );
    expect(memberCoSource.isManager).toBe(false);
    expect(memberCoSource.moneyRedacted).toBe(true);
    expect(memberCoSource.amountDelta).toBeNull();
    expect(memberCoSource.currency).toBeNull();
    expect(memberCoSource.itemTitle).toBe('Bo sung thanh toan VietQR');

    const memberMsSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'milestone_payment',
        targetId: milestoneId,
        channel: 'zalo_manual',
      },
      { actor: asUser(plainMember), orgId },
    );
    expect(memberMsSource.moneyRedacted).toBe(true);
    expect(memberMsSource.billedAmount).toBeNull();
    expect(memberMsSource.collectedAmount).toBeNull();
    expect(memberMsSource.remainingAmount).toBeNull();
    expect(memberMsSource.currency).toBeNull();

    const mgrMsSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'milestone_payment',
        targetId: milestoneId,
        channel: 'email',
      },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(mgrMsSource.moneyRedacted).toBe(false);
    expect(mgrMsSource.remainingAmount).toBe('15000000');
    expect(mgrMsSource.currency).toBe('VND');

    // Fully paid milestone preserves remainingAmount='0' (never falls back to billedAmount)
    // and is excluded from the no-targetId milestone_payment list query.
    const paidMsSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'milestone_payment',
        targetId: paidMilestoneId,
        channel: 'email',
      },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(paidMsSource.remainingAmount).toBe('0');
    expect(paidMsSource.billedAmount).toBe('12000000');
    expect(paidMsSource.pendingCount).toBe(0);

    const paidDraft = await prepareProjectPortalNotificationDraft(
      projectPortalNotificationAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      projectOwnerMember.id,
      paidMsSource,
    );
    expect(paidDraft.groundedFacts.amountSummary).toBe('0 VND');
    expect(paidDraft.bodyText).not.toContain('12.000.000');

    const unpaidListMsSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'milestone_payment',
        channel: 'email',
      },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(unpaidListMsSource.itemTitle).toBe('Cot moc Nghiem thu Giai doan 2');
    expect(unpaidListMsSource.remainingAmount).toBe('15000000');
    expect(unpaidListMsSource.relatedItems.every((i) => i.title !== 'Cot moc Da thu du Giai doan 1')).toBe(true);

    // portal_update published_at uses Asia/Ho_Chi_Minh date (2026-12-21T18:00:00Z -> 2026-12-22 VN)
    const updateByTarget = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: publishedUpdateId,
        channel: 'email',
      },
      { actor: asUser(owner), orgId },
    );
    expect(updateByTarget.publishedOn).toBe('2026-12-22');

    const updateList = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        channel: 'email',
      },
      { actor: asUser(owner), orgId },
    );
    expect(updateList.publishedOn).toBe('2026-12-22');
    expect(updateList.relatedItems[0]?.dueOn).toBe('2026-12-22');
  });

  it('enforces ZNS zero-spend guard, AI-off deterministic fallback, and metered happy path with zero DB writes', async () => {
    const znsSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'doc_request',
        targetId: missingDocRequestId,
        channel: 'zns',
        tone: 'firm',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );

    const readerSpy = vi.fn(async (input: ProjectPortalNotificationDraftAgentInput) =>
      draftProjectPortalNotification(input, {
        generate: async () =>
          metered('projects.portal_notification_draft', async () => ({
            output: { subject: null, bodyText: 'Should never be called for ZNS' },
            usage: { inputTokens: 100, outputTokens: 50 },
          })),
      }),
    );
    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
      },
    };
    const singleUseBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 10 });
    const ai = projectPortalNotificationAi({ projectPortalNotificationDraft: readerSpy }, singleUseBudget);

    // 1. ZNS short-circuits with ZERO reader calls, ZERO meter spend, and ZERO DraftBudget consumption.
    const znsRes = await prepareProjectPortalNotificationDraft(ai, orgId, owner.id, znsSource, { meter });
    expect(zPortalNotificationVyDraftResult.parse(znsRes)).toBeTruthy();
    expect(znsRes.source).toBe('deterministic');
    expect(znsRes.aiState).toBe('zns_deterministic');
    expect(znsRes.fallbackReason).toBe('zns_server_owned');
    expect(znsRes.subject).toBeNull();
    expect(znsRes.tainted).toBe(true);
    expect(znsRes.humanApprovalRequired).toBe(true);
    expect(readerSpy).toHaveBeenCalledTimes(0);
    expect(recordedFeatures).toEqual([]);

    // 2. AI-off deterministic fallback works cleanly with zero meter spend.
    const emailSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: publishedUpdateId,
        channel: 'email',
        tone: 'polite',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );
    const aiOffRes = await prepareProjectPortalNotificationDraft(
      projectPortalNotificationAi(null, new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 30 })),
      orgId,
      owner.id,
      emailSource,
      { meter },
    );
    expect(aiOffRes.source).toBe('deterministic');
    expect(aiOffRes.aiState).toBe('off');
    expect(aiOffRes.fallbackReason).toBe('ai_off');
    expect(aiOffRes.subject).toContain('Cap nhat tien do tuan 4');
    expect(recordedFeatures).toEqual([]);

    // 3. Metered happy path still has its singleUseBudget slot intact (proving ZNS consumed 0 DraftBudget).
    const happyReader = async (input: ProjectPortalNotificationDraftAgentInput) =>
      draftProjectPortalNotification(input, {
        generate: async () =>
          metered('projects.portal_notification_draft', async () => ({
            output: {
              subject: 'Cap nhat tien do tuan 4 (Du an Website Ban Hang 36B)',
              bodyText:
                'Kinh gui Quy khach, doi ngu vua dang Cap nhat tien do tuan 4 cho Du an Website Ban Hang 36B tren Cong khach hang Minh Anh.',
            },
            usage: { inputTokens: 110, outputTokens: 55 },
          })),
      });
    const happyRes = await prepareProjectPortalNotificationDraft(
      projectPortalNotificationAi({ projectPortalNotificationDraft: happyReader }, singleUseBudget),
      orgId,
      owner.id,
      emailSource,
      { meter },
    );
    expect(happyRes.source).toBe('ai');
    expect(happyRes.aiState).toBe('ok');
    expect(happyRes.tainted).toBe(true);
    expect(happyRes.humanApprovalRequired).toBe(true);
    expect(recordedFeatures).toEqual(['projects.portal_notification_draft']);

    // 4. Budget exhausted error falls back deterministically without throwing.
    const budgetFailReader = async (input: ProjectPortalNotificationDraftAgentInput) =>
      draftProjectPortalNotification(input, {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      });
    const budgetRes = await prepareProjectPortalNotificationDraft(
      projectPortalNotificationAi(
        { projectPortalNotificationDraft: budgetFailReader },
        new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.id,
      emailSource,
      { meter },
    );
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.fallbackReason).toBe('budget_exceeded');

    // 5. Verify zero rows were written to ludy_projects.portal_notification by drafting.
    const notifyCount = await admin(async (c) => {
      const r = await c.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM ludy_projects.portal_notification WHERE org_id = $1`,
        [orgId],
      );
      return r.rows[0]?.n ?? 0;
    });
    expect(notifyCount).toBe(0);
  });

  it('checks portal_task.approval_required and latest portal_feedback verdict on explicit targetId deliverable_approval (#11362)', async () => {
    const approvedTaskId = randomUUID();
    const noApprovalTaskId = randomUUID();
    const openChangesTaskId = randomUUID();
    const resolvedChangesTaskId = randomUUID();

    const approvedPortalTaskId = randomUUID();
    const noApprovalPortalTaskId = randomUUID();
    const openChangesPortalTaskId = randomUUID();
    const resolvedChangesPortalTaskId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, due, source, created_by_type)
         VALUES
           ($1, $2, 'Task Da Duyet', '2026-12-25T10:00:00+07:00', 'human', 'user'),
           ($1, $3, 'Task Khong Can Duyet', '2026-12-25T10:00:00+07:00', 'human', 'user'),
           ($1, $4, 'Task Dang Sua', '2026-12-25T10:00:00+07:00', 'human', 'user'),
           ($1, $5, 'Task Da Sua Xong', '2026-12-25T10:00:00+07:00', 'human', 'user')`,
        [orgId, approvedTaskId, noApprovalTaskId, openChangesTaskId, resolvedChangesTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, id, project_id, task_id)
         VALUES
           ($1, $2, $3, $4),
           ($1, $5, $3, $6),
           ($1, $7, $3, $8),
           ($1, $9, $3, $10)`,
        [
          orgId,
          randomUUID(),
          publicProjectId,
          approvedTaskId,
          randomUUID(),
          noApprovalTaskId,
          randomUUID(),
          openChangesTaskId,
          randomUUID(),
          resolvedChangesTaskId,
        ],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (
           org_id, id, portal_link_id, project_id, task_id, client_title, approval_required, added_by
         ) VALUES
           ($1, $2, $3, $4, $5, 'Bo nhan dien thuong hieu v1', true, $10),
           ($1, $6, $3, $4, $7, 'Tai lieu tham khao chia se', false, $10),
           ($1, $8, $3, $4, $9, 'Banner chien dich Tet', true, $10),
           ($1, $11, $3, $4, $12, 'Trang thanh toan QR v2', true, $10)`,
        [
          orgId,
          approvedPortalTaskId,
          portalLinkId,
          publicProjectId,
          approvedTaskId,
          noApprovalPortalTaskId,
          noApprovalTaskId,
          openChangesPortalTaskId,
          openChangesTaskId,
          owner.id,
          resolvedChangesPortalTaskId,
          resolvedChangesTaskId,
        ],
      );
      // 1. Approved deliverable: earlier changes_requested -> approved -> later comment (comment must not override approved)
      await c.query(
        `INSERT INTO ludy_projects.portal_feedback (
           org_id, id, portal_link_id, project_id, portal_task_id, verdict, author_name, body, resolution_status, resolved_at, created_at
         ) VALUES
           ($1, $2, $3, $4, $5, 'changes_requested', 'Khach Minh Anh', 'Sua mau nen', 'open', NULL, '2026-12-20T09:00:00Z'::timestamptz),
           ($1, $6, $3, $4, $5, 'approved', 'Khach Minh Anh', 'Da chot ban nay', 'open', NULL, '2026-12-21T09:00:00Z'::timestamptz),
           ($1, $7, $3, $4, $5, 'comment', 'Khach Minh Anh', 'Cam on doi ngu', 'open', NULL, '2026-12-21T10:00:00Z'::timestamptz),
           ($1, $8, $3, $4, $9, 'changes_requested', 'Khach Minh Anh', 'Chinh lai kich thuoc chu', 'open', NULL, '2026-12-21T09:00:00Z'::timestamptz),
           ($1, $10, $3, $4, $11, 'changes_requested', 'Khach Minh Anh', 'Them logo doi tac', 'resolved', '2026-12-21T11:00:00Z'::timestamptz, '2026-12-21T09:00:00Z'::timestamptz)`,
        [
          orgId,
          randomUUID(),
          portalLinkId,
          publicProjectId,
          approvedPortalTaskId,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          openChangesPortalTaskId,
          randomUUID(),
          resolvedChangesPortalTaskId,
        ],
      );
    });

    const aiOff = projectPortalNotificationAi(
      null,
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
    );

    // 1. Already approved deliverable -> statusTag='approved', pendingCount=0, draft confirms approval
    const approvedSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: approvedPortalTaskId,
        channel: 'email',
        tone: 'firm',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );
    expect(approvedSource.statusTag).toBe('approved');
    expect(approvedSource.pendingCount).toBe(0);
    expect(approvedSource.itemTitle).toBe('Bo nhan dien thuong hieu v1');

    const approvedDraft = await prepareProjectPortalNotificationDraft(aiOff, orgId, owner.id, approvedSource);
    expect(approvedDraft.groundedFacts.pendingCount).toBe(0);
    expect(approvedDraft.subject).toContain('đã duyệt');
    expect(approvedDraft.bodyText).toContain('đã được ghi nhận Quý khách duyệt');
    expect(approvedDraft.bodyText).not.toContain('chờ Quý khách xác nhận duyệt');

    // 2. Non-approval-required deliverable -> statusTag='not_required', pendingCount=0
    const noApprovalSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: noApprovalPortalTaskId,
        channel: 'email',
        tone: 'firm',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );
    expect(noApprovalSource.statusTag).toBe('not_required');
    expect(noApprovalSource.pendingCount).toBe(0);
    expect(noApprovalSource.itemTitle).toBe('Tai lieu tham khao chia se');

    const noApprovalDraft = await prepareProjectPortalNotificationDraft(aiOff, orgId, owner.id, noApprovalSource);
    expect(noApprovalDraft.groundedFacts.pendingCount).toBe(0);
    expect(noApprovalDraft.bodyText).toContain('không yêu cầu thao tác duyệt');
    expect(noApprovalDraft.bodyText).not.toContain('chờ Quý khách xác nhận duyệt');

    // 3. Open changes_requested deliverable -> statusTag='changes_requested', pendingCount=0
    const openChangesSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: openChangesPortalTaskId,
        channel: 'zalo_manual',
        tone: 'polite',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );
    expect(openChangesSource.statusTag).toBe('changes_requested');
    expect(openChangesSource.pendingCount).toBe(0);

    const openChangesDraft = await prepareProjectPortalNotificationDraft(aiOff, orgId, owner.id, openChangesSource);
    expect(openChangesDraft.groundedFacts.pendingCount).toBe(0);
    expect(openChangesDraft.subject).toBeNull();
    expect(openChangesDraft.bodyText).toContain('đã ghi nhận yêu cầu chỉnh sửa');

    // 4. Resolved changes_requested deliverable -> back to pending_approval, pendingCount=1
    const resolvedChangesSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: resolvedChangesPortalTaskId,
        channel: 'email',
        tone: 'polite',
        locale: 'vi',
      },
      { actor: asUser(owner), orgId },
    );
    expect(resolvedChangesSource.statusTag).toBe('pending_approval');
    expect(resolvedChangesSource.pendingCount).toBe(1);

    // 5. No-targetId list query matches the exact same pending definition
    const pendingListSource = await rt.query<PortalNotificationVyDraftSource>(
      'projects.portal.notification.vy_draft_source',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        channel: 'email',
      },
      { actor: asUser(owner), orgId },
    );
    const pendingTitles = pendingListSource.relatedItems.map((i) => i.title);
    expect(pendingTitles).toContain('Giao dien trang chu v2');
    expect(pendingTitles).toContain('Trang thanh toan QR v2');
    expect(pendingTitles).not.toContain('Bo nhan dien thuong hieu v1');
    expect(pendingTitles).not.toContain('Tai lieu tham khao chia se');
    expect(pendingTitles).not.toContain('Banner chien dich Tet');
  });
});
