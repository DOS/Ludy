// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB + oRPC integration tests for Wave 33A Slice 1 (#10399):
//   - projects.project.by_party (oRPC: projects.byParty):
//     * canonical + merged duplicate_of party resolution (querying by either canonical or duplicate ID)
//     * status ordering (active -> on_hold -> done -> archived), includeArchived default/true, limit & truncation
//     * template exclusion, batched milestones/tasks/portal links/doc requests/deliverable approvals/handover packs
//     * #2604 private-project visibility, le_scope task & deliverable hiding, cross-org isolation
//     * zero existence oracle on missing/erased/cross-org party
//     * zero financial/internal/PII leakage in serialized payload
//   - projects.handover.email_enroll_options (oRPC: projects.handoverPack.emailEnrollOptions):
//     * WRITERS RBAC (403 for viewer), #2604 private-project & cross-org 404 PROJECT_NOT_FOUND
//     * graceful degradation when email module is uninstalled or disabled in org apps (HTTP 200)
//     * active R2-approved sequence filtering (excludes draft/pending_approval/paused)
//     * full eligibility matrix: no_client_party, erased, no_email, suppressed (both WITH and WITHOUT contact_point),
//       already_subscribed, pending_double_opt_in, and eligible (with merged duplicate_of -> canonical partyId)
//     * end-to-end execution of returned email.contact.invite DOI action
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectByPartyResult,
  zProjectHandoverEmailEnrollOptionsResult,
  type EmailContact,
  type EmailSequenceDetail,
  type EmailTopic,
  type ProjectByPartyResult,
  type ProjectHandoverEmailEnrollOptionsResult,
  type ProjectHandoverPackMutateResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 33A Slice 1: Customer 360 Projects Summary & Post-Handover Email Options (#10399)', () => {
  const dbName = `ludy_test_w33a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let workerDb!: Db;
  let rtFull!: Runtime;
  let rtWorker!: Runtime;
  let rtNoEmail!: Runtime;
  let rpcFull!: ReturnType<typeof createRpcHandler>;
  let rpcNoEmail!: ReturnType<typeof createRpcHandler>;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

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
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w33a-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { userId, email };
  }

  async function callRpc(
    handler: ReturnType<typeof createRpcHandler>,
    path: string,
    input: unknown,
    ctx: { userId: string; email: string; orgSlug: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await handler.handle(
      new Request(`https://api.ludy-test.example/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: ctx.userId,
            email: ctx.email,
            name: null,
            aal: 'aal1',
            sessionId: randomUUID(),
            mfaAt: null,
          },
          orgSlug: ctx.orgSlug,
        },
      },
    );
    expect(res.matched).toBe(true);
    const status = res.response?.status ?? 0;
    const body = (await res.response?.json().catch(() => ({}))) as Record<string, unknown>;
    return { status, body };
  }

  async function seedVerifiedSenderDomain(orgId: string, ownerUserId: string, domainName: string) {
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, {
      orgId,
      provider: EMAIL_DKIM_PROVIDER,
      externalAccountId: domainName,
    });
    const domain = await rtFull.execute<{ id: string }>(
      'email.sender_domain.add',
      {
        domain: domainName,
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await rtWorker.execute(
      'email.sender_domain.record_check',
      { id: domain.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: { type: 'system', component: 'email.domain' }, orgId },
    );
  }

  async function createApprovedSequence(
    orgId: string,
    ownerUserId: string,
    topicId: string,
    name: string,
  ): Promise<EmailSequenceDetail> {
    const created = await rtFull.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name,
        topicId,
        triggerKind: 'topic_subscribed',
        stopOnReply: true,
        stopOnUnsubscribe: true,
        steps: [
          {
            stepOrder: 1,
            delayHours: 0,
            locale: 'vi',
            subject: `Cảm ơn nghiệm thu - ${name}`,
            preheader: 'Bước 1',
            blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}} từ {{org_name}}' }],
          },
          {
            stepOrder: 2,
            delayHours: 168,
            locale: 'vi',
            subject: `Chăm sóc sau bàn giao - ${name}`,
            preheader: 'Bước 2',
            blocks: [{ type: 'text', text: 'Đội ngũ {{org_name}} gửi lời hỏi thăm dự án.' }],
          },
        ],
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    const submitted = await rtFull.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: created.id },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    return rtFull.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: created.id, decision: 'approve', expectedContentHash: submitted.currentContentHash },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
  }

  beforeAll(async () => {
    configureEmail({ spfInclude: null, deploymentFrom: 'Ludy <noreply@ludy.test>' });

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const roleUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    const appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 6 });
    const workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shippedFull = ['kernel', 'projects', 'email'] as const;
    const regFull = {
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...emailCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...emailQueries,
      ],
    };
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS }).register(regFull);
    rtWorker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(regFull);
    rpcFull = createRpcHandler(rtFull);

    const shippedNoEmail = ['kernel', 'projects'] as const;
    rtNoEmail = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoEmail }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoEmail, deployment: shippedNoEmail, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    rpcNoEmail = createRpcHandler(rtNoEmail);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('aggregates Customer 360 projects by canonical & merged party while enforcing visibility, le_scope, template exclusion, and zero-leak', async () => {
    const owner = await person('owner-c360');
    const viewer = await person('viewer-c360');
    const leRestricted = await person('lerestricted-c360');
    const otherOrgOwner = await person('other-org-c360');

    const org = await createOrg(rtFull, asUser(owner.userId), 'Công ty C360 Alpha');
    const orgB = await createOrg(rtFull, asUser(otherOrgOwner.userId), 'Công ty Khác Beta');

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'viewer'), ($1, $3, 'member')`,
        [org.orgId, viewer.userId, leRestricted.userId],
      );
    });

    // Legal entities for le_scope task & deliverable isolation.
    const leAId = await withAdmin((c) =>
      c
        .query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1',
          [org.orgId],
        )
        .then((r) => r.rows[0]!.id),
    );
    const createdLeB = await rtFull.execute<{ id: string }>(
      'kernel.legal_entity.create',
      { name: 'Chi nhánh B', kind: 'company', taxCode: '0309988776', parentId: null },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.execute(
      'kernel.member.role.assign',
      { userId: leRestricted.userId, roleKey: 'external_accountant', legalEntityId: leAId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // Seed canonical party, merged duplicate_of party, erased party, and cross-org party.
    const secretEmail = 'vip-secret-pii@alpha-client.example';
    const secretBudget = '88800000';
    const secretCostRate = '450000';
    const secretDesc = 'INTERNAL-SECRET-DESC-DO-NOT-LEAK';
    const secretAllowedEmail = 'portal-allowed-secret@alpha-client.example';

    const { canonicalPartyId, dupPartyId, erasedPartyId, orgBPartyId } = await withAdmin(async (c) => {
      const canon = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách hàng Hợp Nhất', 'organization', $2) RETURNING id`,
        [org.orgId, secretEmail],
      );
      const dup = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of)
         VALUES ($1, 'Khách hàng Trùng Lặp', 'organization', $2) RETURNING id`,
        [org.orgId, canon.rows[0]!.id],
      );
      const erased = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, erased_at)
         VALUES ($1, 'Đã xóa PDPL', 'person', now()) RETURNING id`,
        [org.orgId],
      );
      const other = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind)
         VALUES ($1, 'Khách hàng Org B', 'organization') RETURNING id`,
        [orgB.orgId],
      );
      return {
        canonicalPartyId: canon.rows[0]!.id,
        dupPartyId: dup.rows[0]!.id,
        erasedPartyId: erased.rows[0]!.id,
        orgBPartyId: other.rows[0]!.id,
      };
    });

    const exec = <T>(cmd: string, input: unknown, userId = owner.userId) =>
      rtFull.execute<T>(cmd, input, { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    // 1. Active org-visible project linked to canonicalPartyId with rich milestones, tasks, portal, docs, deliverables, handover pack.
    const { projectId: activeProjectId } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Triển khai ERP Giai đoạn 1',
      description: secretDesc,
      visibility: 'org',
      billingMode: 'fixed_fee',
      budgetAmount: secretBudget,
      budgetHours: '120',
      defaultHourlyCostRate: secretCostRate,
      clientPartyId: canonicalPartyId,
      startOn: '2026-01-01',
      targetOn: '2027-06-30',
      healthStatus: 'at_risk',
    });

    // Milestones: 1 completed, 1 open (target 2027-03-15), 1 archived (excluded).
    const m1 = await exec<{ milestone: { id: string } }>('projects.milestone.create', {
      projectId: activeProjectId,
      name: 'Khởi tạo',
      targetOn: '2026-02-01',
    });
    await exec('projects.milestone.update', {
      projectId: activeProjectId,
      milestoneId: m1.milestone.id,
      status: 'completed',
    });
    await exec('projects.milestone.create', {
      projectId: activeProjectId,
      name: 'Go-live',
      targetOn: '2027-03-15',
    });
    const mArchived = await exec<{ milestone: { id: string } }>('projects.milestone.create', {
      projectId: activeProjectId,
      name: 'Cột mốc cũ',
      targetOn: '2026-01-10',
    });
    await exec('projects.milestone.update', {
      projectId: activeProjectId,
      milestoneId: mArchived.milestone.id,
      status: 'archived',
    });

    // Tasks: 1 done (leA), 1 open overdue (leA), 1 open future (leB - hidden from leRestricted!).
    const tDone = await exec<{ taskId: string }>('projects.task.create', {
      projectId: activeProjectId,
      title: 'Cấu hình hạ tầng',
      assigneePositionId: null,
      status: 'done',
    });
    const tOverdue = await exec<{ taskId: string }>('projects.task.create', {
      projectId: activeProjectId,
      title: 'Chốt tài liệu UAT',
      assigneePositionId: null,
      status: 'in_progress',
      due: '2025-05-10T10:00:00.000Z',
    });
    // Seed task in leB directly at insert (legal_entity_id is immutable on UPDATE), then attach to project.
    const tLeBId = await withAdmin(async (c) => {
      const row = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, status, due, source, created_by_type, legal_entity_id)
         VALUES ($1, 'Kiểm tra sổ sách chi nhánh B', 'todo', '2027-02-01T10:00:00.000Z', 'human', 'user', $2)
         RETURNING id`,
        [org.orgId, createdLeB.id],
      );
      return row.rows[0]!.id;
    });
    await exec('projects.task.add', { projectId: activeProjectId, taskId: tLeBId });
    const tLeB = { taskId: tLeBId };

    // Live portal link + revoked portal link (revoked link's docs & deliverables MUST be excluded).
    const livePortal = await exec<ProjectPortalLinkMutateResult>('projects.portal.link.create', {
      projectId: activeProjectId,
      label: 'Cổng Khách Hàng Chính',
      allowedEmails: [secretAllowedEmail],
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: sha256Hex('w33a-live-portal-token'),
    });
    const revokedPortal = await exec<ProjectPortalLinkMutateResult>('projects.portal.link.create', {
      projectId: activeProjectId,
      label: 'Cổng Đã Thu Hồi',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: sha256Hex('w33a-revoked-portal-token'),
    });
    await exec('projects.portal.link.revoke', { portalLinkId: revokedPortal.link.id });

    // Portal doc requests on live link: 1 overdue requested, 1 uploaded (awaiting review), 1 accepted; plus 1 on revoked link (excluded).
    await exec('projects.portal.doc_request.create', {
      projectId: activeProjectId,
      portalLinkId: livePortal.link.id,
      title: 'Giấy phép kinh doanh',
      dueOn: '2025-04-01',
    });
    const uploadedDoc = await exec<{ request: { id: string } }>('projects.portal.doc_request.create', {
      projectId: activeProjectId,
      portalLinkId: livePortal.link.id,
      title: 'Danh sách người dùng',
      dueOn: '2027-04-01',
    });
    const acceptedDoc = await exec<{ request: { id: string } }>('projects.portal.doc_request.create', {
      projectId: activeProjectId,
      portalLinkId: livePortal.link.id,
      title: 'Logo thương hiệu',
      dueOn: '2027-04-05',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.portal_document_request
            SET status = 'uploaded',
                storage_key = $3,
                filename = 'danh-sach-nguoi-dung.xlsx',
                content_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                size_bytes = 2048,
                sha256 = $4,
                uploaded_at = now()
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, uploadedDoc.request.id, `projects/${org.orgId}/${randomUUID()}`, sha256Hex('uploaded-doc-bytes')],
      );
      await c.query(
        `UPDATE ludy_projects.portal_document_request
            SET status = 'accepted',
                storage_key = $3,
                filename = 'logo-thuong-hieu.png',
                content_type = 'image/png',
                size_bytes = 4096,
                sha256 = $4,
                uploaded_at = now()
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, acceptedDoc.request.id, `projects/${org.orgId}/${randomUUID()}`, sha256Hex('accepted-doc-bytes')],
      );
      // Insert a pending doc request on the revoked link directly to ensure revoked-link filtering.
      await c.query(
        `INSERT INTO ludy_projects.portal_document_request (org_id, project_id, portal_link_id, title, due_on, status)
         VALUES ($1, $2, $3, 'Tài liệu cổng đã thu hồi', '2025-01-01', 'requested')`,
        [org.orgId, activeProjectId, revokedPortal.link.id],
      );
    });

    // Deliverables on live portal:
    // - ptDone (leA): approvalRequired=true, latest verdict='approved' (older 'changes_requested' superseded!)
    // - ptOverdue (leA): approvalRequired=true, latest verdict='changes_requested' (followed by 'comment', which is ignored)
    // - ptLeB (leB): approvalRequired=true, no verdict -> pending for owner, HIDDEN for leRestricted!
    const ptDone = await exec<{ portalTask: { id: string } }>('projects.portal.task.add', {
      portalLinkId: livePortal.link.id,
      taskId: tDone.taskId,
      clientTitle: 'Hạ tầng đã hoàn tất',
      approvalRequired: true,
    });
    const ptOverdue = await exec<{ portalTask: { id: string } }>('projects.portal.task.add', {
      portalLinkId: livePortal.link.id,
      taskId: tOverdue.taskId,
      clientTitle: 'Tài liệu UAT',
      approvalRequired: true,
    });
    await exec<{ portalTask: { id: string } }>('projects.portal.task.add', {
      portalLinkId: livePortal.link.id,
      taskId: tLeB.taskId,
      clientTitle: 'Sổ sách chi nhánh B',
      approvalRequired: true,
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_feedback
           (org_id, portal_link_id, project_id, portal_task_id, verdict, author_name, body, created_at)
         VALUES
           ($1, $2, $3, $4, 'changes_requested', 'Khách A', 'Cần bổ sung', now() - interval '3 hours'),
           ($1, $2, $3, $4, 'approved', 'Khách A', 'Đã duyệt', now() - interval '2 hours'),
           ($1, $2, $3, $5, 'changes_requested', 'Khách A', 'Sửa mục 2', now() - interval '2 hours'),
           ($1, $2, $3, $5, 'comment', 'Khách A', 'Đính kèm thêm chú thích', now() - interval '1 hour')`,
        [org.orgId, livePortal.link.id, activeProjectId, ptDone.portalTask.id, ptOverdue.portalTask.id],
      );
    });

    // Handover pack: generate draft -> approve -> publish_to_portal.
    const draftPack = await exec<ProjectHandoverPackMutateResult>('projects.handover_pack.generate_draft', {
      projectId: activeProjectId,
      kind: 'completion',
    });
    await exec('projects.handover_pack.approve', {
      projectId: activeProjectId,
      packId: draftPack.pack.id,
    });
    await exec('projects.handover_pack.publish_to_portal', {
      projectId: activeProjectId,
      packId: draftPack.pack.id,
      portalLinkId: livePortal.link.id,
    });

    // 2. Done project linked to merged dupPartyId (proves duplicate_of cluster unification).
    const { projectId: doneProjectId } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Website Cũ (từ party trùng)',
      visibility: 'org',
      clientPartyId: dupPartyId,
      targetOn: '2025-01-01',
    });
    await exec('projects.project.set_status', { projectId: doneProjectId, status: 'done' });

    // 3. On-hold PRIVATE project linked to canonicalPartyId (visible to owner, HIDDEN from viewer!).
    const { projectId: privateOnHoldId } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Dự án Nội Bộ Riêng Tư',
      visibility: 'private',
      memberUserIds: [owner.userId],
      clientPartyId: canonicalPartyId,
    });
    await exec('projects.project.set_status', { projectId: privateOnHoldId, status: 'on_hold' });

    // 4. Archived project linked to canonicalPartyId (excluded when includeArchived=false).
    const { projectId: archivedProjectId } = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Dự án Lưu Trữ 2024',
      visibility: 'org',
      clientPartyId: canonicalPartyId,
    });
    await exec('projects.project.archive', { projectId: archivedProjectId });

    // 5. Template row linked to canonicalPartyId (MUST be excluded).
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, name, status, visibility, is_template, client_party_id)
         VALUES ($1, 'Mẫu dự án không được hiện', 'active', 'org', true, $2)`,
        [org.orgId, canonicalPartyId],
      );
    });

    // Query via oRPC as owner using canonicalPartyId (default includeArchived=false).
    const ownerRes = await callRpc(
      rpcFull,
      'projects/byParty',
      { partyId: canonicalPartyId },
      { userId: owner.userId, email: owner.email, orgSlug: org.slug },
    );
    expect(ownerRes.status).toBe(200);
    const parsedOwner = zProjectByPartyResult.parse(ownerRes.body.json);
    expect(parsedOwner.counts).toEqual({ active: 1, onHold: 1, done: 1, archived: 1 });
    expect(parsedOwner.totalVisible).toBe(3);
    expect(parsedOwner.truncated).toBe(false);
    expect(parsedOwner.projects.map((p) => p.id)).toEqual([activeProjectId, privateOnHoldId, doneProjectId]);

    const activeCard = parsedOwner.projects[0]!;
    expect(activeCard.taskCount).toBe(3);
    expect(activeCard.openTaskCount).toBe(2);
    expect(activeCard.doneTaskCount).toBe(1);
    expect(activeCard.overdueTaskCount).toBe(1);
    expect(activeCard.progressPct).toBe(33);
    expect(activeCard.milestoneCount).toBe(2);
    expect(activeCard.completedMilestoneCount).toBe(1);
    expect(activeCard.hasLivePortal).toBe(true);
    expect(activeCard.livePortalLinkCount).toBe(1);
    expect(activeCard.pendingPortalDocCount).toBe(1);
    expect(activeCard.awaitingReviewPortalDocCount).toBe(1);
    expect(activeCard.overduePortalDocCount).toBe(1);
    expect(activeCard.pendingDeliverableApprovalCount).toBe(1);
    expect(activeCard.changesRequestedDeliverableCount).toBe(1);
    expect(activeCard.handoverStatus).toBe('published_to_portal');
    expect(activeCard.handoverCompleted).toBe(true);
    expect(activeCard.latestHandoverPackId).toBe(draftPack.pack.id);
    expect(activeCard.nextDueOn).toBe('2025-04-01');
    expect(activeCard.isOverdue).toBe(true);

    // Done project with past targetOn is never marked overdue.
    const doneCard = parsedOwner.projects[2]!;
    expect(doneCard.status).toBe('done');
    expect(doneCard.isOverdue).toBe(false);
    expect(doneCard.handoverStatus).toBe('none');
    expect(doneCard.handoverCompleted).toBe(false);

    // Zero-leak guarantee: no financial, internal, retro, token, or PII fields/values in serialized JSON.
    const serialized = JSON.stringify(parsedOwner);
    for (const forbidden of [
      'budgetAmount',
      'budgetHours',
      'defaultHourlyCostRate',
      'margin',
      'description',
      'allowedEmails',
      'portalTokenHash',
      'retroWhatWentWell',
      secretEmail,
      secretBudget,
      secretCostRate,
      secretDesc,
      secretAllowedEmail,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Querying by merged dupPartyId yields the exact same project set.
    const dupRes = await rtFull.query<ProjectByPartyResult>(
      'projects.project.by_party',
      { partyId: dupPartyId, includeArchived: true },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(dupRes.totalVisible).toBe(4);
    expect(dupRes.projects.map((p) => p.id)).toEqual([
      activeProjectId,
      privateOnHoldId,
      doneProjectId,
      archivedProjectId,
    ]);

    // Limit & truncation check.
    const limited = await rtFull.query<ProjectByPartyResult>(
      'projects.project.by_party',
      { partyId: canonicalPartyId, limit: 2 },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(limited.totalVisible).toBe(3);
    expect(limited.truncated).toBe(true);
    expect(limited.projects).toHaveLength(2);

    // #2604 private-project visibility: viewer cannot see privateOnHoldId in projects or counts.
    const viewerRes = await callRpc(
      rpcFull,
      'projects/byParty',
      { partyId: canonicalPartyId },
      { userId: viewer.userId, email: viewer.email, orgSlug: org.slug },
    );
    expect(viewerRes.status).toBe(200);
    const parsedViewer = zProjectByPartyResult.parse(viewerRes.body.json);
    expect(parsedViewer.counts).toEqual({ active: 1, onHold: 0, done: 1, archived: 1 });
    expect(parsedViewer.totalVisible).toBe(2);
    expect(parsedViewer.projects.map((p) => p.id)).toEqual([activeProjectId, doneProjectId]);

    // le_scope enforcement: leRestricted (limited to leA) sees only 2 tasks and 0 pending deliverables (tLeB hidden).
    const leRes = await rtFull.query<ProjectByPartyResult>(
      'projects.project.by_party',
      { partyId: canonicalPartyId },
      { actor: asUser(leRestricted.userId), orgId: org.orgId },
    );
    const leActiveCard = leRes.projects.find((p) => p.id === activeProjectId)!;
    expect(leActiveCard.taskCount).toBe(2);
    expect(leActiveCard.openTaskCount).toBe(1);
    expect(leActiveCard.doneTaskCount).toBe(1);
    expect(leActiveCard.progressPct).toBe(50);
    expect(leActiveCard.pendingDeliverableApprovalCount).toBe(0);
    expect(leActiveCard.changesRequestedDeliverableCount).toBe(1);

    // Zero existence oracle: missing UUID, erased party, and cross-org party all return identical empty shape.
    for (const targetId of [randomUUID(), erasedPartyId, orgBPartyId]) {
      const empty = await rtFull.query<ProjectByPartyResult>(
        'projects.project.by_party',
        { partyId: targetId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      );
      expect(empty).toEqual({
        partyId: targetId,
        totalVisible: 0,
        truncated: false,
        counts: { active: 0, onHold: 0, done: 0, archived: 0 },
        projects: [],
      });
    }
  });

  it('computes post-handover Email sequence enroll options with RBAC, visibility, graceful degradation, suppression without contact_point, and DOI execution', async () => {
    const owner = await person('owner-ho-email');
    const member = await person('member-ho-email');
    const viewer = await person('viewer-ho-email');
    const orgBOwner = await person('orgb-ho-email');

    const org = await createOrg(rtFull, asUser(owner.userId), 'Công ty Bàn Giao Email');
    const orgB = await createOrg(rtFull, asUser(orgBOwner.userId), 'Công ty Bàn Giao Khác');

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [org.orgId, member.userId, viewer.userId],
      );
    });

    await seedVerifiedSenderDomain(org.orgId, owner.userId, 'handover-w33a.example.vn');

    const exec = <T>(cmd: string, input: unknown, userId = owner.userId) =>
      rtFull.execute<T>(cmd, input, { actor: asUser(userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    // Create 3 topics & 4 sequences: 2 active R2-approved on live topics, 1 active on an archived topic (excluded), 1 draft (excluded).
    const topicCare = await exec<EmailTopic>('email.topic.create', {
      name: 'Chăm sóc sau bàn giao',
      preferenceText: 'Nhận hướng dẫn vận hành và chăm sóc sau bàn giao',
      isDefault: true,
    });
    const topicUpsell = await exec<EmailTopic>('email.topic.create', {
      name: 'Bản tin bảo trì định kỳ',
      preferenceText: 'Nhận lịch bảo trì và nâng cấp định kỳ',
      isDefault: false,
    });
    const topicArchived = await exec<EmailTopic>('email.topic.create', {
      name: 'Chủ đề đã lưu trữ',
      preferenceText: 'Chủ đề cũ đã đóng',
      isDefault: false,
    });

    const seqCare = await createApprovedSequence(org.orgId, owner.userId, topicCare.id, 'Chuỗi CSKH 30 ngày');
    const seqUpsell = await createApprovedSequence(org.orgId, owner.userId, topicUpsell.id, 'Chuỗi Bảo Trì Quý');
    // Approved sequence on a topic later archived must be excluded.
    await createApprovedSequence(org.orgId, owner.userId, topicArchived.id, 'Chuỗi Trên Chủ Đề Đã Đóng');
    await exec('email.topic.update', { id: topicArchived.id, archived: true });
    // Unapproved draft sequence must never appear in enroll options.
    await exec<EmailSequenceDetail>('email.sequence.create', {
      name: 'Chuỗi Nháp Chưa Duyệt',
      topicId: topicCare.id,
      triggerKind: 'topic_subscribed',
      steps: [
        {
          stepOrder: 1,
          delayHours: 0,
          locale: 'vi',
          subject: 'Bản nháp',
          blocks: [{ type: 'text', text: 'Nội dung nháp' }],
        },
      ],
    });

    // Seed parties covering every eligibility branch.
    const suppressedNoCpEmail = 'suppressed-no-cp@client.example';
    const suppressedWithCpEmail = 'suppressed-with-cp@client.example';
    const canonClientEmail = 'canon-client@client.example';
    const subscribedClientEmail = 'subscribed-client@client.example';

    const parties = await withAdmin(async (c) => {
      const erased = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, erased_at)
         VALUES ($1, 'Khách Đã Xóa', 'person', now()) RETURNING id`,
        [org.orgId],
      );
      const noEmail = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách Chưa Có Email', 'person', NULL) RETURNING id`,
        [org.orgId],
      );
      const supNoCp = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách Bị Chặn Chưa Có CP', 'person', $2) RETURNING id`,
        [org.orgId, suppressedNoCpEmail],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'marketing', 'complaint')`,
        [org.orgId, suppressedNoCpEmail],
      );
      const supWithCp = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách Bị Chặn Có CP', 'person', $2) RETURNING id`,
        [org.orgId, suppressedWithCpEmail],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'hard_bounce')`,
        [org.orgId, suppressedWithCpEmail],
      );
      const canon = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách Chính Hợp Lệ', 'person', $2) RETURNING id`,
        [org.orgId, canonClientEmail],
      );
      const mergedDup = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of)
         VALUES ($1, 'Khách Trùng Đã Gộp', 'person', $2) RETURNING id`,
        [org.orgId, canon.rows[0]!.id],
      );
      const subscribed = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1, 'Khách Đã Đăng Ký', 'person', $2) RETURNING id`,
        [org.orgId, subscribedClientEmail],
      );
      return {
        erasedId: erased.rows[0]!.id,
        noEmailId: noEmail.rows[0]!.id,
        supNoCpId: supNoCp.rows[0]!.id,
        supWithCpId: supWithCp.rows[0]!.id,
        canonId: canon.rows[0]!.id,
        mergedDupId: mergedDup.rows[0]!.id,
        subscribedId: subscribed.rows[0]!.id,
      };
    });

    // Create contact_point for supWithCp (without subscribing) and for subscribed (subscribed to topicCare only).
    const cpSup = await exec<EmailContact>('email.contact.create', {
      partyId: parties.supWithCpId,
      email: suppressedWithCpEmail,
    });
    const cpSub = await exec<EmailContact>('email.contact.create', {
      partyId: parties.subscribedId,
      email: subscribedClientEmail,
      topicIds: [topicCare.id],
      consentBasis: 'in_person',
    });

    // Create projects for each scenario.
    const mkProject = async (name: string, clientPartyId: string | null, visibility: 'org' | 'private' = 'org') => {
      const { projectId } = await exec<{ projectId: string }>('projects.project.create', {
        name,
        clientPartyId,
        visibility,
        ...(visibility === 'private' ? { memberUserIds: [owner.userId] } : {}),
      });
      return projectId;
    };

    const projNoParty = await mkProject('Dự án không gắn khách', null);
    const projErased = await mkProject('Dự án khách đã xóa', parties.erasedId);
    const projNoEmail = await mkProject('Dự án khách thiếu email', parties.noEmailId);
    const projSupNoCp = await mkProject('Dự án bị chặn chưa có CP', parties.supNoCpId);
    const projSupWithCp = await mkProject('Dự án bị chặn có CP', parties.supWithCpId);
    const projMergedEligible = await mkProject('Dự án party trùng hợp lệ', parties.mergedDupId);
    const projSubscribed = await mkProject('Dự án đã đăng ký 1 topic', parties.subscribedId);
    const projPrivate = await mkProject('Dự án riêng tư email', parties.canonId, 'private');
    const { projectId: orgBProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Org B' },
      { actor: asUser(orgBOwner.userId), orgId: orgB.orgId, idempotencyKey: randomUUID() },
    );

    // 1. RBAC: viewer refused with 403 FORBIDDEN; member allowed.
    const viewerRpc = await callRpc(
      rpcFull,
      'projects/handoverPack/emailEnrollOptions',
      { projectId: projMergedEligible },
      { userId: viewer.userId, email: viewer.email, orgSlug: org.slug },
    );
    expect(viewerRpc.status).toBe(403);

    // 2. Private project visibility & cross-org isolation: 404 PROJECT_NOT_FOUND.
    await expect(
      rtFull.query(
        'projects.handover.email_enroll_options',
        { projectId: projPrivate },
        { actor: asUser(member.userId), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      rtFull.query(
        'projects.handover.email_enroll_options',
        { projectId: orgBProjectId },
        { actor: asUser(owner.userId), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // 3. no_client_party
    const resNoParty = zProjectHandoverEmailEnrollOptionsResult.parse(
      await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
        'projects.handover.email_enroll_options',
        { projectId: projNoParty },
        { actor: asUser(member.userId), orgId: org.orgId },
      ),
    );
    expect(resNoParty.emailEnabled).toBe(true);
    expect(resNoParty.contact).toBeNull();
    expect(resNoParty.sequences.map((s) => s.sequenceId).sort()).toEqual([seqCare.id, seqUpsell.id].sort());
    expect(resNoParty.sequences.every((s) => !s.eligible && s.ineligibleReason === 'no_client_party')).toBe(true);
    expect(resNoParty.sequences.every((s) => s.recommendedAction === null && s.attestedOptInAction === null)).toBe(true);

    // 4. erased (PDPL)
    const resErased = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projErased },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(resErased.contact?.erased).toBe(true);
    expect(resErased.contact?.partyName).toBeNull();
    expect(resErased.contact?.email).toBeNull();
    expect(resErased.sequences.every((s) => !s.eligible && s.ineligibleReason === 'erased')).toBe(true);

    // 5. no_email
    const resNoEmail = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projNoEmail },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(resNoEmail.contact?.email).toBeNull();
    expect(resNoEmail.sequences.every((s) => !s.eligible && s.ineligibleReason === 'no_email')).toBe(true);

    // 6. suppressed WITHOUT contact_point (fallback mail_suppression hash check!)
    const resSupNoCp = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projSupNoCp },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(resSupNoCp.contact?.contactPointId).toBeNull();
    expect(resSupNoCp.contact?.email).toBe(suppressedNoCpEmail);
    expect(resSupNoCp.contact?.suppressed).toBe(true);
    expect(resSupNoCp.contact?.suppressionScope).toBe('marketing');
    expect(resSupNoCp.contact?.suppressionReason).toBe('complaint');
    expect(resSupNoCp.sequences.every((s) => !s.eligible && s.ineligibleReason === 'suppressed')).toBe(true);
    expect(resSupNoCp.sequences.every((s) => s.recommendedAction === null && s.attestedOptInAction === null)).toBe(true);

    // 7. suppressed WITH contact_point
    const resSupWithCp = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projSupWithCp },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    expect(resSupWithCp.contact?.contactPointId).toBe(cpSup.id);
    expect(resSupWithCp.contact?.suppressed).toBe(true);
    expect(resSupWithCp.contact?.suppressionScope).toBe('all');
    expect(resSupWithCp.sequences.every((s) => !s.eligible && s.ineligibleReason === 'suppressed')).toBe(true);

    // 8. already_subscribed on topicCare, eligible on topicUpsell (uses email.subscription.change since contactPointId exists)
    const resSub = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projSubscribed },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    const optCare = resSub.sequences.find((s) => s.sequenceId === seqCare.id)!;
    const optUpsell = resSub.sequences.find((s) => s.sequenceId === seqUpsell.id)!;
    expect(optCare.subscriptionStatus).toBe('subscribed');
    expect(optCare.eligible).toBe(false);
    expect(optCare.ineligibleReason).toBe('already_subscribed');
    expect(optCare.recommendedAction).toBeNull();
    expect(optUpsell.eligible).toBe(true);
    expect(optUpsell.ineligibleReason).toBeNull();
    expect(optUpsell.attestedOptInAction).toEqual({
      command: 'email.subscription.change',
      rpcProcedure: 'email.changeSubscription',
      mode: 'human_attested_opt_in',
      params: {
        contactPointId: cpSub.id,
        topicId: topicUpsell.id,
        action: 'opt_in',
        basis: 'in_person',
      },
    });

    // 9. Merged duplicate_of party resolves to canonical partyId; no contact_point yet -> email.contact.create attested action + email.contact.invite DOI action.
    const eligibleRpc = await callRpc(
      rpcFull,
      'projects/handoverPack/emailEnrollOptions',
      { projectId: projMergedEligible },
      { userId: member.userId, email: member.email, orgSlug: org.slug },
    );
    expect(eligibleRpc.status).toBe(200);
    const parsedEligible = zProjectHandoverEmailEnrollOptionsResult.parse(eligibleRpc.body.json);
    expect(parsedEligible.contact?.partyId).toBe(parties.canonId);
    expect(parsedEligible.contact?.contactPointId).toBeNull();
    expect(parsedEligible.contact?.email).toBe(canonClientEmail);
    const eligibleCare = parsedEligible.sequences.find((s) => s.sequenceId === seqCare.id)!;
    expect(eligibleCare.eligible).toBe(true);
    expect(eligibleCare.recommendedAction).toEqual({
      command: 'email.contact.invite',
      rpcProcedure: 'email.contactInvite',
      mode: 'double_opt_in',
      params: {
        partyId: parties.canonId,
        topicId: topicCare.id,
      },
    });
    expect(eligibleCare.attestedOptInAction).toEqual({
      command: 'email.contact.create',
      rpcProcedure: 'email.createContact',
      mode: 'human_attested_opt_in',
      params: {
        partyId: parties.canonId,
        email: canonClientEmail,
        topicIds: [topicCare.id],
        consentBasis: 'in_person',
      },
    });

    // Execute the exact returned DOI action and verify topicCare flips to pending_double_opt_in.
    const inviteRes = await exec<{ status: string }>(
      eligibleCare.recommendedAction!.command,
      eligibleCare.recommendedAction!.params,
      member.userId,
    );
    expect(inviteRes.status).toBe('pending');

    const afterInvite = await rtFull.query<ProjectHandoverEmailEnrollOptionsResult>(
      'projects.handover.email_enroll_options',
      { projectId: projMergedEligible },
      { actor: asUser(member.userId), orgId: org.orgId },
    );
    const careAfterInvite = afterInvite.sequences.find((s) => s.sequenceId === seqCare.id)!;
    expect(careAfterInvite.subscriptionStatus).toBe('pending');
    expect(careAfterInvite.eligible).toBe(false);
    expect(careAfterInvite.ineligibleReason).toBe('pending_double_opt_in');
    expect(careAfterInvite.recommendedAction).toBeNull();

    // 10. Graceful degradation when email module is NOT installed in runtime (HTTP 200).
    const noEmailRpc = await callRpc(
      rpcNoEmail,
      'projects/handoverPack/emailEnrollOptions',
      { projectId: projMergedEligible },
      { userId: member.userId, email: member.email, orgSlug: org.slug },
    );
    expect(noEmailRpc.status).toBe(200);
    expect(zProjectHandoverEmailEnrollOptionsResult.parse(noEmailRpc.body.json)).toEqual({
      projectId: projMergedEligible,
      emailEnabled: false,
      contact: null,
      sequences: [],
    });

    // 11. Graceful degradation when email app is disabled for the org (HTTP 200).
    await exec('kernel.org.set_app', { module: 'email', enabled: false }, owner.userId);
    const disabledEmailRpc = await callRpc(
      rpcFull,
      'projects/handoverPack/emailEnrollOptions',
      { projectId: projMergedEligible },
      { userId: member.userId, email: member.email, orgSlug: org.slug },
    );
    expect(disabledEmailRpc.status).toBe(200);
    expect(zProjectHandoverEmailEnrollOptionsResult.parse(disabledEmailRpc.body.json)).toEqual({
      projectId: projMergedEligible,
      emailEnabled: false,
      contact: null,
      sequences: [],
    });
  });
});
