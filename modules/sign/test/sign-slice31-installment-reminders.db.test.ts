// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 5 Package N / Slice 31 (#7852):
//   - 5 new reminder columns registered in PERSONAL_DATA_COLUMNS
//   - renderSignInstallmentRemindMail VI/EN formatting & HTML escaping
//   - opt-in default false + sign.installment.set_auto_remind + viewer/cross-org isolation
//   - ludy_sign.installment_remind_due_orgs worker-only guard
//   - sign.installment.remind_sweep 3-day pre-due & overdue idempotency, paid/waived/opted-out skip
//   - sign.installment.send_reminder (email + zalo_oa) human-approved flow
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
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
import type {
  SignEnvelopeInstallmentRecordContract,
  SignInstallmentListResult,
  SignInstallmentRemindSweepResult,
  SignInstallmentSendReminderResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  SIGN_INSTALLMENT_REMIND_MAIL_TEMPLATE,
  renderSignInstallmentRemindMail,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Slice 31 installment reminder helpers & privacy registry (#7852)', () => {
  it('registers PERSONAL_DATA_COLUMNS for all 5 reminder columns on ludy_sign.envelope_installment', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.auto_remind_enabled']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.pre_due_reminded_at']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.overdue_reminded_at']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.last_reminded_at']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.reminder_count']).toMatchObject({
      handling: 'not_personal',
    });
  });

  it('renders polite VI/EN installment reminder mail and escapes HTML safely', () => {
    const rendered = renderSignInstallmentRemindMail({
      lang: 'vi',
      orgName: 'Cong ty <script>alert(1)</script> Minh Anh',
      envelopeId: '01950000-0000-7000-8000-000000000001',
      installmentId: '01950000-0000-7000-8000-000000000002',
      docTitle: 'Hop dong thiet ke <img onerror=1>',
      installmentSeq: 1,
      installmentLabel: 'Dot 1 - Dat coc',
      amount: '15000000',
      currency: 'VND',
      dueDate: '2026-12-20',
      kind: 'pre_due',
      paymentCode: 'CK-AB12CD34',
      recipientName: 'Nguyen Van An',
      bankName: 'Vietcombank',
      bankCode: 'VCB',
      accountNumber: '0011001234567',
      accountHolder: 'CONG TY MINH ANH',
    });

    expect(rendered.text).toContain('15.000.000 VND');
    expect(rendered.text).toContain('20/12/2026');
    expect(rendered.text).toContain('CK-AB12CD34');
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
    expect(rendered.html).toContain('15.000.000 VND');
  });
});

suite('eSign Slice 31 installment payment reminders on PostgreSQL 17 (#7852)', () => {
  const dbName = `ludy_test_sign_inst_rem_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let viewerA = '';
  let ownerB = '';
  let envelopeA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = { type: 'system' as const, component: 'sign.worker' };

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

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_slice31';
    const workerPw = 'test_worker_pw_slice31';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: workerPw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = workerPw;

    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    const workerDbForRuntime = createDb(workerPool);
    workerRuntime = new Runtime(workerDbForRuntime, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 's31',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    viewerA = await upsertIdentity(db, {
      issuer: 's31',
      subject: `viewer-a-${randomUUID()}`,
      email: `viewer-a-${randomUUID()}@example.com`,
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 's31',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Synthetic Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Synthetic Org B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [orgA, viewerA],
    );

    await adminPool.query(
      `INSERT INTO ludy_sign.deposit_profile (org_id, bank_code, bank_name, account_number, account_holder, finance_bank_account, is_default, created_by, updated_by)
       VALUES ($1, 'VCB', 'Vietcombank', '0123456789', 'CONG TY SYNTHETIC A', '1121.VCB', true, $2, $2)`,
      [orgA, ownerA],
    );

    const synBytes = Uint8Array.from(
      Buffer.from('%PDF-1.4\n% synthetic-s31\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8'),
    );
    const synSha = sha256Hex(synBytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 's31.pdf',
        contentType: 'application/pdf',
        sizeBytes: synBytes.byteLength,
        sha256: synSha,
        storageKey: fileKey(orgA, synSha),
        generation: contentGeneration(synSha),
        source: 'sign_document',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    envelopeA = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Dich vu Slice 31',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          sourceFileId: fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).envelopeId;

    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', inspect_status = 'passed', page_count = 1, sent_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envelopeA],
    );

    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status)
       VALUES ($1, $2, $3, 'party_b', 1, 'signer', 'Ben B', 'Nguyen Van Khach', 'khach@example.com', 'email', 'pending')`,
      [orgA, randomUUID(), envelopeA],
    );
  });

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await rootPool.end();
    }
  });

  it('defaults autoRemindEnabled to false, enforces RLS/roles, sweeps pre-due & overdue idempotently, and records manual reminders', async () => {
    // 1. Seed 4 installments:
    //    #1: due 2026-12-22 (2 days from 2026-12-20 -> pre-due eligible once opted in)
    //    #2: due 2026-12-18 (2 days overdue from 2026-12-20 -> overdue eligible once opted in)
    //    #3: due 2026-12-21 (opted-out, autoRemindEnabled=false -> skipped)
    //    #4: due 2026-12-18 (will be marked paid -> skipped even if opted in)
    const schedule = await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeA,
        items: [
          { label: 'Dot 1 - Pre-due', amount: '3000000', dueDate: '2026-12-22' },
          { label: 'Dot 2 - Overdue', amount: '4000000', dueDate: '2026-12-18', autoRemindEnabled: true },
          { label: 'Dot 3 - Opted out', amount: '2000000', dueDate: '2026-12-21', autoRemindEnabled: false },
          { label: 'Dot 4 - Paid', amount: '1000000', dueDate: '2026-12-18', autoRemindEnabled: true },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(schedule.items).toHaveLength(4);
    expect(schedule.items[0]!.autoRemindEnabled).toBe(false);
    expect(schedule.items[0]!.reminderCount).toBe(0);
    expect(schedule.items[1]!.autoRemindEnabled).toBe(true);

    const inst1 = schedule.items[0]!;
    const inst2 = schedule.items[1]!;
    const inst3 = schedule.items[2]!;
    const inst4 = schedule.items[3]!;

    // Viewer cannot toggle auto-remind.
    await expect(
      runtime.execute(
        'sign.installment.set_auto_remind',
        { envelopeId: envelopeA, installmentId: inst1.id, autoRemindEnabled: true },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-org owner cannot toggle auto-remind.
    await expect(
      runtime.execute(
        'sign.installment.set_auto_remind',
        { envelopeId: envelopeA, installmentId: inst1.id, autoRemindEnabled: true },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND' });

    // Owner enables auto-remind on inst1 and marks inst4 paid.
    const toggled1 = await runtime.execute<SignEnvelopeInstallmentRecordContract>(
      'sign.installment.set_auto_remind',
      { envelopeId: envelopeA, installmentId: inst1.id, autoRemindEnabled: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(toggled1.autoRemindEnabled).toBe(true);

    await runtime.execute(
      'sign.installment.mark_paid',
      { envelopeId: envelopeA, installmentId: inst4.id },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // 2. Worker-only guard on ludy_sign.installment_remind_due_orgs.
    const sweepTime = '2026-12-20T03:00:00.000Z';
    const appDb = createDb(appPool!);
    await expect(
      sql`SELECT * FROM ludy_sign.installment_remind_due_orgs(${sweepTime}::timestamptz)`.execute(appDb),
    ).rejects.toThrow();

    const workerDb = createDb(workerPool!);
    const dueOrgs = await sql<{ org_id: string }>`
      SELECT org_id FROM ludy_sign.installment_remind_due_orgs(${sweepTime}::timestamptz)
    `.execute(workerDb);
    expect(dueOrgs.rows.map((r) => r.org_id)).toEqual([orgA]);

    // 3. First sweep sends 1 pre-due (#1) and 1 overdue (#2), skips #3 (opted out) and #4 (paid).
    const pass1 = await workerRuntime.execute<SignInstallmentRemindSweepResult>(
      'sign.installment.remind_sweep',
      { now: sweepTime },
      { actor: asSystem, orgId: orgA },
    );
    expect(pass1.installmentsReminded).toBe(2);
    expect(pass1.preDueSent).toBe(1);
    expect(pass1.overdueSent).toBe(1);
    expect(pass1.queuedEmails).toBe(2);

    // Second sweep at same time is completely idempotent (0 new emails).
    const pass2 = await workerRuntime.execute<SignInstallmentRemindSweepResult>(
      'sign.installment.remind_sweep',
      { now: sweepTime },
      { actor: asSystem, orgId: orgA },
    );
    expect(pass2.installmentsReminded).toBe(0);

    // Verify mail_message rows use 'sign.installment_remind'.
    const mailRows = await adminPool!.query<{ template_key: string; source_id: string }>(
      `SELECT template_key, source_id FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = $2 ORDER BY created_at ASC`,
      [orgA, SIGN_INSTALLMENT_REMIND_MAIL_TEMPLATE],
    );
    expect(mailRows.rows).toHaveLength(2);
    expect(mailRows.rows.map((r) => r.source_id).sort()).toEqual([inst1.id, inst2.id].sort());

    // Verify #3 was never reminded.
    const afterSweep = await runtime.query<SignInstallmentListResult>(
      'sign.installment.list',
      { envelopeId: envelopeA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const row1 = afterSweep.items.find((i) => i.id === inst1.id)!;
    const row2 = afterSweep.items.find((i) => i.id === inst2.id)!;
    const row3 = afterSweep.items.find((i) => i.id === inst3.id)!;
    expect(row1.preDueRemindedAt).not.toBeNull();
    expect(row1.overdueRemindedAt).toBeNull();
    expect(row1.reminderCount).toBe(1);
    expect(row2.overdueRemindedAt).not.toBeNull();
    expect(row2.reminderCount).toBe(1);
    expect(row3.reminderCount).toBe(0);

    // 4. Human-approved manual email reminder & Zalo OA handoff reminder.
    const manualEmail = await runtime.execute<SignInstallmentSendReminderResult>(
      'sign.installment.send_reminder',
      {
        envelopeId: envelopeA,
        installmentId: inst3.id,
        channel: 'email',
        subject: 'Nhac thanh toan Dot 3',
        message: 'Xin phep nhac thanh toan dot 3 theo hop dong.',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(manualEmail.channel).toBe('email');
    expect(manualEmail.mailId).not.toBeNull();
    expect(manualEmail.recipientEmail).toBe('khach@example.com');
    expect(manualEmail.installment.reminderCount).toBe(1);
    expect(manualEmail.installment.lastRemindedAt).not.toBeNull();

    const manualZalo = await runtime.execute<SignInstallmentSendReminderResult>(
      'sign.installment.send_reminder',
      {
        envelopeId: envelopeA,
        installmentId: inst3.id,
        channel: 'zalo_oa',
        message: 'Da gui tin nhan Zalo OA kem ma VietQR.',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(manualZalo.channel).toBe('zalo_oa');
    expect(manualZalo.mailId).toBeNull();
    expect(manualZalo.installment.reminderCount).toBe(2);

    // Paid installment cannot be reminded.
    await expect(
      runtime.execute(
        'sign.installment.send_reminder',
        { envelopeId: envelopeA, installmentId: inst4.id, channel: 'zalo_oa' },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INSTALLMENT_ALREADY_SETTLED' });
  });
});
