// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 11B-a (#6592, Refs #3318):
//   - Org default signing expiry (defaultExpiryDays 1..30 or null), autoRemindBeforeExpiryDefault, and zaloRemindEnabled
//   - Defaults inheritance across sign.envelope.create, sign.envelope.create_followup, sign.template.instantiate, and sign.bulk.create
//   - Explicit expiresAt: null override of org default expiry
//   - Active envelope sign.envelope.extend_expiry (addDays, expiresAt, null, autoRemindBeforeExpiry, RBAC, version check,
//     30-day cap, expired-envelope block, pre_expiry_reminded_at reset, envelope_guard & signer_guard SQL tamper checks, hash chain verify)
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
  SignEnvelopeExtendExpiryResult,
  SignReminderSettingsGetResult,
  SignReminderSettingsResetResult,
  SignReminderSettingsSaveResult,
  zSignEnvelopeDetail,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

suite('eSign Slice 11B-a default expiry, Zalo preference & active envelope extend_expiry (#6592)', () => {
  const dbName = `ludy_test_sign_11ba_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let member2A = '';
  let viewerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });
  const asAgent = (agentId: string) => ({
    type: 'agent' as const,
    agentId,
    runId: '01900000-0000-7000-8000-000000000099',
  });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-11ba-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createActiveEnvelope(opts: {
    actorUserId: string;
    orgId: string;
    title: string;
    expiresAt?: string | null;
    signerEmail: string;
  }) {
    const file = await ingestPdf(opts.actorUserId, opts.orgId, opts.title.replace(/\s+/g, '-'));
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: opts.title,
        routingMode: 'parallel',
        sourceFileId: file.fileId,
        ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      },
      { actor: asUser(opts.actorUserId), orgId: opts.orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: env.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: `Doc ${opts.title}` }],
      },
      { actor: asSystem('sign-worker'), orgId: opts.orgId },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: env.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Counterparty',
        name: 'Signer One',
        email: opts.signerEmail,
        deliveryMode: 'email',
      },
      { actor: asUser(opts.actorUserId), orgId: opts.orgId },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: env.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.15,
            yNorm: 0.65,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(opts.actorUserId), orgId: opts.orgId },
    );
    await runtime.execute(
      'sign.envelope.send',
      { envelopeId: env.envelopeId },
      { actor: asUser(opts.actorUserId), orgId: opts.orgId },
    );
    return { envelopeId: env.envelopeId, signerId: signer.signerId };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's11ba-app-pw', ludy_worker: 's11ba-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's11ba-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's11ba-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's11ba', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's11ba', subject: 'adminA', email: 'admina@example.com', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 's11ba', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    member2A = await upsertIdentity(appDb, { issuer: 's11ba', subject: 'member2A', email: 'member2a@example.com', name: 'Member 2A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's11ba', subject: 'viewerA', email: 'viewera@example.com', name: 'Viewer A' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Expiry A')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'member'),
              ($1::uuid, $5::uuid, 'viewer')`,
      [orgA, adminA, memberA, member2A, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  }, 60_000);

  it('persists defaultExpiryDays, autoRemindBeforeExpiryDefault, and zaloRemindEnabled with RBAC and validation', async () => {
    const initial = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(initial.configured).toBe(false);
    expect(initial.settings.defaultExpiryDays).toBeNull();
    expect(initial.settings.autoRemindBeforeExpiryDefault).toBe(true);
    expect(initial.settings.zaloRemindEnabled).toBe(true);

    // Out-of-range defaultExpiryDays rejected (0 and 31).
    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          defaultExpiryDays: 0,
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
          defaultExpiryDays: 31,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // Member, viewer, and agent denied on save.
    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        {
          autoRemindEnabled: false,
          firstReminderDays: 3,
          repeatEveryDays: 3,
          maxReminders: 3,
          defaultExpiryDays: 7,
        },
        { actor: asUser(memberA), orgId: orgA },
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
          defaultExpiryDays: 7,
        },
        { actor: asUser(viewerA), orgId: orgA },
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
          defaultExpiryDays: 7,
        },
        { actor: asAgent('01900000-0000-7000-8000-000000000088'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Admin saves valid defaults.
    const saved = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: false,
        firstReminderDays: 3,
        repeatEveryDays: 3,
        maxReminders: 3,
        defaultExpiryDays: 14,
        autoRemindBeforeExpiryDefault: false,
        zaloRemindEnabled: false,
      },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(saved.settings.defaultExpiryDays).toBe(14);
    expect(saved.settings.autoRemindBeforeExpiryDefault).toBe(false);
    expect(saved.settings.zaloRemindEnabled).toBe(false);

    // Omitting optional fields on update preserves existing values (backward-compatible for older callers).
    const savedOmitted = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: false,
        firstReminderDays: 3,
        repeatEveryDays: 3,
        maxReminders: 3,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(savedOmitted.settings.defaultExpiryDays).toBe(14);
    expect(savedOmitted.settings.autoRemindBeforeExpiryDefault).toBe(false);
    expect(savedOmitted.settings.zaloRemindEnabled).toBe(false);

    // Explicit null clears defaultExpiryDays and explicit booleans update preferences.
    const savedCleared = await runtime.execute<SignReminderSettingsSaveResult>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: false,
        firstReminderDays: 3,
        repeatEveryDays: 3,
        maxReminders: 3,
        defaultExpiryDays: null,
        autoRemindBeforeExpiryDefault: true,
        zaloRemindEnabled: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(savedCleared.settings.defaultExpiryDays).toBeNull();
    expect(savedCleared.settings.autoRemindBeforeExpiryDefault).toBe(true);
    expect(savedCleared.settings.zaloRemindEnabled).toBe(true);

    // Reset restores defaults.
    const reset = await runtime.execute<SignReminderSettingsResetResult>(
      'sign.reminder_settings.reset',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(reset.removed).toBe(true);
    expect(reset.settings.defaultExpiryDays).toBeNull();
    expect(reset.settings.autoRemindBeforeExpiryDefault).toBe(true);
    expect(reset.settings.zaloRemindEnabled).toBe(true);
  });

  it('inherits defaultExpiryDays and autoRemindBeforeExpiryDefault across create, followup, template.instantiate, and bulk.create', async () => {
    await runtime.execute(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: true,
        firstReminderDays: 2,
        repeatEveryDays: 5,
        maxReminders: 4,
        defaultReminderNote: 'Default org note',
        defaultExpiryDays: 10,
        autoRemindBeforeExpiryDefault: false,
        zaloRemindEnabled: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const beforeCreate = Date.now();

    // 1) sign.envelope.create inherits org defaultExpiryDays=10 and autoRemindBeforeExpiryDefault=false.
    const pdf1 = await ingestPdf(memberA, orgA, 'inherit-create');
    const env1 = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Inherit Create', routingMode: 'parallel', sourceFileId: pdf1.fileId },
      { actor: asUser(memberA), orgId: orgA },
    );
    const detail1 = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: env1.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(detail1.envelope.expiresAt).not.toBeNull();
    const diff1 = new Date(detail1.envelope.expiresAt!).getTime() - beforeCreate;
    expect(diff1).toBeGreaterThan(9.5 * DAY_MS);
    expect(diff1).toBeLessThan(10.5 * DAY_MS);
    expect(detail1.envelope.autoRemindBeforeExpiry).toBe(false);

    // Explicit expiresAt: null overrides org defaultExpiryDays.
    const env1NoExp = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Explicit Null Expiry',
        routingMode: 'parallel',
        sourceFileId: pdf1.fileId,
        expiresAt: null,
        autoRemindBeforeExpiry: true,
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    const detail1NoExp = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: env1NoExp.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(detail1NoExp.envelope.expiresAt).toBeNull();
    expect(detail1NoExp.envelope.autoRemindBeforeExpiry).toBe(true);

    // 2) sign.envelope.create_followup inherits defaultExpiryDays, autoRemindBeforeExpiryDefault, and cadence defaults.
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'completed', completed_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, env1.envelopeId],
    );
    const pdfFollowup = await ingestPdf(memberA, orgA, 'inherit-followup');
    const followup = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: env1.envelopeId,
        relationshipKind: 'renewal',
        title: 'Inherit Followup',
        sourceFileId: pdfFollowup.fileId,
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    const detailFollowup = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: followup.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(detailFollowup.envelope.expiresAt).not.toBeNull();
    expect(detailFollowup.envelope.autoRemindBeforeExpiry).toBe(false);
    expect(detailFollowup.envelope.autoRemindCadenceEnabled).toBe(true);
    expect(detailFollowup.envelope.reminderFirstDays).toBe(2);

    // 3) sign.template.instantiate inherits org defaultExpiryDays when template has no expires_in_hours.
    const tplPdf = await ingestPdf(ownerA, orgA, 'inherit-tpl');
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Template Expiry Inherit', routingMode: 'parallel', sourceFileId: tplPdf.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const rolesRes = await runtime.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          {
            roleKey: 'customer',
            signerRole: 'signer',
            roleLabel: 'Customer',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          {
            roleKey: rolesRes.roles[0]!.roleKey,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.15,
            yNorm: 0.65,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const inst = await runtime.execute<{ envelopeId: string }>(
      'sign.template.instantiate',
      {
        templateId: tpl.templateId,
        recipients: [{ roleKey: 'customer', name: 'Inst Signer', email: 'inst@example.com' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const detailInst = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: inst.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detailInst.envelope.expiresAt).not.toBeNull();
    expect(detailInst.envelope.autoRemindBeforeExpiry).toBe(false);

    // Explicit expiresAt: null on template.instantiate overrides org default.
    const instNoExp = await runtime.execute<{ envelopeId: string }>(
      'sign.template.instantiate',
      {
        templateId: tpl.templateId,
        expiresAt: null,
        recipients: [{ roleKey: 'customer', name: 'Inst NoExp', email: 'inst-noexp@example.com' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const detailInstNoExp = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: instNoExp.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detailInstNoExp.envelope.expiresAt).toBeNull();

    // 4) sign.bulk.create -> sign.bulk.process_recipient inherits defaultExpiryDays and autoRemindBeforeExpiryDefault.
    const bulk = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        title: 'Bulk Expiry Inherit',
        targetRoleKey: 'customer',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Bulk Rec 1', email: 'bulk-rec1@example.com' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const recRow = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.bulk_send_recipient WHERE org_id = $1::uuid AND bulk_send_id = $2::uuid`,
      [orgA, bulk.bulkSendId],
    );
    const processed = await workerRuntime.execute<{ envelopeId: string | null }>(
      'sign.bulk.process_recipient',
      { bulkSendId: bulk.bulkSendId, recipientId: recRow.rows[0]!.id },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(processed.envelopeId).not.toBeNull();
    const detailBulk = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: processed.envelopeId! },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detailBulk.envelope.expiresAt).not.toBeNull();
    expect(detailBulk.envelope.autoRemindBeforeExpiry).toBe(false);

    // Disable org settings for subsequent tests.
    await runtime.execute('sign.reminder_settings.reset', {}, { actor: asUser(ownerA), orgId: orgA });
  });

  it('supports sign.envelope.extend_expiry with RBAC, 30d cap, pre-expiry reset, guard protection, and valid hash chain', async () => {
    const initialExp = new Date(Date.now() + 12 * HOUR_MS).toISOString();
    const { envelopeId, signerId } = await createActiveEnvelope({
      actorUserId: memberA,
      orgId: orgA,
      title: 'Extend Expiry Envelope',
      expiresAt: initialExp,
      signerEmail: 'extend-signer@example.com',
    });

    // Simulate system having already sent pre-expiry reminder.
    await adminReplica(
      `UPDATE ludy_sign.signer SET pre_expiry_reminded_at = now() - interval '1 hour' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signerId],
    );

    // Other member, viewer, and agent cannot extend expiry.
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 5 },
        { actor: asUser(member2A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 5 },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 5 },
        { actor: asAgent('01900000-0000-7000-8000-000000000088'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Validation errors: both expiresAt and addDays, neither, >30 days, or wrong expectedVersion.
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 3, expiresAt: new Date(Date.now() + 5 * DAY_MS).toISOString() },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      runtime.execute('sign.envelope.extend_expiry', { envelopeId }, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, expiresAt: new Date(Date.now() + 31 * DAY_MS).toISOString() },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 5, expectedVersion: 999 },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'SIGN_VERSION_CONFLICT' });

    // Creator extends within 24h (+12h -> +20h) -> still clears pre_expiry_reminded_at when expiry moves forward.
    const within24hExp = new Date(new Date(initialExp).getTime() + 8 * HOUR_MS).toISOString();
    const extWithin24h = await runtime.execute<SignEnvelopeExtendExpiryResult>(
      'sign.envelope.extend_expiry',
      { envelopeId, expiresAt: within24hExp },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(extWithin24h.previousExpiresAt).toBe(initialExp);
    expect(extWithin24h.expiresAt).toBe(within24hExp);
    const signerAfterWithin24h = await adminPool!.query<{ pre_expiry_reminded_at: Date | null }>(
      `SELECT pre_expiry_reminded_at FROM ludy_sign.signer WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signerId],
    );
    expect(signerAfterWithin24h.rows[0]?.pre_expiry_reminded_at).toBeNull();

    // Re-set pre_expiry_reminded_at and verify addDays (+5d) also clears it.
    await adminReplica(
      `UPDATE ludy_sign.signer SET pre_expiry_reminded_at = now() - interval '30 minutes' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signerId],
    );

    // Creator extends by +5 days -> clears pre_expiry_reminded_at.
    const ext1 = await runtime.execute<SignEnvelopeExtendExpiryResult>(
      'sign.envelope.extend_expiry',
      { envelopeId, addDays: 5 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(ext1.previousExpiresAt).toBe(within24hExp);
    expect(ext1.expiresAt).not.toBeNull();
    expect(new Date(ext1.expiresAt!).getTime() - new Date(within24hExp).getTime()).toBe(5 * DAY_MS);

    const signerAfterExt1 = await adminPool!.query<{ pre_expiry_reminded_at: Date | null }>(
      `SELECT pre_expiry_reminded_at FROM ludy_sign.signer WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signerId],
    );
    expect(signerAfterExt1.rows[0]?.pre_expiry_reminded_at).toBeNull();

    // Admin sets explicit expiresAt and toggles autoRemindBeforeExpiry to false.
    const explicitExp = new Date(Date.now() + 10 * DAY_MS).toISOString();
    const ext2 = await runtime.execute<SignEnvelopeExtendExpiryResult>(
      'sign.envelope.extend_expiry',
      { envelopeId, expiresAt: explicitExp, autoRemindBeforeExpiry: false, expectedVersion: ext1.version },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(ext2.expiresAt).toBe(explicitExp);
    expect(ext2.autoRemindBeforeExpiry).toBe(false);
    expect(ext2.version).toBe(ext1.version + 1);

    // Owner clears expiresAt to null.
    const ext3 = await runtime.execute<SignEnvelopeExtendExpiryResult>(
      'sign.envelope.extend_expiry',
      { envelopeId, expiresAt: null },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ext3.expiresAt).toBeNull();

    // Direct SQL guard tests via appPool with enter_user_context.
    const key = process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '';
    const member2Client = await appPool!.connect();
    try {
      await member2Client.query('BEGIN');
      const tok = mintContextToken(key, {
        userId: member2A,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await member2Client.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await expect(
        member2Client.query(
          `UPDATE ludy_sign.envelope SET expires_at = now() + interval '5 days' WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, envelopeId],
        ),
      ).rejects.toThrow(/SIGN_FORBIDDEN/);
      await member2Client.query('ROLLBACK');
    } finally {
      member2Client.release();
    }

    // Direct SQL signer_guard blocks setting non-null pre_expiry_reminded_at or changing auto_reminder_count.
    const ownerClient = await appPool!.connect();
    try {
      await ownerClient.query('BEGIN');
      const tok = mintContextToken(key, {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await ownerClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await ownerClient.query('SAVEPOINT sp_pre_expiry_non_null');
      await expect(
        ownerClient.query(
          `UPDATE ludy_sign.signer SET pre_expiry_reminded_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, signerId],
        ),
      ).rejects.toThrow(/SIGNER_SYSTEM_ONLY/);
      await ownerClient.query('ROLLBACK TO SAVEPOINT sp_pre_expiry_non_null');

      await ownerClient.query('SAVEPOINT sp_auto_reminder_count');
      await expect(
        ownerClient.query(
          `UPDATE ludy_sign.signer SET auto_reminder_count = 2 WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, signerId],
        ),
      ).rejects.toThrow(/SIGNER_SYSTEM_ONLY/);
      await ownerClient.query('ROLLBACK TO SAVEPOINT sp_auto_reminder_count');

      await ownerClient.query('SAVEPOINT sp_expiry_over_30d');
      await expect(
        ownerClient.query(
          `UPDATE ludy_sign.envelope SET expires_at = now() + interval '35 days' WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, envelopeId],
        ),
      ).rejects.toThrow(/SIGN_INVALID_EXPIRY/);
      await ownerClient.query('ROLLBACK TO SAVEPOINT sp_expiry_over_30d');
      await ownerClient.query('ROLLBACK');
    } finally {
      ownerClient.release();
    }

    // Already-expired envelope cannot be extended via command or direct SQL.
    await adminReplica(
      `UPDATE ludy_sign.envelope SET expires_at = now() - interval '1 hour' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envelopeId],
    );
    await expect(
      runtime.execute(
        'sign.envelope.extend_expiry',
        { envelopeId, addDays: 5 },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'SIGN_ENVELOPE_EXPIRED' });

    const expiredClient = await appPool!.connect();
    try {
      await expiredClient.query('BEGIN');
      const tok = mintContextToken(key, {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await expiredClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await expect(
        expiredClient.query(
          `UPDATE ludy_sign.envelope SET expires_at = now() + interval '5 days' WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, envelopeId],
        ),
      ).rejects.toThrow(/SIGN_ENVELOPE_EXPIRED/);
      await expiredClient.query('ROLLBACK');
    } finally {
      expiredClient.release();
    }

    // Signing event hash chain remains valid after extend_expiry events.
    const verified = await runtime.query<{ valid: boolean; eventChain: { valid: boolean; count: number } }>(
      'sign.envelope.verify',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(verified.valid).toBe(true);
    expect(verified.eventChain.valid).toBe(true);
    expect(verified.eventChain.count).toBeGreaterThanOrEqual(5);
  });
});
