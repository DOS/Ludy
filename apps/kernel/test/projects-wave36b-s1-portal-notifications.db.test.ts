// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Projects Wave 36B Slice 1 (#11180):
// Client Portal Omnichannel Notifications, Approval-Reminder Queue & BYO Zalo ZNS Engine.
// Covers:
//  - Zero-setup default ($0 self-host parity): Email + Manual Zalo share work immediately; ZNS off by default
//  - renderPortalNotificationMail (VI/EN HTML escaping, AI-draft tainted banner, zero raw portal tokens)
//  - Email suppression (mail_suppression -> status = 'suppressed') and recipients query
//  - BYO ZNS settings: owner + fresh MFA step-up gate on enable/increase; admin/non-MFA allowed to disable or toggle sweep
//  - Proven PDPL consent: owner/admin confirm/revoke, fail-closed unproven, phone-change invalidation,
//    fail-closed cross-check between portal_zns_consent and ludy_crm.party_zns_consent
//  - Atomic monthly VND spend cap (NUMERIC/decimal.js), failed releases cap, unknown retains cap, 24h recipient cooldown (max 3)
//  - Overdue approval/change-order/doc/payment sweep (pending_approval idempotency, notifyMembers, zero external sends)
//    plus approve_send and dismiss flows
//  - Worker ZNS delivery (claim-before-send, sent/failed/consent-revoked skip) and 30m stale-claimed -> unknown sweep
//  - Non-manager money redaction, private-project visibility, cross-org RLS, org-agent read denial,
//    non-admin SQL write denial on settings/consent, template guard, worker-only SECURITY DEFINER checks
//  - Offboarding export (omitting recipient_hash & phone_hash), PDPL personal_data.erase, and ludy_kernel.org_purge
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PORTAL_NOTIFICATION_MAIL_SOURCE,
  PORTAL_NOTIFICATION_MAIL_TEMPLATE,
  type PortalMessagingSettingsGetResult,
  type PortalMessagingSettingsSetResult,
  type PortalNotificationDismissResult,
  type PortalNotificationListResult,
  type PortalNotificationRecipientsResult,
  type PortalNotificationSendResult,
  type PortalZnsConsentResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  contentGeneration,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { renderPortalNotificationMail } from '../src/portal-notification-mail.ts';
import {
  runProjectsPortalZnsDeliverJob,
  sweepProjectsPortalNotificationOverdue,
  sweepProjectsPortalZnsStale,
  type PortalZnsSendInput,
  type PortalZnsSendResult,
} from '../src/projects-portal-notify-worker.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ISSUER = 'https://issuer.wave36b-s1.test';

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

async function expectErrorCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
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

suite('Wave 36B Slice 1: Client Portal Omnichannel Notifications & BYO Zalo ZNS (#11180)', () => {
  const dbName = `ludy_test_w36b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

  type Person = { id: string; subject: string; email: string };
  let owner: Person;
  let adminUser: Person;
  let projectOwnerMember: Person;
  let plainMember: Person;
  let otherOrgOwner: Person;

  let orgId = '';
  let otherOrgId = '';
  let zaloConnId = '';

  let publicProjectId = '';
  let privateProjectId = '';
  let templateProjectId = '';
  let portalLinkId = '';
  let privatePortalLinkId = '';
  let portalTaskId = '';
  let portalUpdateId = '';
  let changeOrderId = '';
  let docRequestId = '';
  let milestoneId = '';
  let clientPartyId = '';
  let secondPartyId = '';
  let crmConsentPartyId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
    mfaAt: null,
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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

  async function appClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function createPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@wave36b.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'w36b-app-pw', ludy_worker: 'w36b-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };
    appUrl = login('ludy_app', 'w36b-app-pw');
    appPool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(appPool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'w36b-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

    const kernelCmds = [
      ...buildKernelCommands({ shippedModules: AVAILABLE_MODULES }),
      orgPurgeCommand({ store }),
    ];
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    rt = new Runtime(db, { manifests: TEST_MANIFESTS })
      .register({ commands: [...kernelCmds, ...financeCommands], queries: kernelQrys })
      .register({ commands: projectsCommands, queries: projectsQueries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: [...kernelCmds, ...financeCommands], queries: kernelQrys })
      .register({ commands: projectsCommands, queries: projectsQueries });

    owner = await createPerson('owner');
    adminUser = await createPerson('admin');
    projectOwnerMember = await createPerson('proj-owner');
    plainMember = await createPerson('plain-member');
    otherOrgOwner = await createPerson('other-owner');

    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Wave 36B')).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOrgOwner), 'Cong ty Khac 36B')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgId, adminUser.id, projectOwnerMember.id, plainMember.id],
      );
    });

    // Connect a real Zalo OA channel with sealed credentials via kernel.channel.connect.
    const sealed = broker.seal('zalo-oa-secret-token-36b', {
      orgId,
      provider: 'zalo_oa',
      externalAccountId: 'oa-portal-36b',
    });
    const connRes = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'zalo_oa',
        externalAccountId: 'oa-portal-36b',
        displayName: 'Ludy Portal OA',
        scopes: ['zns:send'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    zaloConnId = connRes.connectionId;

    // Seed parties (client with phone + email, second party, CRM-consented party).
    clientPartyId = randomUUID();
    secondPartyId = randomUUID();
    crmConsentPartyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone)
         VALUES
           ($1, $2, 'person', 'Nguyen Khach Hang', 'khachhang@client.test', '0901234567'),
           ($1, $3, 'person', 'Tran Khach Hai', 'khachhai@client.test', '0912345678'),
           ($1, $4, 'person', 'Le CRM Consent', 'crmconsent@client.test', '0987654321')`,
        [orgId, clientPartyId, secondPartyId, crmConsentPartyId],
      );
    });

    // Create org-visible project (owned by projectOwnerMember), private project (owner only), and template project.
    publicProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Portal Notify', visibility: 'org', clientPartyId },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Rieng Tu', visibility: 'private' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    templateProjectId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project (org_id, id, name, visibility, is_template, owner_user_id)
         VALUES ($1, $2, 'Mau Du An', 'org', true, $3)`,
        [orgId, templateProjectId, owner.id],
      );
    });

    // Create portal links on public & private projects.
    const pubLink = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: publicProjectId,
        label: 'Cong Chinh',
        tokenHash: sha256Hex(randomUUID()),
        allowedEmails: ['khachhang@client.test', 'suppressed@client.test'],
        showPaymentStrip: true,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    portalLinkId = pubLink.link.id;

    const privLink = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: privateProjectId,
        label: 'Cong Rieng Tu',
        tokenHash: sha256Hex(randomUUID()),
        allowedEmails: ['private@client.test'],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    privatePortalLinkId = privLink.link.id;

    // Seed deliverable (portal_task), portal_update, change_order, doc_request, and milestone for targets & overdue sweep.
    const taskId = randomUUID();
    portalTaskId = randomUUID();
    portalUpdateId = randomUUID();
    changeOrderId = randomUUID();
    docRequestId = randomUUID();
    milestoneId = randomUUID();

    await admin(async (c) => {
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type)
         VALUES ($1, $2, 'Ban giao thiet ke UI', 'human', 'user')`,
        [orgId, taskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, id, project_id, task_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, randomUUID(), publicProjectId, taskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (
           org_id, id, portal_link_id, project_id, task_id, client_title, approval_required, added_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'Nghiem thu giao dien trang chu', true, $6, $7, $7)`,
        [orgId, portalTaskId, portalLinkId, publicProjectId, taskId, owner.id, tenDaysAgo],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_update (
           org_id, id, portal_link_id, project_id, title, body_md, status, published_at, created_by
         ) VALUES ($1, $2, $3, $4, 'Cap nhat tien do tuan 1', 'Da hoan thanh 80%', 'published', now(), $5)`,
        [orgId, portalUpdateId, portalLinkId, publicProjectId, owner.id],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_change_order (
           org_id, id, project_id, seq_no, code, title, status, portal_link_id, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, 1, 'CO-001', 'Bo sung tinh nang bao cao', 'sent', $4, $5, $6, $6)`,
        [orgId, changeOrderId, publicProjectId, portalLinkId, owner.id, tenDaysAgo],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_document_request (
           org_id, id, project_id, portal_link_id, title, due_on, status, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'Giay phep kinh doanh ban scan', '2026-01-15', 'requested', $5, $6, $6)`,
        [orgId, docRequestId, publicProjectId, portalLinkId, owner.id, tenDaysAgo],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_milestone (
           org_id, id, project_id, name, sort_key, billing_status, billing_due_on, billable_amount, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, 'Dot thanh toan 1', 'a0', 'invoiced', '2026-01-20', '15000000.00', $4, $5, $5)`,
        [orgId, milestoneId, publicProjectId, owner.id, tenDaysAgo],
      );
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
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

  it('renders VI/EN portal notification mail safely with HTML escaping, tainted disclosure, and zero raw tokens', () => {
    const baseInput = {
      messageId: randomUUID(),
      publicUrl: 'https://app.ludy.test',
      inboundAddress: null,
      brand: 'Ludy',
      execute: async <T,>() => ({}) as T,
    };
    const renderedVi = renderPortalNotificationMail({
      ...baseInput,
      subject: 'Nhắc duyệt <script>alert(1)</script>',
      payload: {
        projectName: 'Dự án <b>Alpha</b>',
        portalLabel: 'Cổng chính',
        targetKind: 'deliverable_approval',
        subject: 'Nhắc duyệt <script>alert(1)</script>',
        bodyText: 'Vui lòng xem hạng mục & duyệt.\n\nCảm ơn Quý khách.',
        brandName: 'Ludy Studio',
        locale: 'vi',
        tainted: true,
      },
    });
    expect(renderedVi.html).not.toContain('<script>');
    expect(renderedVi.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(renderedVi.html).toContain('đồng nghiệp AI');
    expect(renderedVi.text).toContain('đồng nghiệp AI');
    expect(renderedVi.html).not.toContain('/portal/');

    const renderedEn = renderPortalNotificationMail({
      ...baseInput,
      subject: 'Milestone reminder',
      payload: {
        projectName: 'Project Alpha',
        portalLabel: 'Main Portal',
        targetKind: 'milestone_payment',
        subject: 'Milestone reminder',
        bodyText: 'Please review milestone invoice.',
        locale: 'en',
        tainted: false,
      },
    });
    expect(renderedEn.html).toContain('Milestone payment');
    expect(renderedEn.html).not.toContain('AI coworker');
    expect(renderedEn.text).not.toContain('AI coworker');
  });

  it('supports $0 zero-setup Email + Manual Zalo share by default, respects mail_suppression, and lists masked recipients', async () => {
    const initial = await rt.query<PortalMessagingSettingsGetResult>(
      'projects.portal.messaging_settings.get',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(initial.settings.znsEnabled).toBe(false);
    expect(initial.settings.znsUnitCostVnd).toBe('0.0000');
    expect(initial.settings.znsMonthlyCapVnd).toBe('0.0000');
    expect(initial.settings.reminderSweepEnabled).toBe(true);
    expect(initial.settings.reminderStaleDays).toBe(3);
    expect(initial.settings.canManage).toBe(true);
    expect(initial.settings.canManageZns).toBe(true);
    expect(initial.settings.zaloConnections.map((z) => z.id)).toContain(zaloConnId);

    // Email notification works out-of-the-box with ZNS disabled.
    const emailRes = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: portalTaskId,
        channel: 'email',
        recipientEmail: 'khachhang@client.test',
        subject: 'Nhắc duyệt thiết kế trang chủ',
        bodyText: 'Kính gửi Quý khách, vui lòng duyệt bản thiết kế.',
        tainted: true,
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(emailRes.queuedZns).toBe(false);
    expect(emailRes.suppressed).toBe(false);
    expect(emailRes.notification.status).toBe('queued');
    expect(emailRes.notification.costVnd).toBe('0.0000');
    expect(emailRes.notification.tainted).toBe(true);
    expect(emailRes.notification.mailMessageId).toBeTruthy();
    expect(emailRes.notification.recipientMasked).not.toContain('khachhang@client.test');
    expect(emailRes.notification.recipientMasked).toContain('@client.test');

    // Verify ludy_kernel.mail_message was queued with correct template & source and no raw portal token.
    const mailRow = await admin((c) =>
      c.query<{ template_key: string; source: string; payload: Record<string, unknown> }>(
        `SELECT template_key, source, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
        [orgId, emailRes.notification.mailMessageId],
      ),
    );
    expect(mailRow.rows[0]?.template_key).toBe(PORTAL_NOTIFICATION_MAIL_TEMPLATE);
    expect(mailRow.rows[0]?.source).toBe(PORTAL_NOTIFICATION_MAIL_SOURCE);
    expect(mailRow.rows[0]?.payload).toMatchObject({ tainted: true, targetKind: 'deliverable_approval' });

    // Effective status filter must match joined mail_message status before pagination.
    // mail_message_guard requires queued -> sending -> sent transitions.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.mail_message SET status = 'sending', attempts = 1 WHERE org_id = $1 AND id = $2`,
        [orgId, emailRes.notification.mailMessageId],
      );
      await c.query(
        `UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now() WHERE org_id = $1 AND id = $2`,
        [orgId, emailRes.notification.mailMessageId],
      );
    });
    const sentList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'sent', channel: 'email' },
      { actor: asUser(owner), orgId },
    );
    expect(sentList.items.some((n) => n.id === emailRes.notification.id && n.status === 'sent')).toBe(true);
    const queuedList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'queued', channel: 'email' },
      { actor: asUser(owner), orgId },
    );
    expect(queuedList.items.some((n) => n.id === emailRes.notification.id)).toBe(false);

    // Portal link created by a disabled account fails closed (matches public_page_org / portal_link_open).
    await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [owner.id]));
    try {
      await expectErrorCode(
        rt.execute(
          'projects.portal.notification.create_and_send',
          {
            projectId: publicProjectId,
            portalLinkId,
            targetKind: 'portal_update',
            targetId: portalUpdateId,
            channel: 'zalo_manual',
            partyId: clientPartyId,
            bodyText: 'Bi chan do nguoi tao link bi khoa tai khoan',
          },
          { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
        ),
        'PORTAL_LINK_REVOKED',
        409,
      );
    } finally {
      await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [owner.id]));
    }

    // Manual Zalo share works at $0 with zero mail rows and zero ZNS outbox events.
    const manualRes = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'zalo_manual',
        partyId: clientPartyId,
        bodyText: 'Đã gửi tin nhắn Zalo thủ công về tiến độ tuần 1.',
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(manualRes.queuedZns).toBe(false);
    expect(manualRes.notification.status).toBe('sent');
    expect(manualRes.notification.settledAt).toBeTruthy();
    expect(manualRes.notification.mailMessageId).toBeNull();
    expect(manualRes.notification.recipientMasked).toBe('***567');

    const znsEvents = await admin((c) =>
      c.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.portal.zns_queued'`,
        [orgId],
      ),
    );
    expect(Number(znsEvents.rows[0]?.cnt)).toBe(0);

    // Suppressed email produces status = 'suppressed' and records a suppressed mail_message audit row.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash('suppressed@client.test'), 'all', 'hard_bounce')
         ON CONFLICT DO NOTHING`,
        [orgId],
      ),
    );
    const suppressedRes = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'email',
        recipientEmail: 'suppressed@client.test',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(suppressedRes.suppressed).toBe(true);
    expect(suppressedRes.notification.status).toBe('suppressed');
    expect(suppressedRes.notification.mailMessageId).toBeTruthy();
    const suppressedMail = await admin((c) =>
      c.query<{ status: string }>(
        `SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
        [orgId, suppressedRes.notification.mailMessageId],
      ),
    );
    expect(suppressedMail.rows[0]?.status).toBe('suppressed');

    // Non-admin project owner cannot email arbitrary addresses OR pass an unrelated org partyId.
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'portal_update',
          targetId: portalUpdateId,
          channel: 'email',
          recipientEmail: 'unlisted-external@evil.test',
        },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_RECIPIENT_NOT_ALLOWED',
      422,
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'portal_update',
          targetId: portalUpdateId,
          channel: 'email',
          partyId: secondPartyId,
        },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_RECIPIENT_NOT_ALLOWED',
      422,
    );

    // Recipients query returns masked email & party candidates with suppression and cooldown count.
    const recipients = await rt.query<PortalNotificationRecipientsResult>(
      'projects.portal.notification.recipients',
      { projectId: publicProjectId, portalLinkId },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(recipients.znsEnabled).toBe(false);
    expect(recipients.recipients.some((r) => r.suppressed && r.kind === 'email')).toBe(true);
    expect(recipients.recipients.some((r) => r.partyId === clientPartyId && r.znsConsent?.proven === false)).toBe(true);
  });

  it('enforces owner + fresh MFA gate on BYO ZNS settings while allowing admin/non-MFA disable and sweep updates', async () => {
    // Plain member cannot modify settings.
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        { reminderStaleDays: 5 },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // Admin cannot enable ZNS even with fresh MFA.
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        {
          znsEnabled: true,
          znsChannelConnectionId: zaloConnId,
          znsDeliverableTemplateId: '310101',
          znsUnitCostVnd: '350.0000',
          znsMonthlyCapVnd: '700.0000',
        },
        { actor: asMfa(adminUser), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // Owner without fresh MFA gets STEP_UP_REQUIRED when enabling ZNS.
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        {
          znsEnabled: true,
          znsChannelConnectionId: zaloConnId,
          znsDeliverableTemplateId: '310101',
          znsUnitCostVnd: '350.0000',
          znsMonthlyCapVnd: '700.0000',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'STEP_UP_REQUIRED',
      403,
    );

    // Owner with fresh MFA must supply positive unit cost and cap.
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        {
          znsEnabled: true,
          znsChannelConnectionId: zaloConnId,
          znsDeliverableTemplateId: '310101',
          znsUnitCostVnd: '0.0000',
          znsMonthlyCapVnd: '700.0000',
        },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_UNIT_COST_REQUIRED',
      422,
    );

    // Owner with fresh MFA enables BYO Zalo ZNS (350 VND/msg, 700 VND/month cap = 2 messages).
    const enabled = await rt.execute<PortalMessagingSettingsSetResult>(
      'projects.portal.messaging_settings.set',
      {
        znsEnabled: true,
        znsChannelConnectionId: zaloConnId,
        znsDeliverableTemplateId: '310101',
        znsChangeOrderTemplateId: '310102',
        znsDocRequestTemplateId: '310103',
        znsPaymentTemplateId: '310104',
        znsUpdateTemplateId: '310105',
        znsUnitCostVnd: '350.0000',
        znsMonthlyCapVnd: '700.0000',
        reminderSweepEnabled: true,
        reminderStaleDays: 3,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(enabled.settings.znsEnabled).toBe(true);
    expect(enabled.settings.znsUnitCostVnd).toBe('350.0000');
    expect(enabled.settings.znsMonthlyCapVnd).toBe('700.0000');

    // Admin and non-MFA owner cannot lower znsUnitCostVnd (which would inflate effective monthly message volume).
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        { znsUnitCostVnd: '1.0000' },
        { actor: asMfa(adminUser), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.messaging_settings.set',
        { znsUnitCostVnd: '1.0000' },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'STEP_UP_REQUIRED',
      403,
    );

    // Admin without fresh MFA CAN disable ZNS and update reminder sweep settings.
    const disabledByAdmin = await rt.execute<PortalMessagingSettingsSetResult>(
      'projects.portal.messaging_settings.set',
      { znsEnabled: false, reminderStaleDays: 4 },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(disabledByAdmin.settings.znsEnabled).toBe(false);
    expect(disabledByAdmin.settings.reminderStaleDays).toBe(4);

    // Owner re-enables with fresh MFA for subsequent tests.
    const reenabled = await rt.execute<PortalMessagingSettingsSetResult>(
      'projects.portal.messaging_settings.set',
      { znsEnabled: true, reminderStaleDays: 3 },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(reenabled.settings.znsEnabled).toBe(true);
  });

  it('enforces proven PDPL consent, fail-closed revocation across portal & CRM ledgers, and phone-change invalidation', async () => {
    // Plain member cannot confirm or revoke ZNS consent.
    await expectErrorCode(
      rt.execute(
        'projects.portal.zns_consent.confirm',
        { partyId: clientPartyId },
        { actor: asUser(plainMember), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // ZNS send without proven consent fails closed.
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'zns',
          partyId: clientPartyId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_CONSENT_REQUIRED',
      403,
    );

    // Confirm portal consent for clientPartyId and secondPartyId.
    const confirmed = await rt.execute<PortalZnsConsentResult>(
      'projects.portal.zns_consent.confirm',
      { partyId: clientPartyId },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(confirmed.phoneLast3).toBe('567');
    expect(confirmed.revokedAt).toBeNull();

    await rt.execute<PortalZnsConsentResult>(
      'projects.portal.zns_consent.confirm',
      { partyId: secondPartyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Seed CRM proven consent for crmConsentPartyId, then verify portal revocation tombstone overrides it fail-closed.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.party_zns_consent (
           org_id, id, party_id, phone_hash, consent_version, consent_source, confirmed_by, confirmed_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid,
           ludy_kernel.mail_address_hash('zns:' || ($1::uuid)::text || ':84987654321'),
           '2026-12-crm-v1', 'manual', $4::uuid, now()
         )`,
        [orgId, randomUUID(), crmConsentPartyId, owner.id],
      ),
    );
    // Revoke in portal (creates tombstone even though no prior portal_zns_consent row existed).
    const revokedTombstone = await rt.execute<PortalZnsConsentResult>(
      'projects.portal.zns_consent.revoke',
      { partyId: crmConsentPartyId },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    expect(revokedTombstone.revokedAt).toBeTruthy();

    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'zns',
          partyId: crmConsentPartyId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_CONSENT_REVOKED',
      403,
    );

    // Changing party phone invalidates existing consent until re-confirmed.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.party SET phone = '0909998888' WHERE org_id = $1 AND id = $2`, [orgId, secondPartyId]),
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'zns',
          partyId: secondPartyId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_CONSENT_REQUIRED',
      403,
    );
    // Re-confirm with updated phone so secondPartyId is usable again.
    const reconfirmed = await rt.execute<PortalZnsConsentResult>(
      'projects.portal.zns_consent.confirm',
      { partyId: secondPartyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(reconfirmed.phoneLast3).toBe('888');
  });

  it('enforces atomic monthly VND cap, worker claim-before-send ZNS delivery, cap release on failed, cap retention on unknown, and 24h cooldown', async () => {
    // Non-admin project owner cannot send paid ZNS to another project's / unrelated org party.
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'deliverable_approval',
          targetId: portalTaskId,
          channel: 'zns',
          partyId: secondPartyId,
        },
        { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_RECIPIENT_NOT_ALLOWED',
      422,
    );

    // 1st ZNS send (350/700 VND) -> queued + emits projects.portal.zns_queued.
    const zns1 = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: portalTaskId,
        channel: 'zns',
        partyId: clientPartyId,
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(zns1.queuedZns).toBe(true);
    expect(zns1.notification.status).toBe('queued');
    expect(zns1.notification.costVnd).toBe('350.0000');
    expect(zns1.notification.pdplConsentSource).toBe('portal_manual');
    expect(zns1.notification.znsTemplateId).toBe('310101');

    const queuedEvents = await admin((c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'projects.portal.zns_queued'
         ORDER BY id DESC LIMIT 1`,
        [orgId],
      ),
    );
    expect(queuedEvents.rows[0]?.payload).toMatchObject({ notificationId: zns1.notification.id });

    // 2nd ZNS send (700/700 VND) -> queued.
    const zns2 = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'change_order',
        targetId: changeOrderId,
        channel: 'zns',
        partyId: secondPartyId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(zns2.notification.status).toBe('queued');

    // 3rd ZNS send exceeds 700 VND cap -> 429 PORTAL_ZNS_MONTHLY_CAP_REACHED.
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'doc_request',
          targetId: docRequestId,
          channel: 'zns',
          partyId: secondPartyId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_MONTHLY_CAP_REACHED',
      429,
    );

    // Worker delivers zns1 -> 'sent', verifying secret decrypted via broker and replay returns already_claimed.
    const capturedCalls: PortalZnsSendInput[] = [];
    const deliver1 = await runProjectsPortalZnsDeliverJob(
      {
        runtime: workerRt,
        broker,
        publisher: {
          sendZnsTemplate: async (req): Promise<PortalZnsSendResult> => {
            capturedCalls.push(req);
            return { kind: 'sent', msgId: 'zns-provider-001' };
          },
        },
      },
      { orgId, notificationId: zns1.notification.id },
    );
    expect(deliver1.status).toBe('sent');
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.secret).toBe('zalo-oa-secret-token-36b');
    expect(capturedCalls[0]?.phone).toBe('84901234567');
    expect(capturedCalls[0]?.templateId).toBe('310101');

    const replay1 = await runProjectsPortalZnsDeliverJob(
      {
        runtime: workerRt,
        broker,
        publisher: {
          sendZnsTemplate: async () => {
            throw new Error('must not send twice');
          },
        },
      },
      { orgId, notificationId: zns1.notification.id },
    );
    expect(replay1.status).toBe('already_claimed');

    // Worker delivers zns2 -> 'failed', releasing 350 VND back to the monthly cap.
    const deliver2 = await runProjectsPortalZnsDeliverJob(
      {
        runtime: workerRt,
        broker,
        publisher: {
          sendZnsTemplate: async () => ({ kind: 'failed', code: 'ZALO_ERR_124' }),
        },
      },
      { orgId, notificationId: zns2.notification.id },
    );
    expect(deliver2.status).toBe('failed');

    // Now a 3rd ZNS send succeeds because zns2 failed and released 350 VND!
    const zns3 = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'milestone_payment',
        targetId: milestoneId,
        channel: 'zns',
        partyId: secondPartyId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(zns3.notification.status).toBe('queued');

    // Simulate worker crash after claim -> stale sweep settles to 'unknown' (STALE_QUEUED) which RETAINS cap!
    await workerRt.execute(
      'projects.portal.notification.zns_claim',
      { notificationId: zns3.notification.id },
      { actor: { type: 'system', component: 'projects.portal.zns' }, orgId },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_notification
         SET claimed_at = now() - interval '45 minutes'
         WHERE org_id = $1 AND id = $2`,
        [orgId, zns3.notification.id],
      ),
    );
    const staleSweep = await sweepProjectsPortalZnsStale({ runtime: workerRt, workerDb });
    expect(staleSweep.settled).toBeGreaterThanOrEqual(1);

    const zns3Row = await admin((c) =>
      c.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM ludy_projects.portal_notification WHERE org_id = $1 AND id = $2`,
        [orgId, zns3.notification.id],
      ),
    );
    expect(zns3Row.rows[0]).toEqual({ status: 'unknown', error_code: 'STALE_QUEUED' });

    // Unknown retains 350 VND, so monthly spend is 700/700 and next ZNS is rejected.
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'portal_update',
          targetId: portalUpdateId,
          channel: 'zns',
          partyId: secondPartyId,
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_ZNS_MONTHLY_CAP_REACHED',
      429,
    );

    // Raise cap briefly to test worker consent-revoked-before-send fail-closed skip.
    await rt.execute(
      'projects.portal.messaging_settings.set',
      { znsMonthlyCapVnd: '2100.0000' },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const znsRevokeCheck = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'zns',
        partyId: secondPartyId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    // Revoke consent BEFORE worker picks up the job.
    await rt.execute(
      'projects.portal.zns_consent.revoke',
      { partyId: secondPartyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    let calledAfterRevoke = false;
    const revokeRun = await runProjectsPortalZnsDeliverJob(
      {
        runtime: workerRt,
        broker,
        publisher: {
          sendZnsTemplate: async () => {
            calledAfterRevoke = true;
            return { kind: 'sent', msgId: 'never' };
          },
        },
      },
      { orgId, notificationId: znsRevokeCheck.notification.id },
    );
    expect(revokeRun.status).toBe('skipped_unclaimed');
    expect(calledAfterRevoke).toBe(false);

    // Stale unclaimed 'queued' ZNS row (>30m without claim) settles to 'failed' (STALE_UNCLAIMED) and releases cap.
    await rt.execute(
      'projects.portal.zns_consent.confirm',
      { partyId: secondPartyId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const znsUnclaimedStale = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'zns',
        partyId: secondPartyId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_notification
         SET created_at = now() - interval '45 minutes',
             approved_at = now() - interval '45 minutes'
         WHERE org_id = $1 AND id = $2`,
        [orgId, znsUnclaimedStale.notification.id],
      ),
    );
    const unclaimedSweep = await sweepProjectsPortalZnsStale({ runtime: workerRt, workerDb });
    expect(unclaimedSweep.settled).toBeGreaterThanOrEqual(1);
    const znsUnclaimedRow = await admin((c) =>
      c.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM ludy_projects.portal_notification WHERE org_id = $1 AND id = $2`,
        [orgId, znsUnclaimedStale.notification.id],
      ),
    );
    expect(znsUnclaimedRow.rows[0]).toEqual({ status: 'failed', error_code: 'STALE_UNCLAIMED' });

    // 24h recipient cooldown (max 3 per project+recipient): clientPartyId already has 2 (1 zalo_manual + 1 zns sent).
    await rt.execute(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'zalo_manual',
        partyId: clientPartyId,
        bodyText: 'Tin nhan thu 3 trong 24h',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.create_and_send',
        {
          projectId: publicProjectId,
          portalLinkId,
          targetKind: 'portal_update',
          targetId: portalUpdateId,
          channel: 'zalo_manual',
          partyId: clientPartyId,
          bodyText: 'Tin nhan thu 4 bi chan cooldown',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_NOTIFICATION_COOLDOWN',
      429,
    );
  });

  it('stages idempotent pending_approval overdue reminders with zero external sends and supports approve_send & dismiss', async () => {
    const beforeMailCount = Number(
      (await admin((c) => c.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`, [orgId]))).rows[0]?.cnt,
    );
    const beforeOutboxCount = Number(
      (
        await admin((c) =>
          c.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.portal.zns_queued'`,
            [orgId],
          ),
        )
      ).rows[0]?.cnt,
    );

    // Run overdue sweep as worker.
    const firstSweep = await sweepProjectsPortalNotificationOverdue({ runtime: workerRt, workerDb });
    expect(firstSweep.failures).toBe(0);
    expect(firstSweep.created).toBe(4);
    expect(firstSweep.notified).toBeGreaterThanOrEqual(1);

    // Verify ZERO external emails or ZNS outbox events were triggered by the sweep.
    const afterMailCount = Number(
      (await admin((c) => c.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`, [orgId]))).rows[0]?.cnt,
    );
    const afterOutboxCount = Number(
      (
        await admin((c) =>
          c.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.portal.zns_queued'`,
            [orgId],
          ),
        )
      ).rows[0]?.cnt,
    );
    expect(afterMailCount).toBe(beforeMailCount);
    expect(afterOutboxCount).toBe(beforeOutboxCount);

    // Internal notifyMembers row exists for projects.portal_reminder_pending.
    const internalNotifs = await admin((c) =>
      c.query<{ kind: string }>(
        `SELECT kind FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'projects.portal_reminder_pending'`,
        [orgId],
      ),
    );
    expect(internalNotifs.rows.length).toBeGreaterThanOrEqual(1);

    // Re-running sweep is 100% idempotent (partial unique reminder_key on status = 'pending_approval').
    const secondSweep = await sweepProjectsPortalNotificationOverdue({ runtime: workerRt, workerDb });
    expect(secondSweep.created).toBe(0);

    // List pending_approval items and approve one (email to fresh address) + dismiss another.
    const pendingList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'pending_approval' },
      { actor: asUser(owner), orgId },
    );
    expect(pendingList.items.length).toBe(4);
    expect(pendingList.isManager).toBe(true);
    expect(pendingList.monthlyZnsSummary).not.toBeNull();

    const approved = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.approve_send',
      {
        projectId: publicProjectId,
        notificationId: pendingList.items[0]!.id,
        channel: 'email',
        recipientEmail: 'approved-recipient@client.test',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(approved.notification.status).toBe('queued');
    expect(approved.notification.approvedBy).toBe(owner.id);
    expect(approved.notification.approvedAt).toBeTruthy();
    expect(approved.notification.mailMessageId).toBeTruthy();

    const dismissed = await rt.execute<PortalNotificationDismissResult>(
      'projects.portal.notification.dismiss',
      {
        projectId: publicProjectId,
        notificationId: pendingList.items[1]!.id,
      },
      { actor: asUser(projectOwnerMember), orgId, idempotencyKey: randomUUID() },
    );
    expect(dismissed.notification.status).toBe('dismissed');

    // Aging the dismissed reminder's created_at past staleDays must NOT re-stage a duplicate reminder
    // because its recent settled_at suppresses re-staging for the cooldown window.
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_notification
         SET created_at = now() - interval '10 days'
         WHERE org_id = $1 AND id = $2`,
        [orgId, dismissed.notification.id],
      ),
    );
    const afterDismissSweep = await sweepProjectsPortalNotificationOverdue({ runtime: workerRt, workerDb });
    expect(afterDismissSweep.created).toBe(0);

    // Old pending_approval reminder approved for ZNS just now MUST remain 'queued' after stale ZNS sweep runs
    // (stale unclaimed check uses COALESCE(approved_at, created_at), not created_at).
    const oldPendingZnsId = pendingList.items[2]!.id;
    await admin((c) =>
      c.query(
        `UPDATE ludy_projects.portal_notification
         SET created_at = now() - interval '2 days'
         WHERE org_id = $1 AND id = $2`,
        [orgId, oldPendingZnsId],
      ),
    );
    const approvedZns = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.approve_send',
      {
        projectId: publicProjectId,
        notificationId: oldPendingZnsId,
        channel: 'zns',
        partyId: secondPartyId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(approvedZns.notification.status).toBe('queued');
    await sweepProjectsPortalZnsStale({ runtime: workerRt, workerDb });
    const afterStaleCheck = await admin((c) =>
      c.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM ludy_projects.portal_notification WHERE org_id = $1 AND id = $2`,
        [orgId, oldPendingZnsId],
      ),
    );
    expect(afterStaleCheck.rows[0]).toEqual({ status: 'queued', error_code: null });
  });

  it('enforces non-manager money redaction, private project & cross-org isolation, org-agent denial, non-admin SQL write denial, template guard, and worker-only definers', async () => {
    // Non-admin project owner can manage project notifications (sees project row costs) but NEVER sees org-wide monthlyZnsSummary.
    const projOwnerList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId },
      { actor: asUser(projectOwnerMember), orgId },
    );
    expect(projOwnerList.isManager).toBe(true);
    expect(projOwnerList.monthlyZnsSummary).toBeNull();

    // Plain member gets redacted money/ZNS fields in list & settings.
    const memberList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId },
      { actor: asUser(plainMember), orgId },
    );
    expect(memberList.isManager).toBe(false);
    expect(memberList.monthlyZnsSummary).toBeNull();
    expect(memberList.items.length).toBeGreaterThan(0);
    for (const item of memberList.items) {
      expect(item.costVnd).toBeNull();
    }

    const memberSettings = await rt.query<PortalMessagingSettingsGetResult>(
      'projects.portal.messaging_settings.get',
      {},
      { actor: asUser(plainMember), orgId },
    );
    expect(memberSettings.settings.canManage).toBe(false);
    expect(memberSettings.settings.canManageZns).toBe(false);
    expect(memberSettings.settings.znsUnitCostVnd).toBeNull();
    expect(memberSettings.settings.znsMonthlyCapVnd).toBeNull();
    expect(memberSettings.settings.monthlySpendVnd).toBeNull();
    expect(memberSettings.settings.zaloConnections).toEqual([]);

    // Plain member cannot access private project notifications or recipients (404).
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.list',
        { projectId: privateProjectId },
        { actor: asUser(plainMember), orgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );

    // Template project rejected by command (404) AND by DB trigger (PROJECT_TEMPLATE_FORBIDDEN).
    await expectErrorCode(
      rt.query(
        'projects.portal.notification.list',
        { projectId: templateProjectId },
        { actor: asUser(owner), orgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );

    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_projects.portal_notification (
             org_id, project_id, target_kind, target_id, channel, status, source,
             recipient_hash, recipient_masked, month_key, cost_vnd, tainted
           ) VALUES ($1, $2, 'portal_update', $3, 'email', 'queued', 'manual', $4, 'x***@t.test', '2026-12', 0, false)`,
          [orgId, templateProjectId, randomUUID(), 'a'.repeat(64)],
        ),
      ),
    ).rejects.toThrow(/PROJECT_TEMPLATE_FORBIDDEN/);

    // Direct SQL RLS probes:
    // 1. Real sealed org-agent context reads zero rows from all 3 tables while system context reads > 0.
    const agentInst = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await rt.execute(
      'kernel.task.create',
      { title: 'Viec cho agent kiem tra RLS portal notify', assigneePositionId: agentInst.positionId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const agentRun = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: agentInst.agentId },
      { actor: { type: 'system', component: 'wave36b-test' }, orgId },
    );
    expect(agentRun.runId).toBeTruthy();

    await workerPool.connect().then(async (c) => {
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        const sysSettings = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_projects.portal_messaging_settings');
        const sysConsent = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_projects.portal_zns_consent');
        const sysNotif = await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_projects.portal_notification');
        await c.query('ROLLBACK');
        expect(Number(sysSettings.rows[0]?.cnt)).toBeGreaterThan(0);
        expect(Number(sysConsent.rows[0]?.cnt)).toBeGreaterThan(0);
        expect(Number(sysNotif.rows[0]?.cnt)).toBeGreaterThan(0);

        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          agentInst.agentId,
          agentRun.runId,
        ]);
        const s = await c.query(`SELECT id FROM ludy_projects.portal_messaging_settings`);
        const z = await c.query(`SELECT id FROM ludy_projects.portal_zns_consent`);
        const n = await c.query(`SELECT id FROM ludy_projects.portal_notification`);
        await c.query('ROLLBACK');
        expect(s.rows).toEqual([]);
        expect(z.rows).toEqual([]);
        expect(n.rows).toEqual([]);
      } finally {
        c.release();
      }
    });

    // 2. Plain member cannot INSERT into portal_zns_consent or UPDATE portal_messaging_settings via SQL (42501 / 0 rows).
    const rlsCheckPartyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone)
         VALUES ($1, $2, 'person', 'RLS Check Party', '0907778888')`,
        [orgId, rlsCheckPartyId],
      ),
    );
    await appClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, plainMember.id, orgId);
        await expect(
          c.query(
            `INSERT INTO ludy_projects.portal_zns_consent (
               org_id, party_id, phone_hash, phone_last3, consent_version, confirmed_by
             ) VALUES ($1, $2, $3, '888', 'v1', $4)`,
            [orgId, rlsCheckPartyId, 'b'.repeat(64), plainMember.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK');
      }

      await c.query('BEGIN');
      try {
        await enterUser(c, plainMember.id, orgId);
        const upd = await c.query(
          `UPDATE ludy_projects.portal_messaging_settings SET reminder_stale_days = 10 WHERE org_id = $1`,
          [orgId],
        );
        expect(upd.rowCount).toBe(0);
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // 3. Cross-org isolation: otherOrgOwner reads zero rows from Org A.
    await appClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, otherOrgOwner.id, otherOrgId);
        const s = await c.query(`SELECT id FROM ludy_projects.portal_messaging_settings WHERE org_id = $1`, [orgId]);
        const z = await c.query(`SELECT id FROM ludy_projects.portal_zns_consent WHERE org_id = $1`, [orgId]);
        const n = await c.query(`SELECT id FROM ludy_projects.portal_notification WHERE org_id = $1`, [orgId]);
        expect(s.rows).toEqual([]);
        expect(z.rows).toEqual([]);
        expect(n.rows).toEqual([]);
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // 4. Worker-only SECURITY DEFINER helpers refuse ludy_app with 42501.
    await appClient(async (c) => {
      await expect(
        c.query(`SELECT * FROM ludy_projects.portal_reminder_due_orgs(NULL::uuid, 10)`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        c.query(`SELECT * FROM ludy_projects.portal_zns_stale_orgs(now(), NULL::uuid, 10)`),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('handles P2 review follow-ups: rejects approve_send when approval_required is disabled, maps ambiguous email status to unknown in list, and localizes default EN copy (#11281)', async () => {
    // 1. Staged deliverable reminder must be rejected by approve_send if approval_required was later turned off.
    const toggledTaskId = randomUUID();
    const toggledPortalTaskId = randomUUID();
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type)
         VALUES ($1, $2, 'Ban giao kiem tra tat duyet', 'human', 'user')`,
        [orgId, toggledTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, id, project_id, task_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, randomUUID(), publicProjectId, toggledTaskId],
      );
      await c.query(
        `INSERT INTO ludy_projects.portal_task (
           org_id, id, portal_link_id, project_id, task_id, client_title, approval_required, added_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'Duyet giao dien mobile', true, $6, $7, $7)`,
        [orgId, toggledPortalTaskId, portalLinkId, publicProjectId, toggledTaskId, owner.id, tenDaysAgo],
      );
    });

    const stagedSweep = await sweepProjectsPortalNotificationOverdue({ runtime: workerRt, workerDb });
    expect(stagedSweep.failures).toBe(0);
    expect(stagedSweep.created).toBeGreaterThanOrEqual(1);

    const stagedList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'pending_approval', targetKind: 'deliverable_approval' },
      { actor: asUser(owner), orgId },
    );
    const stagedNotif = stagedList.items.find((n) => n.targetId === toggledPortalTaskId);
    expect(stagedNotif).toBeDefined();

    // Turn off approval_required before the manager approves the staged reminder.
    await admin((c) =>
      c.query(`UPDATE ludy_projects.portal_task SET approval_required = false WHERE org_id = $1 AND id = $2`, [
        orgId,
        toggledPortalTaskId,
      ]),
    );
    await expectErrorCode(
      rt.execute(
        'projects.portal.notification.approve_send',
        {
          projectId: publicProjectId,
          notificationId: stagedNotif!.id,
          channel: 'email',
          recipientEmail: 'approval-off@client.test',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
      'PORTAL_REMINDER_ALREADY_RESOLVED',
      409,
    );
    // Verify the staged row was not transitioned out of pending_approval.
    const stagedAfter = await admin((c) =>
      c.query<{ status: string; mail_message_id: string | null }>(
        `SELECT status, mail_message_id FROM ludy_projects.portal_notification WHERE org_id = $1 AND id = $2`,
        [orgId, stagedNotif!.id],
      ),
    );
    expect(stagedAfter.rows[0]).toEqual({ status: 'pending_approval', mail_message_id: null });

    // Re-enabling approval_required allows approve_send, and locale: 'en' rebuilds swept reminder copy in English.
    await admin((c) =>
      c.query(`UPDATE ludy_projects.portal_task SET approval_required = true WHERE org_id = $1 AND id = $2`, [
        orgId,
        toggledPortalTaskId,
      ]),
    );
    const enApproved = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.approve_send',
      {
        projectId: publicProjectId,
        notificationId: stagedNotif!.id,
        channel: 'email',
        recipientEmail: 'en-approve-send@client.test',
        locale: 'en',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(enApproved.notification.status).toBe('queued');
    expect(enApproved.notification.subject).toContain('Approval requested: Duyet giao dien mobile');
    expect(enApproved.notification.subject).not.toContain('Mời duyệt hạng mục');
    expect(enApproved.notification.bodyText).toContain(
      'Deliverable "Duyet giao dien mobile" is waiting for your review and sign-off on the client portal.',
    );
    expect(enApproved.notification.bodyText).toContain('Project: Du an Portal Notify');
    expect(enApproved.notification.bodyText).not.toContain('Dự án:');

    // 2. Email notifications whose mail_message transitioned to 'ambiguous' project as 'unknown' in list (both filter and item status).
    const ambigSend = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'portal_update',
        targetId: portalUpdateId,
        channel: 'email',
        recipientEmail: 'ambiguous-status@client.test',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(ambigSend.notification.status).toBe('queued');
    expect(ambigSend.notification.mailMessageId).toBeTruthy();

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.mail_message SET status = 'sending', attempts = 1 WHERE org_id = $1 AND id = $2`,
        [orgId, ambigSend.notification.mailMessageId],
      );
      await c.query(
        `UPDATE ludy_kernel.mail_message SET status = 'ambiguous', error_code = 'WORKER_LOST' WHERE org_id = $1 AND id = $2`,
        [orgId, ambigSend.notification.mailMessageId],
      );
    });

    const unknownList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'unknown', channel: 'email' },
      { actor: asUser(owner), orgId },
    );
    expect(unknownList.items.some((n) => n.id === ambigSend.notification.id && n.status === 'unknown')).toBe(true);

    const unfilteredEmailList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, channel: 'email' },
      { actor: asUser(owner), orgId },
    );
    expect(unfilteredEmailList.items.find((n) => n.id === ambigSend.notification.id)?.status).toBe('unknown');

    const queuedEmailList = await rt.query<PortalNotificationListResult>(
      'projects.portal.notification.list',
      { projectId: publicProjectId, status: 'queued', channel: 'email' },
      { actor: asUser(owner), orgId },
    );
    expect(queuedEmailList.items.some((n) => n.id === ambigSend.notification.id)).toBe(false);

    // 3. Default subject and body localize to English when locale: 'en' is requested and custom copy is omitted.
    const enEmail = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: publicProjectId,
        portalLinkId,
        targetKind: 'deliverable_approval',
        targetId: portalTaskId,
        channel: 'email',
        recipientEmail: 'en-default@client.test',
        locale: 'en',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(enEmail.notification.subject).toContain('Approval requested:');
    expect(enEmail.notification.subject).toContain('Nghiem thu giao dien trang chu');
    expect(enEmail.notification.subject).not.toContain('Mời duyệt hạng mục');
    expect(enEmail.notification.bodyText).toContain('waiting for your review and sign-off on the client portal.');
    expect(enEmail.notification.bodyText).toContain('Project: Du an Portal Notify');
    expect(enEmail.notification.bodyText).toContain('Client portal: Cong Chinh');
    expect(enEmail.notification.bodyText).not.toContain('Dự án:');

    const enMailRow = await admin((c) =>
      c.query<{ subject: string; payload: Record<string, unknown> }>(
        `SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
        [orgId, enEmail.notification.mailMessageId],
      ),
    );
    expect(enMailRow.rows[0]?.subject).toBe(enEmail.notification.subject);
    expect(enMailRow.rows[0]?.payload).toMatchObject({
      locale: 'en',
      subject: enEmail.notification.subject,
      bodyText: enEmail.notification.bodyText,
    });

    // Manual Zalo default body also respects locale: 'en' when bodyText is omitted.
    const enPrivateUpdateId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_projects.portal_update (
           org_id, id, portal_link_id, project_id, title, body_md, status, published_at, created_by
         ) VALUES ($1, $2, $3, $4, 'Sprint 2 recap', 'Published notes', 'published', now(), $5)`,
        [orgId, enPrivateUpdateId, privatePortalLinkId, privateProjectId, owner.id],
      ),
    );
    const enManual = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: privateProjectId,
        portalLinkId: privatePortalLinkId,
        targetKind: 'portal_update',
        targetId: enPrivateUpdateId,
        channel: 'zalo_manual',
        recipientEmail: 'en-manual@client.test',
        locale: 'en',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(enManual.notification.bodyText).toContain('A new update "Sprint 2 recap" has been published on the client portal.');
    expect(enManual.notification.bodyText).toContain('Project: Du an Rieng Tu');
    expect(enManual.notification.bodyText).toContain('Client portal: Cong Rieng Tu');
    expect(enManual.notification.bodyText).not.toContain('Dự án:');
  });

  it('supports offboarding export (omitting hashes), PDPL personal_data.erase, and ludy_kernel.org_purge', async () => {
    // Create a notification carrying an identifiable PDPL email in subject/body and pending_approval for clientPartyId.
    const pdplEmail = 'pdpl-erase-36b@client.test';
    const pdplNotif = await rt.execute<PortalNotificationSendResult>(
      'projects.portal.notification.create_and_send',
      {
        projectId: privateProjectId,
        portalLinkId: privatePortalLinkId,
        targetKind: 'portal_update',
        targetId: (
          await admin(async (c) => {
            const uid = randomUUID();
            await c.query(
              `INSERT INTO ludy_projects.portal_update (
                 org_id, id, portal_link_id, project_id, title, body_md, status, published_at, created_by
               ) VALUES ($1, $2, $3, $4, 'Private Update', 'Body', 'published', now(), $5)`,
              [orgId, uid, privatePortalLinkId, privateProjectId, owner.id],
            );
            return uid;
          })
        ),
        channel: 'email',
        recipientEmail: pdplEmail,
        subject: `Nhac viec rieng cho ${pdplEmail}`,
        bodyText: `Noi dung lien he ${pdplEmail}`,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Offboarding export includes all 3 tables and omits recipient_hash and phone_hash.
    for (const [table, omitted] of [
      ['projects.portal_messaging_settings', null],
      ['projects.portal_zns_consent', 'phone_hash'],
      ['projects.portal_notification', 'recipient_hash'],
    ] as const) {
      const exported: Array<Record<string, unknown>> = [];
      await workerRt.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'org-export' }, orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) {
            exported.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      );
      expect(exported.length).toBeGreaterThan(0);
      if (omitted) {
        for (const row of exported) {
          expect(omitted in row).toBe(false);
        }
      }
    }

    // PDPL find discovers matches across portal_notification without failing on JSONB zns_params_json.
    const foundPdpl = await rt.execute<{ matches: Array<{ column: string; rowId: string | null }> }>(
      'kernel.personal_data.find',
      { value: pdplEmail },
      { actor: asUser(owner), orgId },
    );
    expect(foundPdpl.matches.some((m) => m.column.startsWith('ludy_projects.portal_notification.'))).toBe(true);

    // PDPL erasure on pdplEmail redacts notification subject, body_text, and recipient_masked.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: pdplEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const erasedEmailRow = (
      await admin((c) =>
        c.query<{ recipient_masked: string; subject: string | null; body_text: string | null }>(
          `SELECT recipient_masked, subject, body_text FROM ludy_projects.portal_notification WHERE org_id = $1 AND id = $2`,
          [orgId, pdplNotif.notification.id],
        ),
      )
    ).rows[0]!;
    expect(erasedEmailRow.recipient_masked).not.toContain('pdpl-erase-36b');
    expect(erasedEmailRow.subject ?? '').not.toContain(pdplEmail);
    expect(erasedEmailRow.body_text ?? '').not.toContain(pdplEmail);

    // PDPL erasure on clientPartyId's phone scrubs portal_zns_consent.phone_last3 = '***', sets revoked_at,
    // nulls zns_params_json, and dismisses any pending_approval rows for that party.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: '0901234567' },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const erasedConsent = (
      await admin((c) =>
        c.query<{ phone_last3: string; revoked_at: Date | null }>(
          `SELECT phone_last3, revoked_at FROM ludy_projects.portal_zns_consent WHERE org_id = $1 AND party_id = $2`,
          [orgId, clientPartyId],
        ),
      )
    ).rows[0]!;
    expect(erasedConsent.phone_last3).toBe('***');
    expect(erasedConsent.revoked_at).not.toBeNull();

    const erasedPartyNotifs = (
      await admin((c) =>
        c.query<{ status: string; zns_params_json: unknown }>(
          `SELECT status, zns_params_json FROM ludy_projects.portal_notification WHERE org_id = $1 AND party_id = $2`,
          [orgId, clientPartyId],
        ),
      )
    ).rows;
    expect(erasedPartyNotifs.length).toBeGreaterThan(0);
    for (const r of erasedPartyNotifs) {
      expect(r.status).not.toBe('pending_approval');
      expect(r.zns_params_json).toBeNull();
    }

    // org_purge deletes all 3 tables cleanly ahead of portal_link on a dedicated offboarding org.
    const purgeOwner = await createPerson('purge-owner');
    const purgeOrgId = (await createOrg(rt, asUser(purgeOwner), 'Cong ty Purge 36B')).orgId;
    const purgePartyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone)
         VALUES ($1, $2, 'person', 'Khach Purge', '0905556666')`,
        [purgeOrgId, purgePartyId],
      ),
    );
    await rt.execute(
      'projects.portal.messaging_settings.set',
      { reminderStaleDays: 5 },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.portal.zns_consent.confirm',
      { partyId: purgePartyId },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );
    const purgeProjId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Purge 36B', visibility: 'org' },
        { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const purgeLink = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      { projectId: purgeProjId, label: 'Cong Purge 36B', tokenHash: sha256Hex(randomUUID()) },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );
    const purgeUpdateId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_projects.portal_update (
           org_id, id, portal_link_id, project_id, title, body_md, status, published_at, created_by
         ) VALUES ($1, $2, $3, $4, 'Purge Update', 'Body', 'published', now(), $5)`,
        [purgeOrgId, purgeUpdateId, purgeLink.link.id, purgeProjId, purgeOwner.id],
      ),
    );
    await rt.execute(
      'projects.portal.notification.create_and_send',
      {
        projectId: purgeProjId,
        portalLinkId: purgeLink.link.id,
        targetKind: 'portal_update',
        targetId: purgeUpdateId,
        channel: 'zalo_manual',
        partyId: purgePartyId,
      },
      { actor: asUser(purgeOwner), orgId: purgeOrgId, idempotencyKey: randomUUID() },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrgId]);
      await c.query('COMMIT');
      for (const [command, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', purgeOwner.id, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            purgeOrgId,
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

    const purgeOutcome = await purgeOrg(workerRt, 30, { ref: purgeOrgId, reason: 'Wave 36B purge test' });
    expect(purgeOutcome.kind).toBe('purged');

    for (const tbl of [
      'ludy_projects.portal_notification',
      'ludy_projects.portal_zns_consent',
      'ludy_projects.portal_messaging_settings',
    ]) {
      const rem = await admin((c) => c.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl} WHERE org_id = $1`, [purgeOrgId]));
      expect(Number(rem.rows[0]?.cnt)).toBe(0);
    }
  });
});
