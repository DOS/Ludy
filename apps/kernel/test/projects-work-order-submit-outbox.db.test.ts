// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 + HTTP edge integration tests for #11125:
// Emit zero-PII outbox notification ('projects.work_order.submitted') and system audit trail
// ('projects.work_order.public_submit') on public subcontractor work-order submissions,
// plus in-app notification delivery, private project / cross-org isolation, and negative cases.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PROJECTS_WORK_ORDER_SUBMITTED,
  buildKernelCommands,
  createOrg,
  kernelQueries,
  upsertIdentity,
  type NotificationItem,
} from '@ludy/kernel';
import {
  PROJECT_WORK_ORDER_PAGE_PREFIX,
  WORK_ORDER_TOKEN_HEADER,
  zProjectWorkOrderPublicSubmitResult,
  type ProjectWorkOrderCreateResult,
  type ProjectWorkOrderMutateResult,
} from '@ludy/kernel-contract';
import {
  Runtime,
  contentGeneration,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { heldAppOf } from '../src/outbox-hold.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { NOTIFY_COMMANDS } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'test-only-jwt-secret-wo-submit-outbox-audit-11125-0123456789';
const ISSUER = 'https://issuer.wo-submit-outbox.test';
const SYSTEM = { type: 'system' as const, component: 'test-worker' };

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

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function extractToken(magicUrl: string | null): string {
  expect(magicUrl).toBeTruthy();
  expect(magicUrl!.startsWith(PROJECT_WORK_ORDER_PAGE_PREFIX)).toBe(true);
  const token = magicUrl!.slice(PROJECT_WORK_ORDER_PAGE_PREFIX.length);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return token;
}

suite('Public work-order submit outbox notification & audit trail (#11125)', () => {
  const dbName = `ludy_test_wo_outbox_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let viewer: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let privateProjectId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.test`;
    const id = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { id, subject, email };
  }

  function buildHttpApp() {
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
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        workOrderViews: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenViews: new RateLimiter({ perMinute: 1000 }),
        workOrderSubmits: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenSubmits: new RateLimiter({ perMinute: 1000 }),
        workOrderUploads: new RateLimiter({ perMinute: 1000 }),
        workOrderTokenUploads: new RateLimiter({ perMinute: 1000 }),
      },
    });
  }

  async function postWorkOrderAttachment(headerToken: string, filename = 'deliverable.pdf') {
    const form = new FormData();
    const pdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    form.append('file', new File([pdfBytes], filename, { type: 'application/pdf' }));
    return app.request('/api/projects/work-order/attachment', {
      method: 'POST',
      headers: {
        [WORK_ORDER_TOKEN_HEADER]: headerToken,
      },
      body: form,
    });
  }

  async function postWorkOrderSubmit(headerToken: string, body: Record<string, unknown>) {
    return app.request('/api/projects/work-order/submit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WORK_ORDER_TOKEN_HEADER]: headerToken,
      },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const asRole = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appUrl = asRole('ludy_app', 'test-app-pw');
    const workerUrl = asRole('ludy_worker', 'test-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    db = createDb(appPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      stepUp: 'required',
      entitlements: async () => ['full'],
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.wo-outbox.test',
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['full'],
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: 'in.wo-outbox.test',
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('member');
    viewer = await createPerson('viewer');
    otherOrgOwner = await createPerson('other-org-owner');

    const createdOrg = await createOrg(rt, asUser(owner), 'Cong ty Agency Outbox');
    orgId = createdOrg.orgId;
    const createdOtherOrg = await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac');
    otherOrgId = createdOtherOrg.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'admin'),
          ($1, $3, 'member'),
          ($1, $4, 'member'),
          ($1, $5, 'viewer')`,
        [orgId, adminUser.id, projectOwnerMember.id, plainMember.id, viewer.id],
      );
    });

    projectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Website Rebrand Outbox',
          visibility: 'org',
          budgetAmount: '25000000',
          budgetCurrency: 'VND',
          ownerUserId: projectOwnerMember.id,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Private Strategy Project',
          visibility: 'private',
          budgetAmount: '15000000',
          budgetCurrency: 'VND',
          ownerUserId: projectOwnerMember.id,
          memberUserIds: [projectOwnerMember.id, plainMember.id],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    app = buildHttpApp();
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('emits zero-PII outbox + system audit rows on public submit, routes to kernel.notification.dispatch, and enforces idempotency + org isolation', async () => {
    expect(NOTIFY_COMMANDS.get('projects.work_order.submitted')).toEqual({
      module: 'kernel',
      command: 'kernel.notification.dispatch',
    });
    expect(heldAppOf('projects.work_order.submitted')).toBe('projects');

    const created = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Nguyen Freelancer Secret',
        vendorKind: 'person',
        title: 'Thiet ke Landing Page Chinh',
        agreedAmount: '5000000',
        currency: 'VND',
        vatRate: 'KCT',
      },
      { actor: asUser(adminUser), orgId },
    );
    const woId = created.workOrder.id;
    const token = extractToken(created.magicUrl);
    const tokenHash = tokenSha256(token);

    // Upload 1 attachment before submitting.
    const uploadRes = await postWorkOrderAttachment(token);
    expect(uploadRes.status).toBe(201);
    const uploadBody = (await uploadRes.json()) as { attachment: { id: string } };
    const attachmentId = uploadBody.attachment.id;

    // Submit with sensitive bank info, submitter name, delivery note, invoice ref, and deliverable URL.
    const secretBankAccount = '99887766554433';
    const secretAccountHolder = 'NGUYEN FREELANCER SECRET';
    const secretSubmitterName = 'Nguyen Van Bi Mat';
    const secretNote = 'Link noi bo va ghi chu ca nhan khong duoc ro ri';
    const secretLink = 'https://private.example.test/deliverables/secret-token-999';
    const secretInvoiceRef = 'HD-BI-MAT-2026-01';

    const submitRes = await postWorkOrderSubmit(token, {
      claimedAmount: '5000000',
      deliveryNote: secretNote,
      deliverableLinks: [{ label: 'Design Figma', url: secretLink }],
      bankInfo: {
        bankName: 'Vietcombank',
        accountNumber: secretBankAccount,
        accountHolder: secretAccountHolder,
      },
      invoiceRef: secretInvoiceRef,
      submitterName: secretSubmitterName,
      attachmentIds: [attachmentId],
    });
    expect(submitRes.status).toBe(201);
    const submitBody = await submitRes.json();
    expect(zProjectWorkOrderPublicSubmitResult.safeParse(submitBody).success).toBe(true);
    const submissionId = submitBody.submission.id as string;

    // Verify outbox_event + outbox_pending + event_payload_problem guard compliance.
    const outboxRows = await admin(async (c) => {
      const r = await c.query<{
        id: string;
        org_id: string;
        type: string;
        actor_type: string;
        actor_id: string | null;
        payload: Record<string, unknown>;
        payload_problem: string | null;
        has_pending: boolean;
      }>(
        `SELECT e.id, e.org_id, e.type, e.actor_type, e.actor_id, e.payload,
                ludy_kernel.event_payload_problem(e.type, e.payload) AS payload_problem,
                EXISTS (
                  SELECT 1 FROM ludy_kernel.outbox_pending p
                   WHERE p.org_id = e.org_id AND p.event_id = e.id
                ) AS has_pending
           FROM ludy_kernel.outbox_event e
          WHERE e.org_id = $1
            AND e.type = 'projects.work_order.submitted'
            AND e.payload->>'workOrderId' = $2
          ORDER BY e.created_at ASC`,
        [orgId, woId],
      );
      return r.rows;
    });
    expect(outboxRows).toHaveLength(1);
    const outbox = outboxRows[0]!;
    expect(outbox.org_id).toBe(orgId);
    expect(outbox.actor_type).toBe('system');
    expect(outbox.actor_id).toBeNull();
    expect(outbox.payload_problem).toBeNull();
    expect(outbox.has_pending).toBe(true);
    expect(outbox.payload).toEqual({
      projectId,
      workOrderId: woId,
      submissionId,
      roundNumber: 1,
      attachmentCount: 1,
      tainted: true,
    });

    // Verify system audit_event row.
    const auditRows = await admin(async (c) => {
      const r = await c.query<{
        org_id: string;
        actor_type: string;
        actor_id: string | null;
        command: string;
        outcome: string;
        target_type: string | null;
        target_id: string | null;
        input_sha256: string;
        detail: Record<string, unknown>;
      }>(
        `SELECT org_id, actor_type, actor_id, command, outcome, target_type, target_id, input_sha256, detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1
            AND command = 'projects.work_order.public_submit'
            AND target_id = $2
          ORDER BY occurred_at ASC`,
        [orgId, woId],
      );
      return r.rows;
    });
    expect(auditRows).toHaveLength(1);
    const audit = auditRows[0]!;
    expect(audit.org_id).toBe(orgId);
    expect(audit.actor_type).toBe('system');
    expect(audit.actor_id).toBeNull();
    expect(audit.outcome).toBe('ok');
    expect(audit.target_type).toBe('projects.project_work_order');
    expect(audit.target_id).toBe(woId);
    expect(audit.input_sha256).toBe(tokenSha256(`${woId}:${submissionId}:1:5000000.0000`));
    expect(audit.input_sha256).not.toBe(tokenHash);
    expect(audit.detail).toEqual({
      actor: 'projects.work_order_link',
      projectId,
      workOrderId: woId,
      submissionId,
      roundNumber: 1,
      claimedAmount: '5000000.0000',
      currency: 'VND',
      attachmentCount: 1,
      deliverableLinkCount: 1,
      hasBankInfo: true,
      tainted: true,
    });

    // Zero raw token, token hash, bank info, submitter name, delivery note, invoice ref, or URLs leaked.
    const serializedPayloads = JSON.stringify({ outbox: outbox.payload, audit: audit.detail, sha: audit.input_sha256 });
    for (const secret of [
      token,
      tokenHash,
      secretBankAccount,
      secretAccountHolder,
      secretSubmitterName,
      secretNote,
      secretLink,
      secretInvoiceRef,
      'Vietcombank',
    ]) {
      expect(serializedPayloads).not.toContain(secret);
    }

    // Dispatch in-app notification via worker runtime -> notifies projectOwnerMember + adminUser (work-order creator).
    const dispatched = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: outbox.id },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatched.sent).toBe(2);

    // Replay dispatch is strictly idempotent (dedupe_key per submissionId).
    const replayed = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: outbox.id },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(replayed.sent).toBe(0);

    // Check notification recipients in DB (no plainMember, no viewer, no otherOrgOwner).
    const notifRows = await admin(async (c) => {
      const r = await c.query<{ org_id: string; user_id: string; kind: string; detail: Record<string, string> }>(
        `SELECT org_id, user_id, kind, detail
           FROM ludy_kernel.notification
          WHERE kind = $1 AND detail->>'submissionId' = $2
          ORDER BY user_id`,
        [PROJECTS_WORK_ORDER_SUBMITTED, submissionId],
      );
      return r.rows;
    });
    expect(notifRows.map((r) => r.user_id).sort()).toEqual([adminUser.id, projectOwnerMember.id].sort());
    for (const row of notifRows) {
      expect(row.org_id).toBe(orgId);
      expect(row.detail).toEqual({
        projectId,
        workOrderId: woId,
        submissionId,
        roundNumber: '1',
      });
      const serializedDetail = JSON.stringify(row.detail);
      for (const secret of [token, tokenHash, secretBankAccount, secretSubmitterName, secretNote, secretLink, '5000000']) {
        expect(serializedDetail).not.toContain(secret);
      }
    }

    // kernel.notification.list resolves live project title for eligible recipient and enforces isolation.
    const pmNotifs = await rt.query<{ items: NotificationItem[] }>(
      'kernel.notification.list',
      {},
      { actor: asUser(projectOwnerMember), orgId },
    );
    const woNotif = pmNotifs.items.find((n) => n.kind === PROJECTS_WORK_ORDER_SUBMITTED && n.detail.submissionId === submissionId);
    expect(woNotif).toBeDefined();
    expect(woNotif!.subjectType).toBe('projects.project');
    expect(woNotif!.subjectId).toBe(projectId);
    expect(woNotif!.detail.title).toBe('Website Rebrand Outbox');
    expect(woNotif!.detail.roundNumber).toBe('1');

    const plainMemberNotifs = await rt.query<{ items: NotificationItem[] }>(
      'kernel.notification.list',
      {},
      { actor: asUser(plainMember), orgId },
    );
    expect(plainMemberNotifs.items.filter((n) => n.kind === PROJECTS_WORK_ORDER_SUBMITTED)).toHaveLength(0);

    const otherOrgNotifs = await rt.query<{ items: NotificationItem[] }>(
      'kernel.notification.list',
      {},
      { actor: asUser(otherOrgOwner), orgId: otherOrgId },
    );
    expect(otherOrgNotifs.items.filter((n) => n.kind === PROJECTS_WORK_ORDER_SUBMITTED)).toHaveLength(0);

    // Round 2 after request_revision emits a distinct outbox/audit/notification with roundNumber 2.
    await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.request_revision',
      {
        projectId,
        workOrderId: woId,
        decisionNote: 'Cap nhat lai banner hero',
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    const round2Res = await postWorkOrderSubmit(token, {
      claimedAmount: '5200000',
      deliveryNote: 'Da cap nhat banner hero',
    });
    expect(round2Res.status).toBe(201);
    const round2Body = await round2Res.json();
    const submission2Id = round2Body.submission.id as string;

    const round2Outbox = await admin(async (c) => {
      const r = await c.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.work_order.submitted'
            AND payload->>'submissionId' = $2`,
        [orgId, submission2Id],
      );
      return r.rows;
    });
    expect(round2Outbox).toHaveLength(1);
    expect(round2Outbox[0]!.payload.roundNumber).toBe(2);

    const dispatched2 = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: round2Outbox[0]!.id },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatched2.sent).toBe(2);
  });

  it('excludes demoted creators and falls back to active org owners/admins on private projects', async () => {
    const tempAdmin = await createPerson('temp-admin');
    const tempProjectOwner = await createPerson('temp-pm');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
          ($1, $2, 'admin'),
          ($1, $3, 'member')`,
        [orgId, tempAdmin.id, tempProjectOwner.id],
      );
    });

    const fallbackProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        {
          name: 'Private Fallback Project',
          visibility: 'private',
          budgetAmount: '10000000',
          budgetCurrency: 'VND',
          ownerUserId: tempProjectOwner.id,
          memberUserIds: [tempProjectOwner.id, plainMember.id],
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    // 1. Work order created by tempAdmin on privateProjectId (owned by projectOwnerMember).
    const wo1 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: privateProjectId,
        vendorName: 'Vendor Private 1',
        vendorKind: 'person',
        title: 'Private Task 1',
        agreedAmount: '3000000',
        currency: 'VND',
      },
      { actor: asUser(tempAdmin), orgId },
    );
    const token1 = extractToken(wo1.magicUrl);
    const sub1Res = await postWorkOrderSubmit(token1, { claimedAmount: '3000000' });
    expect(sub1Res.status).toBe(201);
    const sub1Id = ((await sub1Res.json()) as { submission: { id: string } }).submission.id;

    // Demote tempAdmin to plain member before dispatch -> must NOT receive manager notification!
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
        [orgId, tempAdmin.id],
      );
    });

    const outbox1 = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.work_order.submitted' AND payload->>'submissionId' = $2`,
        [orgId, sub1Id],
      );
      return r.rows[0]!.id;
    });
    const sent1 = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: outbox1 },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(sent1.sent).toBe(1);

    const recipients1 = await admin(async (c) => {
      const r = await c.query<{ user_id: string }>(
        `SELECT user_id FROM ludy_kernel.notification
          WHERE org_id = $1 AND kind = $2 AND detail->>'submissionId' = $3`,
        [orgId, PROJECTS_WORK_ORDER_SUBMITTED, sub1Id],
      );
      return r.rows.map((row) => row.user_id);
    });
    expect(recipients1).toEqual([projectOwnerMember.id]);

    // 2. Fallback when primary manager/creator is removed from org -> falls back to org owners/admins.
    const wo2 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId: fallbackProjectId,
        vendorName: 'Vendor Fallback',
        vendorKind: 'person',
        title: 'Fallback Task',
        agreedAmount: '2000000',
        currency: 'VND',
      },
      { actor: asUser(tempProjectOwner), orgId },
    );
    const token2 = extractToken(wo2.magicUrl);
    const sub2Res = await postWorkOrderSubmit(token2, { claimedAmount: '2000000' });
    expect(sub2Res.status).toBe(201);
    const sub2Id = ((await sub2Res.json()) as { submission: { id: string } }).submission.id;

    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [
        orgId,
        tempProjectOwner.id,
      ]);
    });

    const outbox2 = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.work_order.submitted' AND payload->>'submissionId' = $2`,
        [orgId, sub2Id],
      );
      return r.rows[0]!.id;
    });
    const sent2 = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: outbox2 },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(sent2.sent).toBe(2);

    const recipients2 = await admin(async (c) => {
      const r = await c.query<{ user_id: string }>(
        `SELECT user_id FROM ludy_kernel.notification
          WHERE org_id = $1 AND kind = $2 AND detail->>'submissionId' = $3
          ORDER BY user_id`,
        [orgId, PROJECTS_WORK_ORDER_SUBMITTED, sub2Id],
      );
      return r.rows.map((row) => row.user_id);
    });
    expect(recipients2.sort()).toEqual([owner.id, adminUser.id].sort());

    // 3. Stale dispatch after manager already requested revision returns sent: 0 (no stale notification).
    const wo3 = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Vendor Stale Dispatch',
        vendorKind: 'person',
        title: 'Stale Dispatch Task',
        agreedAmount: '1500000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const token3 = extractToken(wo3.magicUrl);
    const sub3Res = await postWorkOrderSubmit(token3, { claimedAmount: '1500000' });
    expect(sub3Res.status).toBe(201);
    const sub3Id = ((await sub3Res.json()) as { submission: { id: string } }).submission.id;

    await rt.execute<ProjectWorkOrderMutateResult>(
      'projects.work_order.request_revision',
      {
        projectId,
        workOrderId: wo3.workOrder.id,
        decisionNote: 'Manager already reviewed before worker ran',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const outbox3 = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.work_order.submitted' AND payload->>'submissionId' = $2`,
        [orgId, sub3Id],
      );
      return r.rows[0]!.id;
    });
    const sent3 = await workerRt.execute<{ sent: number }>(
      'kernel.notification.dispatch',
      { eventId: outbox3 },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    expect(sent3.sent).toBe(0);
  });

  it('emits zero spurious outbox or audit events when public submission is rejected or fails', async () => {
    const created = await rt.execute<ProjectWorkOrderCreateResult>(
      'projects.work_order.create',
      {
        projectId,
        vendorName: 'Vendor Negative Cases',
        vendorKind: 'person',
        title: 'Negative Case Work Order',
        agreedAmount: '3000000',
        currency: 'VND',
      },
      { actor: asUser(owner), orgId },
    );
    const woId = created.workOrder.id;
    const token = extractToken(created.magicUrl);

    const countEvents = async () =>
      admin(async (c) => {
        const outbox = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.outbox_event
            WHERE org_id = $1 AND type = 'projects.work_order.submitted' AND payload->>'workOrderId' = $2`,
          [orgId, woId],
        );
        const audit = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'projects.work_order.public_submit' AND target_id = $2`,
          [orgId, woId],
        );
        return { outbox: outbox.rows[0]!.n, audit: audit.rows[0]!.n };
      });

    // 1. Unknown token -> 404, 0 events.
    const unknownTok = 'A'.repeat(43);
    expect((await postWorkOrderSubmit(unknownTok, { claimedAmount: '1000' })).status).toBe(404);
    expect(await countEvents()).toEqual({ outbox: 0, audit: 0 });

    // 2. Invalid claimed amount -> 422, 0 events.
    expect((await postWorkOrderSubmit(token, { claimedAmount: '-500' })).status).toBe(422);
    expect(await countEvents()).toEqual({ outbox: 0, audit: 0 });

    // 3. Invalid attachment ID -> 422, 0 events.
    expect(
      (await postWorkOrderSubmit(token, { claimedAmount: '3000000', attachmentIds: [randomUUID()] })).status,
    ).toBe(422);
    expect(await countEvents()).toEqual({ outbox: 0, audit: 0 });

    // 4. One valid submit -> 201, exactly 1 outbox + 1 audit.
    expect((await postWorkOrderSubmit(token, { claimedAmount: '3000000' })).status).toBe(201);
    expect(await countEvents()).toEqual({ outbox: 1, audit: 1 });

    // 5. Duplicate submit while already 'submitted' -> 409, STILL exactly 1 outbox + 1 audit.
    expect((await postWorkOrderSubmit(token, { claimedAmount: '3000000' })).status).toBe(409);
    expect(await countEvents()).toEqual({ outbox: 1, audit: 1 });

    // 6. Request revision then revoke link -> submit returns 404, STILL exactly 1 outbox + 1 audit.
    await rt.execute(
      'projects.work_order.request_revision',
      { projectId, workOrderId: woId, decisionNote: 'Sua lai' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.work_order.revoke_link',
      { projectId, workOrderId: woId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await postWorkOrderSubmit(token, { claimedAmount: '3000000' })).status).toBe(404);
    expect(await countEvents()).toEqual({ outbox: 1, audit: 1 });
  });
});
