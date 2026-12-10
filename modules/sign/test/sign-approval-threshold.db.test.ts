// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 42 (#7965, Refs #3318, #3319):
// Deterministic VND monetary threshold pre-send owner/director approval rules:
//   - Settings persistence, RBAC, and validation on ludy_sign.reminder_settings
//   - 409 SIGN_APPROVAL_THRESHOLD_REQUIRED when threshold met without owner/admin approval
//   - 409 SIGN_APPROVAL_THRESHOLD_REQUIRED when approved only by a regular member
//   - Send succeeds once owner or admin approves
//   - Post-approval edit to ludy_sign.envelope_installment invalidates approval hash and blocks send
//   - Send succeeds without approval when threshold is disabled or contractValueVnd < thresholdVnd
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  SignEnvelopeApprovalStateResult,
  SignReminderSettingsGetResult,
  SignReminderSettingsSaveResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 42 VND monetary threshold pre-send approval on PostgreSQL 17 (#7965)', () => {
  const dbName = `ludy_test_sign_threshold_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let adminA = '';
  let member1A = '';
  let member2A = '';
  let viewerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-threshold-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function createReadyEnvelope(actorUserId: string, tag: string) {
    const file = await ingestPdf(actorUserId, orgA, tag);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: `Hop dong ${tag}`, routingMode: 'sequential', sourceFileId: file.fileId },
      { actor: asUser(actorUserId), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: `Hop dong ${tag} gia tri thu nghiem.` }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        deliveryMode: 'email',
        name: 'Khach Hang A',
        email: `signer-${tag}@example.test`,
      },
      { actor: asUser(actorUserId), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId: orgA },
    );
    return created.envelopeId;
  }

  async function setOrgThreshold(enabled: boolean, thresholdVnd: string | null) {
    return runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: false,
        firstReminderDays: 3,
        repeatEveryDays: 3,
        maxReminders: 3,
        approvalThresholdEnabled: enabled,
        approvalThresholdVnd: thresholdVnd,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    adminPool = createPool(ADMIN!, { max: 2 });
    await adminPool.query(`CREATE DATABASE "${dbName}"`);

    const dbUrl = new URL(base.toString());
    dbUrl.pathname = `/${dbName}`;
    adminUrl = dbUrl.toString();

    await migrate(adminUrl, MIGRATIONS);
    await setRolePasswords(adminUrl, {
      app: 'ludy_app_pw',
      worker: 'ludy_worker_pw',
    });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'ludy_app_pw';
    appPool = createPool(appUrl.toString(), { max: 5 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'ludy_worker_pw';
    workerPool = createPool(workerUrl.toString(), { max: 4 });

    const makeRuntime = (pool: Pool) => {
      const rt = new Runtime(createDb(pool), {
        modules: [kernelManifest, signManifest],
        commands: [...kernelCommands, ...signCommands],
        queries: [...kernelQueries, ...signQueries],
      });
      return rt;
    };
    runtime = makeRuntime(appPool);
    workerRuntime = makeRuntime(workerPool);

    const db = createDb(adminPool);
    const adminDbPool = createPool(adminUrl, { max: 2 });
    try {
      const targetDb = createDb(adminDbPool);
      const ownerId = await upsertIdentity(targetDb, {
        provider: 'supabase',
        subject: 'sign-threshold-owner',
        email: 'owner-threshold@example.test',
        name: 'Owner Threshold',
      });
      ownerA = ownerId.id;
      const adminId = await upsertIdentity(targetDb, {
        provider: 'supabase',
        subject: 'sign-threshold-admin',
        email: 'admin-threshold@example.test',
        name: 'Admin Threshold',
      });
      adminA = adminId.id;
      const member1Id = await upsertIdentity(targetDb, {
        provider: 'supabase',
        subject: 'sign-threshold-member1',
        email: 'member1-threshold@example.test',
        name: 'Member One',
      });
      member1A = member1Id.id;
      const member2Id = await upsertIdentity(targetDb, {
        provider: 'supabase',
        subject: 'sign-threshold-member2',
        email: 'member2-threshold@example.test',
        name: 'Member Two',
      });
      member2A = member2Id.id;
      const viewerId = await upsertIdentity(targetDb, {
        provider: 'supabase',
        subject: 'sign-threshold-viewer',
        email: 'viewer-threshold@example.test',
        name: 'Viewer Threshold',
      });
      viewerA = viewerId.id;

      const createdOrg = await createOrg(targetDb, {
        slug: 'sign-threshold-org',
        name: 'Sign Threshold Co',
        ownerUserId: ownerA,
      });
      orgA = createdOrg.orgId;

      await targetDb
        .insertInto('ludy_kernel.tenant_member')
        .values([
          { org_id: orgA, user_id: adminA, role: 'admin' },
          { org_id: orgA, user_id: member1A, role: 'member' },
          { org_id: orgA, user_id: member2A, role: 'member' },
          { org_id: orgA, user_id: viewerA, role: 'viewer' },
        ])
        .execute();
    } finally {
      void db;
      await adminDbPool.end();
    }
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (adminPool) {
      await adminPool.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await adminPool.end();
    }
  });

  it('persists approvalThresholdEnabled and approvalThresholdVnd with RBAC and positive VND validation', async () => {
    const initial = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(initial.settings.approvalThresholdEnabled).toBe(false);
    expect(initial.settings.approvalThresholdVnd).toBeNull();

    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          approvalThresholdEnabled: true,
          approvalThresholdVnd: '50000000',
        },
        { actor: asUser(member1A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          approvalThresholdEnabled: true,
          approvalThresholdVnd: null,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          approvalThresholdEnabled: true,
          approvalThresholdVnd: '0',
        },
        { actor: asUser(adminA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });

    const saved = await setOrgThreshold(true, '50000000');
    expect(saved.settings.approvalThresholdEnabled).toBe(true);
    expect(saved.settings.approvalThresholdVnd).toBe('50000000');

    // Preserves threshold fields when omitted in subsequent reminder cadence saves.
    const preserved = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: true,
        firstReminderDays: 2,
        repeatEveryDays: 4,
        maxReminders: 3,
      },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(preserved.settings.approvalThresholdEnabled).toBe(true);
    expect(preserved.settings.approvalThresholdVnd).toBe('50000000');
  });

  it('blocks send with 409 SIGN_APPROVAL_THRESHOLD_REQUIRED without owner/admin approval and when approved only by a member', async () => {
    await setOrgThreshold(true, '50000000');
    const envelopeId = await createReadyEnvelope(member1A, 'over-threshold-member-only');

    await runtime.execute(
      'sign.installment.replace',
      { envelopeId, preset: '50_50', totalAmount: '60000000' },
      { actor: asUser(member1A), orgId: orgA },
    );

    const stateBefore = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(stateBefore.thresholdRequired).toBe(true);
    expect(stateBefore.thresholdVnd).toBe('50000000');
    expect(stateBefore.contractValueVnd).toBe('60000000');
    expect(stateBefore.ownerAdminApproved).toBe(false);

    // 1) Sending without any approval is blocked with 409 SIGN_APPROVAL_THRESHOLD_REQUIRED.
    await expect(
      runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(member1A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_THRESHOLD_REQUIRED', status: 409 });

    // 2) Approving only with a regular member still blocks send with 409 SIGN_APPROVAL_THRESHOLD_REQUIRED.
    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId,
        approvalMode: 'sequential',
        approvers: [{ userId: member2A, stepOrder: 1 }],
      },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId, decision: 'approved', note: 'Member checked' },
      { actor: asUser(member2A), orgId: orgA },
    );

    const stateAfterMember = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(stateAfterMember.approvalStatus).toBe('approved');
    expect(stateAfterMember.thresholdRequired).toBe(true);
    expect(stateAfterMember.ownerAdminApproved).toBe(false);

    await expect(
      runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(member1A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_THRESHOLD_REQUIRED', status: 409 });
  });

  it('allows send once owner/admin approves, and invalidates approval if installments are tampered post-approval', async () => {
    await setOrgThreshold(true, '50000000');

    // Envelope 1: owner approves -> installment edited post-approval -> send blocked with 409 SIGN_APPROVAL_STALE.
    const envTamper = await createReadyEnvelope(member1A, 'tamper-installments');
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: envTamper, preset: '50_50', totalAmount: '80000000' },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId: envTamper,
        approvalMode: 'sequential',
        approvers: [{ userId: ownerA, stepOrder: 1 }],
      },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId: envTamper },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId: envTamper, decision: 'approved', note: 'Director approved' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const approvedState = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId: envTamper },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(approvedState.thresholdRequired).toBe(true);
    expect(approvedState.ownerAdminApproved).toBe(true);
    expect(approvedState.contentChangedSinceApproval).toBe(false);

    // Post-approval edit to installment amounts invalidates content hash.
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: envTamper, preset: '50_50', totalAmount: '120000000' },
      { actor: asUser(member1A), orgId: orgA },
    );

    const staleState = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId: envTamper },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(staleState.contentChangedSinceApproval).toBe(true);
    expect(staleState.ownerAdminApproved).toBe(false);
    expect(staleState.contractValueVnd).toBe('120000000');

    await expect(
      runtime.execute('sign.envelope.send', { envelopeId: envTamper }, { actor: asUser(member1A), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_STALE', status: 409 });

    // Envelope 2: admin approves -> no post-approval edits -> send succeeds!
    const envOk = await createReadyEnvelope(member1A, 'admin-approved-ok');
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: envOk, preset: '50_50', totalAmount: '50000000' },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.configure',
      {
        envelopeId: envOk,
        approvalMode: 'sequential',
        approvers: [{ userId: adminA, stepOrder: 1 }],
      },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId: envOk },
      { actor: asUser(member1A), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId: envOk, decision: 'approved', note: 'Admin approved' },
      { actor: asUser(adminA), orgId: orgA },
    );

    const sent = await runtime.execute<{ status: string }>(
      'sign.envelope.send',
      { envelopeId: envOk },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(sent.status).toBe('sent');
  });

  it('allows send without approval when contractValueVnd is below threshold or threshold is disabled', async () => {
    await setOrgThreshold(true, '50000000');

    // Below threshold: 49,999,999 VND < 50,000,000 VND -> succeeds without approval.
    const envBelow = await createReadyEnvelope(member1A, 'below-threshold');
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: envBelow, preset: '50_50', totalAmount: '49999999' },
      { actor: asUser(member1A), orgId: orgA },
    );
    const stateBelow = await runtime.query<SignEnvelopeApprovalStateResult>(
      'sign.envelope.approval.list',
      { envelopeId: envBelow },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(stateBelow.thresholdRequired).toBe(false);
    expect(stateBelow.contractValueVnd).toBe('49999999');

    const sentBelow = await runtime.execute<{ status: string }>(
      'sign.envelope.send',
      { envelopeId: envBelow },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(sentBelow.status).toBe('sent');

    // Threshold disabled: 200,000,000 VND -> succeeds without approval.
    await setOrgThreshold(false, '50000000');
    const envDisabled = await createReadyEnvelope(member1A, 'threshold-disabled');
    await runtime.execute(
      'sign.installment.replace',
      { envelopeId: envDisabled, preset: '50_50', totalAmount: '200000000' },
      { actor: asUser(member1A), orgId: orgA },
    );
    const sentDisabled = await runtime.execute<{ status: string }>(
      'sign.envelope.send',
      { envelopeId: envDisabled },
      { actor: asUser(member1A), orgId: orgA },
    );
    expect(sentDisabled.status).toBe('sent');
  });
});
