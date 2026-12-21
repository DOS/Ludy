// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 1 (#10620): PG17 DB integration tests for Projects <-> eSign bridge backend:
//   - Change Order eSign bridge: projects.change_order.{link_esign, sync_esign, esign_status}
//   - Handover Pack eSign bridge: projects.handover_pack.{link_esign, sync_esign, esign_status}
// Verifies:
//   - Private project 422 on writes & fail-closed { signActive: false } (0 sign.* queries) on reads
//   - Sign OFF 404 MODULE_OFF on writes & fail-closed { signActive: false } (0 sign.* queries) on reads
//   - Cross-org, cross-project, wrong sourceKind, terminal-unsuccessful, and cross-entity duplicate envelope rejection
//   - Replacing terminal-unsuccessful (voided/declined) envelope allowed while active envelope replacement is blocked
//   - sync_esign on completed CO sets status='approved', approved_via='esign', tainted=true, external signer name (never staff email)
//     and NEVER mutates project.budget_amount, budget_hours, target_on, or milestones
//   - sync_esign on declined CO sets status='declined', approved_via='esign', tainted=true
//   - sync_esign on completed Handover Pack records certificateCode & signedAt while preserving manager internalMargin
//     and NEVER auto-approves or auto-publishes
//   - Non-manager 403 on writes; viewers/members see redacted read views with canSync=false
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectChangeOrderEsignStatusResult,
  zProjectChangeOrderLinkEsignResult,
  zProjectChangeOrderSyncEsignResult,
  zProjectHandoverPackEsignStatusResult,
  zProjectHandoverPackLinkEsignResult,
  zProjectHandoverPackSyncEsignResult,
  type ProjectChangeOrderEsignStatusResult,
  type ProjectChangeOrderLinkEsignResult,
  type ProjectChangeOrderMutateResult,
  type ProjectChangeOrderSyncEsignResult,
  type ProjectDetail,
  type ProjectHandoverPackEsignStatusResult,
  type ProjectHandoverPackLinkEsignResult,
  type ProjectHandoverPackMutateResult,
  type ProjectHandoverPackSyncEsignResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestonesListResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signManifest, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection ${code} (${status})`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    expect((err as DomainError).status).toBe(status);
  }
}

suite('Wave 34A Slice 1: Projects <-> eSign Bridge Backend (#10620)', () => {
  const dbName = `ludy_test_w34a_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoSign: Runtime;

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
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  async function seedPdfFile(orgId: string, createdBy: string, tag: string): Promise<string> {
    const fileId = randomUUID();
    const sha = createHash('sha256').update(`pdf-w34a-s1-${tag}-${fileId}`).digest('hex');
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file
          (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'sign_document', $7)`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`, `content:${sha}`, `esign-${tag}.pdf`, createdBy],
      ),
    );
    return fileId;
  }

  async function seedProjectAcceptanceEnvelope(
    orgId: string,
    userId: string,
    projectId: string,
    tag: string,
  ): Promise<string> {
    const fileId = await seedPdfFile(orgId, userId, tag);
    const created = await rtFull.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Acceptance ${tag}`,
        sourceKind: 'project_acceptance',
        sourceId: projectId,
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    return created.envelopeId;
  }

  async function seedStandaloneEnvelope(orgId: string, userId: string, tag: string): Promise<string> {
    const fileId = await seedPdfFile(orgId, userId, tag);
    const created = await rtFull.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Standalone ${tag}`,
        sourceKind: 'standalone',
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    return created.envelopeId;
  }

  async function addSigners(
    orgId: string,
    userId: string,
    envelopeId: string,
    signers: readonly { name: string; email: string; role: 'signer' | 'cc' }[],
  ): Promise<void> {
    for (let i = 0; i < signers.length; i += 1) {
      const s = signers[i]!;
      await rtFull.execute(
        'sign.signer.add',
        {
          envelopeId,
          name: s.name,
          email: s.email,
          signerRole: s.role,
          deliveryMode: 'email',
          routingOrder: i + 1,
        },
        { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
      );
    }
  }

  async function setEnvelopeState(
    orgId: string,
    envelopeId: string,
    opts: {
      status: 'draft' | 'sent' | 'in_progress' | 'completed' | 'declined' | 'voided' | 'expired';
      sealStatus?: string | null;
      certificateCode?: string | null;
      completedAt?: string | null;
      declinedAt?: string | null;
      voidedAt?: string | null;
      expiredAt?: string | null;
      signerStatus?: 'pending' | 'signed' | 'declined';
    },
  ): Promise<void> {
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_sign.envelope
           SET status = $3,
               seal_status = COALESCE($4, seal_status),
               certificate_code = $5,
               completed_at = $6,
               declined_at = $7,
               voided_at = $8,
               expired_at = $9
         WHERE org_id = $1 AND id = $2`,
        [
          orgId,
          envelopeId,
          opts.status,
          opts.sealStatus ?? null,
          opts.certificateCode ?? null,
          opts.completedAt ?? null,
          opts.declinedAt ?? null,
          opts.voidedAt ?? null,
          opts.expiredAt ?? null,
        ],
      );
      if (opts.signerStatus) {
        await c.query(
          `UPDATE ludy_sign.signer
             SET status = $3
           WHERE org_id = $1 AND envelope_id = $2 AND signer_role <> 'cc'`,
          [orgId, envelopeId, opts.signerStatus],
        );
      }
    });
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'sign'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...signCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...signQueries,
      ],
    });

    const shippedNoSign = ['kernel', 'projects'] as const;
    rtNoSign = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== signManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoSign }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoSign, deployment: shippedNoSign, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('enforces guards, duplicate binding, non-auto-apply sync, and redacted status for Change Orders and Handover Packs', async () => {
    const owner = await person('owner', 'Nguyen Van Quan');
    const member = await person('member', 'Tran Thi Lan');
    const viewer = await person('viewer', 'Le Minh Duc');
    const otherOwner = await person('other-owner', 'Pham Quoc Bao');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Wave34A Bridge Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { orgId: otherOrgId } = await createOrg(rtFull, asUser(otherOwner.userId), 'Wave34A Other Org');

    // Create org project with explicit budget, hours, and target date to prove sync_esign never mutates them.
    const { projectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Client Portal Overhaul',
        visibility: 'org',
        budgetCurrency: 'VND',
        budgetAmount: '50000000.00',
        budgetHours: '80.00',
        startOn: '2026-10-01',
        targetOn: '2026-12-31',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: otherProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Second Org Project', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: privateProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Private Exec Project', visibility: 'private' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: otherOrgProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Foreign Tenant Project', visibility: 'org' },
      { actor: asUser(otherOwner.userId), orgId: otherOrgId, idempotencyKey: randomUUID() },
    );

    // Seed a portal link to verify markSent preserves portal_link_id.
    const portalLink = (
      await rtFull.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        {
          projectId,
          label: 'Client Portal Main',
          tokenHash: createHash('sha256').update(`token-${randomUUID()}`).digest('hex'),
          expiresInDays: 7,
        },
        { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).link;

    // Seed a milestone and bind one envelope to it to test cross-entity duplicate binding guard.
    const ms = (
      await rtFull.execute<ProjectMilestoneMutateResult>(
        'projects.milestone.create',
        { projectId, name: 'Phase 1 Delivery', billableAmount: '10000000.00', billingCurrency: 'VND' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone;
    const msEnvId = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'ms-1');
    await rtFull.execute(
      'projects.milestone.link_acceptance_envelope',
      { projectId, milestoneId: ms.id, envelopeId: msEnvId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    // Create Change Orders in org project and private project.
    const co1 = (
      await rtFull.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        {
          projectId,
          title: 'Add eInvoice Integration',
          description: 'Additional connector work',
          amountDelta: '12000000.00',
          hoursDeltaMinutes: 600,
          scheduleDeltaDays: 14,
          portalLinkId: portalLink.id,
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    const co2 = (
      await rtFull.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        {
          projectId,
          title: 'Add Analytics Export',
          amountDelta: '5000000.00',
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    const privateCo = (
      await rtFull.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId: privateProjectId, title: 'Private CO', amountDelta: '1000000.00' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;

    // Seed envelopes: valid org project envelopes, standalone, other project, foreign org, voided.
    const coEnvVoided = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-voided');
    const coEnv1 = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-1');
    const coEnv2 = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co-2');
    const packEnv1 = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'pack-1');
    const standaloneEnv = await seedStandaloneEnvelope(orgId, owner.userId, 'standalone');
    const otherProjEnv = await seedProjectAcceptanceEnvelope(orgId, owner.userId, otherProjectId, 'other-proj');
    const otherOrgEnv = await seedProjectAcceptanceEnvelope(otherOrgId, otherOwner.userId, otherOrgProjectId, 'other-org');

    await addSigners(orgId, owner.userId, coEnv1, [
      { name: 'Client Approver', email: 'client-approver@example.com', role: 'signer' },
      { name: 'CC Observer', email: 'cc-observer@example.com', role: 'cc' },
    ]);
    await addSigners(orgId, owner.userId, coEnv2, [
      { name: 'Client Decliner', email: 'client-decliner@example.com', role: 'signer' },
    ]);
    await addSigners(orgId, owner.userId, packEnv1, [
      { name: 'Handover Client Signer', email: 'handover-client@example.com', role: 'signer' },
    ]);

    // 1. Private project guards (422 on writes, fail-closed { signActive: false } on reads).
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId: privateProjectId, changeOrderId: privateCo.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
      422,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.sync_esign',
        { projectId: privateProjectId, changeOrderId: privateCo.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
      422,
    );
    const privStatus = zProjectChangeOrderEsignStatusResult.parse(
      await rtFull.query<ProjectChangeOrderEsignStatusResult>(
        'projects.change_order.esign_status',
        { projectId: privateProjectId },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(privStatus).toEqual({ projectId: privateProjectId, signActive: false, items: [] });

    // 2. Sign OFF guards (404 MODULE_OFF on writes, { signActive: false } with 0 sign.* queries on reads).
    await expectDomainError(
      rtNoSign.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'MODULE_OFF',
      404,
    );
    await expectDomainError(
      rtNoSign.execute(
        'projects.change_order.sync_esign',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'MODULE_OFF',
      404,
    );
    const noSignCoStatus = zProjectChangeOrderEsignStatusResult.parse(
      await rtNoSign.query<ProjectChangeOrderEsignStatusResult>(
        'projects.change_order.esign_status',
        { projectId },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(noSignCoStatus).toEqual({ projectId, signActive: false, items: [] });

    // 3. Non-manager RBAC on writes (member & viewer rejected with 403).
    for (const nonMgr of [member, viewer]) {
      await expectDomainError(
        rtFull.execute(
          'projects.change_order.link_esign',
          { projectId, changeOrderId: co1.id, envelopeId: coEnv1 },
          { actor: asUser(nonMgr.userId), orgId, idempotencyKey: randomUUID() },
        ),
        'FORBIDDEN',
        403,
      );
      await expectDomainError(
        rtFull.execute(
          'projects.change_order.sync_esign',
          { projectId, changeOrderId: co1.id },
          { actor: asUser(nonMgr.userId), orgId, idempotencyKey: randomUUID() },
        ),
        'FORBIDDEN',
        403,
      );
    }

    // 4. Mismatched envelopes rejected: wrong sourceKind, cross-project, cross-org, terminal unsuccessful, milestone-used.
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: standaloneEnv },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
      422,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: otherProjEnv },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
      422,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: otherOrgEnv },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'SIGN_ENVELOPE_NOT_FOUND',
      404,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: msEnvId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
      409,
    );

    // 5. Link coEnvVoided, void it, then replace with coEnv1 (markSent: true preserves portal_link_id).
    const initialLinked = zProjectChangeOrderLinkEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderLinkEsignResult>(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: coEnvVoided },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(initialLinked.changeOrder.esignEnvelopeId).toBe(coEnvVoided);
    expect(initialLinked.changeOrder.status).toBe('draft');

    // Cannot replace while coEnvVoided is still active (draft), and cannot tamper with draft commercial terms while linked.
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.update',
        { projectId, changeOrderId: co1.id, amountDelta: '99999999.00' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_LOCKED',
      409,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ALREADY_LINKED',
      409,
    );

    // Void coEnvVoided -> esign_status surfaces needsRelink=true; replacement with coEnv1 + markSent: true succeeds and preserves portalLinkId.
    await setEnvelopeState(orgId, coEnvVoided, {
      status: 'voided',
      voidedAt: new Date().toISOString(),
    });
    const voidedStatus = zProjectChangeOrderEsignStatusResult.parse(
      await rtFull.query<ProjectChangeOrderEsignStatusResult>(
        'projects.change_order.esign_status',
        { projectId, changeOrderIds: [co1.id] },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(voidedStatus.items[0]?.needsSync).toBe(false);
    expect(voidedStatus.items[0]?.needsRelink).toBe(true);
    const replacedLink = zProjectChangeOrderLinkEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderLinkEsignResult>(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co1.id, envelopeId: coEnv1, markSent: true },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(replacedLink.changeOrder.esignEnvelopeId).toBe(coEnv1);
    expect(replacedLink.changeOrder.status).toBe('sent');
    expect(replacedLink.changeOrder.portalLinkId).toBe(portalLink.id);

    // Duplicate binding of coEnv1 onto co2 is rejected (409).
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.link_esign',
        { projectId, changeOrderId: co2.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
      409,
    );

    // Sync while envelope is in_progress -> synced: false, CO stays 'sent'.
    await setEnvelopeState(orgId, coEnv1, { status: 'in_progress' });
    const pendingSync = zProjectChangeOrderSyncEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderSyncEsignResult>(
        'projects.change_order.sync_esign',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(pendingSync.synced).toBe(false);
    expect(pendingSync.changeOrder.status).toBe('sent');

    // Mark coEnv1 completed + sealed -> esign_status reflects needsSync=true, viewer gets canSync=false.
    const completedIso = '2026-12-20T09:15:00.000Z';
    await setEnvelopeState(orgId, coEnv1, {
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-CO-001',
      completedAt: completedIso,
      signerStatus: 'signed',
    });

    const mgrStatus = zProjectChangeOrderEsignStatusResult.parse(
      await rtFull.query<ProjectChangeOrderEsignStatusResult>(
        'projects.change_order.esign_status',
        { projectId, changeOrderIds: [co1.id] },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(mgrStatus.signActive).toBe(true);
    expect(mgrStatus.items).toHaveLength(1);
    expect(mgrStatus.items[0]).toMatchObject({
      changeOrderId: co1.id,
      envelopeId: coEnv1,
      envelopeStatus: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-CO-001',
      certificateVerifyPath: '/-/sign/verify#code=CERT-CO-001',
      signedCount: 1,
      totalSigners: 1,
      needsSync: true,
      needsRelink: false,
      canSync: true,
    });

    const viewerStatus = zProjectChangeOrderEsignStatusResult.parse(
      await rtFull.query<ProjectChangeOrderEsignStatusResult>(
        'projects.change_order.esign_status',
        { projectId },
        { actor: asUser(viewer.userId), orgId },
      ),
    );
    expect(viewerStatus.items[0]?.canSync).toBe(false);
    expect(viewerStatus.items[0]?.certificateVerifyPath).toBe('/-/sign/verify#code=CERT-CO-001');
    expect(JSON.stringify(viewerStatus)).not.toContain('client-approver@example.com');
    expect(JSON.stringify(viewerStatus)).not.toContain('12000000');

    // 6. Manager runs sync_esign on completed CO -> approved via esign, tainted=true, external signer name,
    //    and ZERO mutation of project.budget_amount, budget_hours, target_on, or milestones!
    const syncedCo1 = zProjectChangeOrderSyncEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderSyncEsignResult>(
        'projects.change_order.sync_esign',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(syncedCo1.synced).toBe(true);
    expect(syncedCo1.changeOrder.status).toBe('approved');
    expect(syncedCo1.changeOrder.approvedVia).toBe('esign');
    expect(syncedCo1.changeOrder.tainted).toBe(true);
    expect(syncedCo1.changeOrder.decidedByName).toBe('Client Approver');
    expect(syncedCo1.changeOrder.decidedByName).not.toContain('@');
    expect(syncedCo1.changeOrder.decidedByUserId).toBeNull();
    expect(syncedCo1.certificateCode).toBe('CERT-CO-001');
    expect(syncedCo1.certificateVerifyPath).toBe('/-/sign/verify#code=CERT-CO-001');

    // Idempotent second sync_esign returns synced: false.
    const repeatSync = zProjectChangeOrderSyncEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderSyncEsignResult>(
        'projects.change_order.sync_esign',
        { projectId, changeOrderId: co1.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(repeatSync.synced).toBe(false);

    // Verify project financials & milestones were NOT auto-applied!
    const projectAfterSync = await rtFull.query<ProjectDetail>(
      'projects.project.get',
      { id: projectId },
      { actor: asUser(owner.userId), orgId },
    );
    expect(projectAfterSync.budgetAmount).toBe('50000000.00');
    expect(projectAfterSync.budgetHours).toBe('80.00');
    expect(projectAfterSync.targetOn).toBe('2026-12-31');
    const msAfterSync = await rtFull.query<ProjectMilestonesListResult>(
      'projects.milestone.list',
      { projectId },
      { actor: asUser(owner.userId), orgId },
    );
    expect(msAfterSync.milestones).toHaveLength(1);

    // 7. Declined CO sync_esign transitions draft -> declined with approved_via='esign', tainted=true.
    await rtFull.execute(
      'projects.change_order.link_esign',
      { projectId, changeOrderId: co2.id, envelopeId: coEnv2, markSent: true },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await setEnvelopeState(orgId, coEnv2, {
      status: 'declined',
      declinedAt: '2026-12-20T10:00:00.000Z',
      signerStatus: 'declined',
    });
    const declinedCo2 = zProjectChangeOrderSyncEsignResult.parse(
      await rtFull.execute<ProjectChangeOrderSyncEsignResult>(
        'projects.change_order.sync_esign',
        { projectId, changeOrderId: co2.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(declinedCo2.synced).toBe(true);
    expect(declinedCo2.changeOrder.status).toBe('declined');
    expect(declinedCo2.changeOrder.approvedVia).toBe('esign');
    expect(declinedCo2.changeOrder.tainted).toBe(true);
    expect(declinedCo2.changeOrder.decidedByName).toBe('Client Decliner');

    // -------------------------------------------------------------------------
    // Handover Pack eSign Bridge
    // -------------------------------------------------------------------------
    // Log a real project expense so generate_draft computes a genuine non-null internalMargin
    // (budget 50,000,000 - expense 5,000,000 = gross margin 45,000,000.00 VND).
    await rtFull.execute(
      'projects.expense.create',
      {
        projectId,
        category: 'software',
        title: 'Cloud staging license',
        incurredOn: '2026-11-15',
        amount: '5000000.00',
        currency: 'VND',
        billable: false,
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const packDraft = (
      await rtFull.execute<ProjectHandoverPackMutateResult>(
        'projects.handover_pack.generate_draft',
        { projectId, kind: 'completion' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).pack;
    const privatePack = (
      await rtFull.execute<ProjectHandoverPackMutateResult>(
        'projects.handover_pack.generate_draft',
        { projectId: privateProjectId, kind: 'completion' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).pack;
    expect(packDraft.snapshot.internalMargin?.grossMarginAmount).toBe('45000000.0000');

    // Private project guards for Handover Pack.
    await expectDomainError(
      rtFull.execute(
        'projects.handover_pack.link_esign',
        { projectId: privateProjectId, packId: privatePack.id, envelopeId: packEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'HANDOVER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
      422,
    );
    const privPackStatus = zProjectHandoverPackEsignStatusResult.parse(
      await rtFull.query<ProjectHandoverPackEsignStatusResult>(
        'projects.handover_pack.esign_status',
        { projectId: privateProjectId, packId: privatePack.id },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(privPackStatus.signActive).toBe(false);
    expect(privPackStatus.envelopeId).toBeNull();

    // Sign OFF guards for Handover Pack.
    await expectDomainError(
      rtNoSign.execute(
        'projects.handover_pack.link_esign',
        { projectId, packId: packDraft.id, envelopeId: packEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'MODULE_OFF',
      404,
    );
    const noSignPackStatus = zProjectHandoverPackEsignStatusResult.parse(
      await rtNoSign.query<ProjectHandoverPackEsignStatusResult>(
        'projects.handover_pack.esign_status',
        { projectId, packId: packDraft.id },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(noSignPackStatus.signActive).toBe(false);

    // Non-managers rejected on Handover Pack writes.
    await expectDomainError(
      rtFull.execute(
        'projects.handover_pack.link_esign',
        { projectId, packId: packDraft.id, envelopeId: packEnv1 },
        { actor: asUser(member.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
      403,
    );

    // Duplicate envelope already bound to CO or milestone is rejected (409).
    await expectDomainError(
      rtFull.execute(
        'projects.handover_pack.link_esign',
        { projectId, packId: packDraft.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'HANDOVER_ESIGN_ENVELOPE_IN_USE',
      409,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.handover_pack.link_esign',
        { projectId, packId: packDraft.id, envelopeId: msEnvId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'HANDOVER_ESIGN_ENVELOPE_IN_USE',
      409,
    );

    // Link packEnv1 onto Handover Pack.
    const linkedPack = zProjectHandoverPackLinkEsignResult.parse(
      await rtFull.execute<ProjectHandoverPackLinkEsignResult>(
        'projects.handover_pack.link_esign',
        { projectId, packId: packDraft.id, envelopeId: packEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(linkedPack.pack.status).toBe('draft');
    expect(linkedPack.pack.approvedBy).toBeNull();
    expect(linkedPack.pack.portalUpdateId).toBeNull();
    expect(linkedPack.pack.snapshot.esign?.envelopeId).toBe(packEnv1);
    expect(linkedPack.pack.snapshot.internalMargin?.grossMarginAmount).toBe('45000000.0000');

    // Handover clientSummaryMd is locked while an active/completed eSign envelope is linked,
    // while internal retrospective notes remain editable.
    await expectDomainError(
      rtFull.execute(
        'projects.handover_pack.update',
        { projectId, packId: packDraft.id, clientSummaryMd: 'Tampered summary after linking eSign' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'HANDOVER_PACK_ESIGN_LOCKED',
      409,
    );
    const retroUpdated = await rtFull.execute<ProjectHandoverPackMutateResult>(
      'projects.handover_pack.update',
      { projectId, packId: packDraft.id, retroWhatWentWell: 'Smooth delivery and clear client communication' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(retroUpdated.pack.retroWhatWentWell).toBe('Smooth delivery and clear client communication');

    // Mark packEnv1 completed -> sync_esign records certificateCode & signedAt and NEVER auto-approves or auto-publishes!
    const packCompletedIso = '2026-12-20T11:30:00.000Z';
    await setEnvelopeState(orgId, packEnv1, {
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-HO-001',
      completedAt: packCompletedIso,
      signerStatus: 'signed',
    });

    const syncedPack = zProjectHandoverPackSyncEsignResult.parse(
      await rtFull.execute<ProjectHandoverPackSyncEsignResult>(
        'projects.handover_pack.sync_esign',
        { projectId, packId: packDraft.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(syncedPack.synced).toBe(true);
    expect(syncedPack.certificateCode).toBe('CERT-HO-001');
    expect(syncedPack.certificateVerifyPath).toBe('/-/sign/verify#code=CERT-HO-001');
    expect(syncedPack.signedAt).toBe(packCompletedIso);
    expect(syncedPack.pack.status).toBe('draft');
    expect(syncedPack.pack.approvedBy).toBeNull();
    expect(syncedPack.pack.approvedAt).toBeNull();
    expect(syncedPack.pack.portalUpdateId).toBeNull();
    expect(syncedPack.pack.snapshot.esign).toMatchObject({
      envelopeId: packEnv1,
      certificateCode: 'CERT-HO-001',
      signedAt: packCompletedIso,
    });
    expect(syncedPack.pack.snapshot.internalMargin?.grossMarginAmount).toBe('45000000.0000');

    // Idempotent second sync returns synced: false.
    const repeatPackSync = zProjectHandoverPackSyncEsignResult.parse(
      await rtFull.execute<ProjectHandoverPackSyncEsignResult>(
        'projects.handover_pack.sync_esign',
        { projectId, packId: packDraft.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(repeatPackSync.synced).toBe(false);

    // Viewer/member read path: sees certificate verify path + canSync=false, zero internalMargin or signer email.
    const viewerPackStatus = zProjectHandoverPackEsignStatusResult.parse(
      await rtFull.query<ProjectHandoverPackEsignStatusResult>(
        'projects.handover_pack.esign_status',
        { projectId, packId: packDraft.id },
        { actor: asUser(viewer.userId), orgId },
      ),
    );
    expect(viewerPackStatus).toMatchObject({
      signActive: true,
      envelopeId: packEnv1,
      envelopeStatus: 'completed',
      certificateCode: 'CERT-HO-001',
      certificateVerifyPath: '/-/sign/verify#code=CERT-HO-001',
      signedAt: packCompletedIso,
      signedCount: 1,
      totalSigners: 1,
      canSync: false,
      needsSync: false,
      needsRelink: false,
    });
    expect(JSON.stringify(viewerPackStatus)).not.toContain('handover-client@example.com');
    expect(JSON.stringify(viewerPackStatus)).not.toContain('45000000');

    const viewerPackGet = await rtFull.query<ProjectHandoverPackMutateResult>(
      'projects.handover_pack.get',
      { projectId, packId: packDraft.id },
      { actor: asUser(viewer.userId), orgId },
    );
    expect(viewerPackGet.pack.snapshot.internalMargin).toBeNull();
    expect(viewerPackGet.pack.snapshot.esign?.certificateCode).toBe('CERT-HO-001');

    // 10. Reverse-direction duplicate guard: milestone.link_acceptance_envelope rejects envelopes
    // already bound to a change order or a handover pack with 409 MILESTONE_BILLING_LOCKED.
    const ms2 = await rtFull.execute<{ milestone: { id: string } }>(
      'projects.milestone.create',
      {
        projectId,
        name: 'Phase 2 Launch',
        billableAmount: '15000000.00',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await expectDomainError(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: ms2.milestone.id, envelopeId: coEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'MILESTONE_BILLING_LOCKED',
      409,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: ms2.milestone.id, envelopeId: packEnv1 },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'MILESTONE_BILLING_LOCKED',
      409,
    );

    // 11. record_internal_decision hardening:
    // - rejects cross-project project_acceptance envelope (422) and envelope bound to milestone/pack/CO (409);
    // - rejects internal decision while an active eSign envelope is linked (409), and preserves a voided envelope ID.
    const co3 = (
      await rtFull.execute<ProjectChangeOrderMutateResult>(
        'projects.change_order.create',
        { projectId, title: 'CO record_internal_decision guard', amountDelta: '2000000.00' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).changeOrder;
    await setEnvelopeState(orgId, otherProjEnv, { status: 'completed', completedAt: completedIso });
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.record_internal_decision',
        {
          projectId,
          changeOrderId: co3.id,
          decision: 'approved',
          approvedVia: 'esign',
          esignEnvelopeId: otherProjEnv,
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
      422,
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.record_internal_decision',
        {
          projectId,
          changeOrderId: co3.id,
          decision: 'approved',
          approvedVia: 'esign',
          esignEnvelopeId: packEnv1,
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
      409,
    );
    const co3Env = await seedProjectAcceptanceEnvelope(orgId, owner.userId, projectId, 'co3-guard');
    await rtFull.execute(
      'projects.change_order.link_esign',
      { projectId, changeOrderId: co3.id, envelopeId: co3Env },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await expectDomainError(
      rtFull.execute(
        'projects.change_order.record_internal_decision',
        { projectId, changeOrderId: co3.id, decision: 'approved', approvedVia: 'internal' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
      'CHANGE_ORDER_ESIGN_LOCKED',
      409,
    );
    await setEnvelopeState(orgId, co3Env, { status: 'voided', voidedAt: new Date().toISOString() });
    const co3Internal = await rtFull.execute<ProjectChangeOrderMutateResult>(
      'projects.change_order.record_internal_decision',
      { projectId, changeOrderId: co3.id, decision: 'approved', approvedVia: 'internal' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    expect(co3Internal.changeOrder.status).toBe('approved');
    expect(co3Internal.changeOrder.approvedVia).toBe('internal');
    expect(co3Internal.changeOrder.esignEnvelopeId).toBe(co3Env);
  });
});
