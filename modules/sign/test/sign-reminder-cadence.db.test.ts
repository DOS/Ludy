// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 11a (#6519, Refs #3318):
//   - Zero-setup default + RBAC + RLS + member_vy exclusion + audit log privacy for sign.reminder_settings.{get,save,reset}
//   - Org reminder defaults inherited on sign.envelope.create, sign.template.instantiate, and sign.bulk.create when enabled
//   - sign.envelope.reminder_schedule_set on draft/sent/in_progress + envelope_guard enforcement
//   - Manual sign.envelope.remind custom subject & message + 5m rate limit + audit privacy
//   - cadence_remind_due_orgs + sign.envelope.cadence_remind_sweep (first/repeat/max, sequential, 12h cooldown, 15m view grace, mail_suppression) + signer_guard
//   - sign.today sign.envelopeStalledAfterReminders item + hr_contract confidentiality
//   - PERSONAL_DATA_COLUMNS coverage + ludy_kernel.org_purge deletion
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PERSONAL_DATA_COLUMNS,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignReminderSettingsGetResult, TodayItem, zSignEnvelopeDetail } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import {
  SIGN_CADENCE_REMIND_MAIL_SOURCE,
  SIGN_REMIND_MAIL_SOURCE,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

suite('eSign Slice 11a auto-reminder cadence, sweep, custom remind & Today stalled alerts (#6519)', () => {
  const dbName = `ludy_test_sign_11a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let member2A = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-11a-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createInspectedEnvelope(opts: {
    actorUserId: string;
    orgId: string;
    title: string;
    routingMode?: 'parallel' | 'sequential';
    sourceKind?: 'standalone' | 'hr_contract';
    sourceId?: string;
    signers: Array<{
      routingOrder?: number;
      signerRole?: 'signer' | 'approver' | 'cc';
      roleLabel: string;
      name: string;
      email: string;
    }>;
    send?: boolean;
  }) {
    const file = await ingestPdf(opts.actorUserId, opts.orgId, opts.title.replace(/\s+/g, '-'));
    const env = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: opts.title,
        routingMode: opts.routingMode ?? 'parallel',
        sourceKind: opts.sourceKind ?? 'standalone',
        ...(opts.sourceId ? { sourceId: opts.sourceId } : {}),
        sourceFileId: file.fileId,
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
        pages: [{ page: 1, text: `Document ${opts.title}` }],
      },
      { actor: asSystem('sign-worker'), orgId: opts.orgId },
    );
    const signerIds: string[] = [];
    const fields: Array<{
      signerId: string;
      fieldType: 'signature';
      pageNumber: number;
      xNorm: number;
      yNorm: number;
      wNorm: number;
      hNorm: number;
      required: boolean;
    }> = [];
    for (let i = 0; i < opts.signers.length; i += 1) {
      const s = opts.signers[i]!;
      const added = await runtime.execute<{ signerId: string }>(
        'sign.signer.add',
        {
          envelopeId: env.envelopeId,
          routingOrder: s.routingOrder ?? i + 1,
          signerRole: s.signerRole ?? 'signer',
          roleLabel: s.roleLabel,
          name: s.name,
          email: s.email,
          deliveryMode: 'email',
        },
        { actor: asUser(opts.actorUserId), orgId: opts.orgId },
      );
      signerIds.push(added.signerId);
      if ((s.signerRole ?? 'signer') === 'signer') {
        fields.push({
          signerId: added.signerId,
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.15,
          yNorm: 0.65 - i * 0.12,
          wNorm: 0.25,
          hNorm: 0.08,
          required: true,
        });
      }
    }
    if (fields.length > 0) {
      await runtime.execute(
        'sign.field.set',
        { envelopeId: env.envelopeId, fields },
        { actor: asUser(opts.actorUserId), orgId: opts.orgId },
      );
    }
    if (opts.send !== false) {
      await runtime.execute(
        'sign.envelope.send',
        { envelopeId: env.envelopeId },
        { actor: asUser(opts.actorUserId), orgId: opts.orgId },
      );
    }
    return { envelopeId: env.envelopeId, signerIds };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's11a-app-pw', ludy_worker: 's11a-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's11a-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 's11a-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's11a', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's11a', subject: 'adminA', email: 'admina@example.com', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 's11a', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    member2A = await upsertIdentity(appDb, { issuer: 's11a', subject: 'member2A', email: 'member2a@example.com', name: 'Member 2A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's11a', subject: 'viewerA', email: 'viewera@example.com', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's11a', subject: 'ownerB', email: 'ownerb@example.com', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Cadence A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Cadence B')).orgId;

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

  it('registers personal-data classification for reminder notes', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.reminder_settings.default_reminder_note']).toMatchObject({
      kind: 'free_text',
      handling: 'keep_org',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope.reminder_custom_note']).toMatchObject({
      kind: 'free_text',
      handling: 'keep_org',
    });
  });

  it('enforces RBAC, RLS, bidi stripping, audit privacy, and defaults inheritance across create/instantiate/bulk', async () => {
    const initial = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(initial).toEqual({
      configured: false,
      settings: {
        autoRemindEnabled: false,
        firstReminderDays: 3,
        repeatEveryDays: 3,
        maxReminders: 3,
        defaultReminderNote: null,
        defaultExpiryDays: null,
        autoRemindBeforeExpiryDefault: true,
        zaloRemindEnabled: true,
        approvalThresholdEnabled: false,
        approvalThresholdVnd: null,
        reminderTemplates: {},
        version: 0,
        updatedAt: null,
      },
    });

    // Member & viewer cannot save or reset.
    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        { autoRemindEnabled: true, firstReminderDays: 2, repeatEveryDays: 4, maxReminders: 5 },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'sign.reminder_settings.save',
        { autoRemindEnabled: true, firstReminderDays: 2, repeatEveryDays: 4, maxReminders: 5 },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute('sign.reminder_settings.reset', {}, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // Save disabled settings first: should NOT inherit onto new envelopes.
    await runtime.execute(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: false,
        firstReminderDays: 5,
        repeatEveryDays: 2,
        maxReminders: 4,
        defaultReminderNote: 'Ignored when disabled',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const disabledPdf = await ingestPdf(ownerA, orgA, 'disabled-inherit');
    const envDisabled = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Disabled Inherit', routingMode: 'parallel', sourceFileId: disabledPdf.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const detailDisabled = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: envDisabled.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detailDisabled.envelope.autoRemindCadenceEnabled).toBe(false);
    expect(detailDisabled.envelope.reminderCustomNote).toBeNull();

    // Admin enables org cadence defaults with bidi/control chars stripped.
    const saved = await runtime.execute<{ configured: boolean; settings: { version: number; defaultReminderNote: string | null } }>(
      'sign.reminder_settings.save',
      {
        autoRemindEnabled: true,
        firstReminderDays: 2,
        repeatEveryDays: 4,
        maxReminders: 5,
        defaultReminderNote: 'Vui long\u202E ky som\u0007 de hoan tat',
      },
      { actor: asUser(adminA), orgId: orgA },
    );
    expect(saved.configured).toBe(true);
    expect(saved.settings.version).toBe(2);
    expect(saved.settings.defaultReminderNote).toBe('Vui long ky som de hoan tat');

    // Audit log carries hasDefaultNote, never raw note text.
    const audit = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'sign.reminder_settings.save' AND outcome = 'ok'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgA],
    );
    expect(audit.rows[0]?.detail.hasDefaultNote).toBe(true);
    expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('Vui long ky som');

    // Cross-tenant RLS & member_vy exclusion.
    const orgBRead = await runtime.query<SignReminderSettingsGetResult>(
      'sign.reminder_settings.get',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRead.configured).toBe(false);

    const orgBClient = await appPool!.connect();
    try {
      await orgBClient.query('BEGIN');
      const tok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerB,
        orgId: orgB,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await orgBClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgB, tok]);
      const crossRows = await orgBClient.query(`SELECT id FROM ludy_sign.reminder_settings WHERE org_id = $1::uuid`, [orgA]);
      expect(crossRows.rows).toEqual([]);
      await orgBClient.query('ROLLBACK');
    } finally {
      orgBClient.release();
    }

    const vyRows = await adminPool!.query<{ mode: string }>(
      `SELECT mode FROM ludy_kernel.member_vy_table WHERE table_name = 'ludy_sign.reminder_settings'`,
    );
    expect(vyRows.rows).toEqual([]);

    // 1) Inherit on sign.envelope.create.
    const envPdf = await ingestPdf(memberA, orgA, 'create-inherit');
    const createdEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Create Inherit', routingMode: 'parallel', sourceFileId: envPdf.fileId },
      { actor: asUser(memberA), orgId: orgA },
    );
    const createdDetail = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: createdEnv.envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(createdDetail.envelope.autoRemindCadenceEnabled).toBe(true);
    expect(createdDetail.envelope.reminderFirstDays).toBe(2);
    expect(createdDetail.envelope.reminderRepeatDays).toBe(4);
    expect(createdDetail.envelope.reminderMaxCount).toBe(5);
    expect(createdDetail.envelope.reminderCustomNote).toBe('Vui long ky som de hoan tat');

    // 2) Inherit on sign.template.instantiate & 3) sign.bulk.create.
    const tplPdf = await ingestPdf(ownerA, orgA, 'tpl-inherit');
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Template Inherit', routingMode: 'parallel', sourceFileId: tplPdf.fileId },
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
            roleKey: 'ben_b',
            signerRole: 'signer',
            roleLabel: 'Ben B',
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
            xNorm: 0.2,
            yNorm: 0.7,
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
        recipients: [{ roleKey: 'ben_b', name: 'Recipient Inst', email: 'inst@example.com' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const instDetail = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: inst.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(instDetail.envelope.autoRemindCadenceEnabled).toBe(true);
    expect(instDetail.envelope.reminderFirstDays).toBe(2);
    expect(instDetail.envelope.reminderRepeatDays).toBe(4);
    expect(instDetail.envelope.reminderMaxCount).toBe(5);
    expect(instDetail.envelope.reminderCustomNote).toBe('Vui long ky som de hoan tat');

    const bulk = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        targetRoleKey: 'ben_b',
        title: 'Bulk Inherit',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Bulk User', email: 'bulkuser@example.com' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const recRow = await adminPool!.query<{ id: string }>(
      `SELECT id FROM ludy_sign.bulk_send_recipient WHERE org_id = $1::uuid AND bulk_send_id = $2::uuid`,
      [orgA, bulk.bulkSendId],
    );
    const dispatched = await workerRuntime.execute<{ envelopeId: string | null }>(
      'sign.bulk.process_recipient',
      { bulkSendId: bulk.bulkSendId, recipientId: recRow.rows[0]!.id },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(dispatched.envelopeId).toBeTruthy();
    const bulkDetail = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: dispatched.envelopeId! },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(bulkDetail.envelope.autoRemindCadenceEnabled).toBe(true);
    expect(bulkDetail.envelope.reminderFirstDays).toBe(2);
    expect(bulkDetail.envelope.reminderRepeatDays).toBe(4);
    expect(bulkDetail.envelope.reminderMaxCount).toBe(5);
    expect(bulkDetail.envelope.reminderCustomNote).toBe('Vui long ky som de hoan tat');

    // Disable cadence on the bulk-dispatched sent envelope so it does not leak into Test 2's 2027-05-01 sweep assertions.
    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId: dispatched.envelopeId!,
        autoRemindCadenceEnabled: false,
        reminderFirstDays: 2,
        reminderRepeatDays: 4,
        reminderMaxCount: 5,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Reset reminder settings cleanly.
    const resetRes = await runtime.execute<{ reset: boolean; removed: boolean }>(
      'sign.reminder_settings.reset',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(resetRes).toMatchObject({ reset: true, removed: true });
  });

  it('supports reminder_schedule_set on draft/sent/in_progress, custom remind subject/note + rate limit, and cadence sweep edge cases', async () => {
    const { envelopeId, signerIds } = await createInspectedEnvelope({
      actorUserId: memberA,
      orgId: orgA,
      title: 'Sequential Cadence Contract',
      routingMode: 'sequential',
      signers: [
        { routingOrder: 1, roleLabel: 'Ben A', name: 'Signer One', email: 'one@example.com' },
        { routingOrder: 2, roleLabel: 'Ben B', name: 'Signer Two', email: 'two@example.com' },
      ],
    });
    const [signer1Id, signer2Id] = signerIds as [string, string];

    // Another ordinary member (not creator, not owner/admin) and viewer cannot set schedule.
    await expect(
      runtime.execute(
        'sign.envelope.reminder_schedule_set',
        {
          envelopeId,
          autoRemindCadenceEnabled: true,
          reminderFirstDays: 2,
          reminderRepeatDays: 2,
          reminderMaxCount: 3,
        },
        { actor: asUser(member2A), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      runtime.execute(
        'sign.envelope.reminder_schedule_set',
        {
          envelopeId,
          autoRemindCadenceEnabled: true,
          reminderFirstDays: 2,
          reminderRepeatDays: 2,
          reminderMaxCount: 3,
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Creator sets schedule on sent envelope.
    const sched = await runtime.execute<{ version: number; reminderCustomNote: string | null }>(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 3,
        reminderRepeatDays: 2,
        reminderMaxCount: 2,
        reminderCustomNote: 'Nho ky truoc\u202E thu Sau',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(sched.reminderCustomNote).toBe('Nho ky truoc thu Sau');

    // Direct uncommanded update to signer.auto_reminder_count / last_auto_reminded_at by user is blocked by signer_guard.
    const guardClient = await appPool!.connect();
    try {
      await guardClient.query('BEGIN');
      const tok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await guardClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await expect(
        guardClient.query(
          `UPDATE ludy_sign.signer SET auto_reminder_count = 1 WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, signer1Id],
        ),
      ).rejects.toThrow(/SIGNER_SYSTEM_ONLY/);
      await guardClient.query('ROLLBACK');
      await guardClient.query('BEGIN');
      await guardClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await expect(
        guardClient.query(
          `UPDATE ludy_sign.signer SET last_auto_reminded_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA, signer1Id],
        ),
      ).rejects.toThrow(/SIGNER_SYSTEM_ONLY/);
      await guardClient.query('ROLLBACK');
    } finally {
      await guardClient.query('ROLLBACK').catch(() => {});
      guardClient.release();
    }

    // Manual smart remind with custom subject & message -> queued with custom subject & reminderNote, audit safe, 5m rate limit.
    const t0 = new Date('2027-05-01T10:00:00.000Z');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET sent_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(t0.getTime() - 4 * DAY_MS).toISOString(), envelopeId],
    );

    const manualRemind = await runtime.execute<{ remindedSignerIds: string[] }>(
      'sign.envelope.remind',
      {
        envelopeId,
        signerId: signer1Id,
        subject: 'Nhac gap\u202E hop dong A',
        message: 'Vui long kiem tra\u0007 va ky ngay',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(manualRemind.remindedSignerIds).toEqual([signer1Id]);

    const manualMail = await adminPool!.query<{ subject: string; payload: Record<string, unknown> }>(
      `SELECT subject, payload FROM ludy_kernel.mail_message
       WHERE org_id = $1::uuid AND source = $2 AND source_id = $3::uuid
       ORDER BY created_at DESC LIMIT 1`,
      [orgA, SIGN_REMIND_MAIL_SOURCE, signer1Id],
    );
    expect(manualMail.rows[0]?.subject).toBe('Nhac gap hop dong A');
    expect(manualMail.rows[0]?.payload.reminderNote).toBe('Vui long kiem tra va ky ngay');

    // Audit has hasCustomMessage: true and zero raw message text.
    const remindAudit = await adminPool!.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid AND command = 'sign.envelope.remind' AND outcome = 'ok'
       ORDER BY occurred_at DESC LIMIT 1`,
      [orgA],
    );
    expect(remindAudit.rows[0]?.detail.hasCustomMessage).toBe(true);
    expect(JSON.stringify(remindAudit.rows[0]?.detail)).not.toContain('Vui long kiem tra');

    // Immediate second remind hits 5m rate limit.
    await expect(
      runtime.execute(
        'sign.envelope.remind',
        { envelopeId, signerId: signer1Id },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_REMIND_RATE_LIMITED', status: 429 });

    // Set token_last_reminded_at to 6h ago -> blocked by 12h cross-reminder cooldown on cadence sweep!
    await adminReplica(
      `UPDATE ludy_sign.signer SET token_last_reminded_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(t0.getTime() - 6 * HOUR_MS).toISOString(), signer1Id],
    );
    const dueWithinCooldown = await workerPool!.query<{ org_id: string }>(
      `SELECT org_id FROM ludy_sign.cadence_remind_due_orgs(100, $1::timestamptz)`,
      [t0.toISOString()],
    );
    expect(dueWithinCooldown.rows.map((r) => r.org_id)).not.toContain(orgA);

    // Move token_last_reminded_at to 13h ago, BUT signer1 viewed 5m ago (15m active-view grace blocks).
    await adminReplica(
      `UPDATE ludy_sign.signer SET token_last_reminded_at = $2::timestamptz, viewed_at = $3::timestamptz WHERE org_id = $1::uuid AND id = $4::uuid`,
      [orgA, new Date(t0.getTime() - 13 * HOUR_MS).toISOString(), new Date(t0.getTime() - 5 * 60_000).toISOString(), signer1Id],
    );
    const dueActiveView = await workerPool!.query<{ org_id: string }>(
      `SELECT org_id FROM ludy_sign.cadence_remind_due_orgs(100, $1::timestamptz)`,
      [t0.toISOString()],
    );
    expect(dueActiveView.rows.map((r) => r.org_id)).not.toContain(orgA);

    // Clear active view (>20m ago) -> 1st cadence reminder fires ONLY for signer1 (sequential order 1, never waiting signer2)!
    await adminReplica(
      `UPDATE ludy_sign.signer SET viewed_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(t0.getTime() - 20 * 60_000).toISOString(), signer1Id],
    );
    const dueFirst = await workerPool!.query<{ org_id: string }>(
      `SELECT org_id FROM ludy_sign.cadence_remind_due_orgs(100, $1::timestamptz)`,
      [t0.toISOString()],
    );
    expect(dueFirst.rows.map((r) => r.org_id)).toContain(orgA);

    const sweep1 = await workerRuntime.execute<{
      envelopesReminded: number;
      remindedSigners: number;
      queuedEmails: number;
      suppressedEmails: number;
    }>('sign.envelope.cadence_remind_sweep', { now: t0.toISOString() }, { actor: asSystem('sign.worker'), orgId: orgA });
    expect(sweep1).toMatchObject({ envelopesReminded: 1, remindedSigners: 1, queuedEmails: 1, suppressedEmails: 0 });

    const cadenceMail = await adminPool!.query<{ source: string; payload: Record<string, unknown> }>(
      `SELECT source, payload FROM ludy_kernel.mail_message
       WHERE org_id = $1::uuid AND source = $2 AND source_id = $3::uuid
       ORDER BY created_at DESC LIMIT 1`,
      [orgA, SIGN_CADENCE_REMIND_MAIL_SOURCE, signer1Id],
    );
    expect(cadenceMail.rows[0]?.payload.reminderNote).toBe('Nho ky truoc thu Sau');

    // Too soon for repeat (only 1 day later, repeat = 2 days).
    const t1 = new Date(t0.getTime() + 1 * DAY_MS);
    const sweepTooSoon = await workerRuntime.execute<{ remindedSigners: number }>(
      'sign.envelope.cadence_remind_sweep',
      { now: t1.toISOString() },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    expect(sweepTooSoon.remindedSigners).toBe(0);

    // Add mail_suppression for signer1; at t2 = t0 + 2 days, 2nd cadence reminder still stamps count=2 & last_auto_reminded_at!
    await adminPool!.query(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1::uuid, ludy_kernel.mail_address_hash('one@example.com'), 'all', 'hard_bounce')
       ON CONFLICT DO NOTHING`,
      [orgA],
    );
    const t2 = new Date(t0.getTime() + 2 * DAY_MS);
    const sweep2 = await workerRuntime.execute<{
      envelopesReminded: number;
      remindedSigners: number;
      queuedEmails: number;
      suppressedEmails: number;
    }>('sign.envelope.cadence_remind_sweep', { now: t2.toISOString() }, { actor: asSystem('sign.worker'), orgId: orgA });
    expect(sweep2).toMatchObject({ envelopesReminded: 1, remindedSigners: 1, queuedEmails: 0, suppressedEmails: 1 });

    // Count is now 2 === reminder_max_count (2), so signer1 is capped; signer2 (waiting) is untouched.
    const detailAfter2 = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(memberA), orgId: orgA },
    );
    const s1Detail = detailAfter2.signers.find((s) => s.id === signer1Id)!;
    const s2Detail = detailAfter2.signers.find((s) => s.id === signer2Id)!;
    expect(s1Detail.autoReminderCount).toBe(2);
    expect(s1Detail.lastAutoRemindedAt).toBe(t2.toISOString());
    expect(s2Detail.autoReminderCount).toBe(0);

    // At t3 = t0 + 5 days, max cap prevents 3rd reminder.
    const t3 = new Date(t0.getTime() + 5 * DAY_MS);
    const sweepCapped = await workerRuntime.execute<{ remindedSigners: number }>(
      'sign.envelope.cadence_remind_sweep',
      { now: t3.toISOString() },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    expect(sweepCapped.remindedSigners).toBe(0);

    // Check sign.today stalled alert at t2 + 25h (count=2, days=1).
    const stalledNow = new Date(t2.getTime() + 25 * HOUR_MS);
    const todayOwner = await runtime.query<TodayItem[]>(
      'sign.today',
      { now: stalledNow.toISOString() },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayOwner).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `stalled:${envelopeId}`,
          kind: 'flag',
          app: 'sign',
          severity: 'warn',
          title: { key: 'sign.envelopeStalledAfterReminders', params: { count: 2, days: 1 } },
        }),
      ]),
    );

    // Viewer gets zero Today items.
    const todayViewer = await runtime.query<TodayItem[]>(
      'sign.today',
      { now: stalledNow.toISOString() },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(todayViewer).toEqual([]);

    // HR contract confidentiality: stalled hr_contract created by ownerA is visible to ownerA/adminA, hidden from memberA.
    const hrEnv = await createInspectedEnvelope({
      actorUserId: ownerA,
      orgId: orgA,
      title: 'Confidential HR Contract',
      sourceKind: 'hr_contract',
      sourceId: randomUUID(),
      signers: [{ roleLabel: 'Employee', name: 'Emp', email: 'emp@example.com' }],
    });
    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId: hrEnv.envelopeId,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 1,
        reminderRepeatDays: 1,
        reminderMaxCount: 1,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET auto_reminder_count = 1, last_auto_reminded_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(stalledNow.getTime() - 48 * HOUR_MS).toISOString(), hrEnv.signerIds[0]!],
    );
    const todayMember = await runtime.query<TodayItem[]>(
      'sign.today',
      { now: stalledNow.toISOString() },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(todayMember.map((i) => i.id)).not.toContain(`stalled:${hrEnv.envelopeId}`);
    const todayOwnerAfterHr = await runtime.query<TodayItem[]>(
      'sign.today',
      { now: stalledNow.toISOString() },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayOwnerAfterHr.map((i) => i.id)).toContain(`stalled:${hrEnv.envelopeId}`);

    // Parallel stalled signers: count and days must come from the SAME highest-count / earliest-reminded signer.
    const multiStalled = await createInspectedEnvelope({
      actorUserId: ownerA,
      orgId: orgA,
      title: 'Correlated Stalled Signers',
      routingMode: 'parallel',
      signers: [
        { roleLabel: 'Ben A', name: 'Parallel One', email: 'pone@example.com' },
        { roleLabel: 'Ben B', name: 'Parallel Two', email: 'ptwo@example.com' },
      ],
    });
    await runtime.execute(
      'sign.envelope.reminder_schedule_set',
      {
        envelopeId: multiStalled.envelopeId,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 1,
        reminderRepeatDays: 1,
        reminderMaxCount: 2,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET auto_reminder_count = 3, last_auto_reminded_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(stalledNow.getTime() - 48 * HOUR_MS).toISOString(), multiStalled.signerIds[0]!],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET auto_reminder_count = 2, last_auto_reminded_at = $2::timestamptz WHERE org_id = $1::uuid AND id = $3::uuid`,
      [orgA, new Date(stalledNow.getTime() - 72 * HOUR_MS).toISOString(), multiStalled.signerIds[1]!],
    );
    const todayCorrelated = await runtime.query<TodayItem[]>(
      'sign.today',
      { now: stalledNow.toISOString() },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayCorrelated).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `stalled:${multiStalled.envelopeId}`,
          title: { key: 'sign.envelopeStalledAfterReminders', params: { count: 3, days: 2 } },
        }),
      ]),
    );

    // Verify hash chain integrity on envelope.
    const verify = await runtime.query<{ valid: boolean }>(
      'sign.envelope.verify',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(verify.valid).toBe(true);
  });

  it('deletes ludy_sign.reminder_settings cleanly during ludy_kernel.org_purge(30)', async () => {
    await runtime.execute(
      'sign.reminder_settings.save',
      { autoRemindEnabled: true, firstReminderDays: 4, repeatEveryDays: 5, maxReminders: 6, defaultReminderNote: 'Purge test' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const purgeClient = await adminPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const p = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(p.rows[0]?.outcome).toBe('ok');
      expect(p.rows[0]?.counts.deleted['ludy_sign.reminder_settings']).toBe(1);
      await purgeClient.query('COMMIT');
    } catch (error) {
      await purgeClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      purgeClient.release();
    }
    const remaining = await adminPool!.query(`SELECT id FROM ludy_sign.reminder_settings WHERE org_id = $1::uuid`, [orgA]);
    expect(remaining.rows).toEqual([]);
  });
});
