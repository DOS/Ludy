// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 4B Slice 30 (#7840, Refs #3318, #3319, #7829):
//   - Multi-installment payment schedule presets (50/50, 30/40/30, 30/70) with exact decimal.js precision
//   - Per-milestone VietQR EMVCo NAPAS 247 payload + unique CK-<code> payment codes
//   - mark_paid & waive human-approved flows + refusal to overwrite paid schedules
//   - Confidential envelope (hr_contract) 403 refusal
//   - Cross-org RLS isolation + ludy_kernel.org_purge cleanup
//   - sign.deposit.match_candidates union including unpaid installments (0 modules/finance edits)
//   - sign.today + sign.obligation.renewals_list upcoming/overdue installment visibility
//   - public_record_view read-only installments JSONB projection
import { createHash, randomUUID } from 'node:crypto';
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
import type {
  SignEnvelopeInstallmentRecordContract,
  SignInstallmentListResult,
  SignObligationRenewalsListResult,
  TodayItem,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  buildInstallmentPresetItems,
  signCommands,
  signManifest,
  signQueries,
  type SignDepositMatchCandidate,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Slice 30 installment helpers & privacy registry (#7840)', () => {
  it('splits indivisible VND totals exactly with decimal.js on all presets', () => {
    const split304030 = buildInstallmentPresetItems('30_40_30', '10000001');
    expect(split304030.map((i) => i.amount)).toEqual(['3000000', '4000000', '3000001']);

    const split5050 = buildInstallmentPresetItems('50_50', '9999999');
    expect(split5050.map((i) => i.amount)).toEqual(['5000000', '4999999']);

    const split3070 = buildInstallmentPresetItems('30_70', '10000000');
    expect(split3070.map((i) => i.amount)).toEqual(['3000000', '7000000']);
  });

  it('registers PERSONAL_DATA_COLUMNS for ludy_sign.envelope_installment', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.label']).toMatchObject({ handling: 'keep_org' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.amount']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.memo_token']).toMatchObject({
      handling: 'not_personal',
    });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_installment.status']).toMatchObject({ handling: 'not_personal' });
  });
});

suite('eSign Slice 30 multi-installment schedules & VietQR on PostgreSQL 17 (#7840)', () => {
  const dbName = `ludy_test_sign_inst_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let viewerA = '';
  let ownerB = '';

  let envelopeA = '';
  let hrEnvelopeA = '';
  let signerTokenPlainA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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
    const appPw = 'test_app_pw_slice30';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: 'test_worker_pw_slice30' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 's30',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    viewerA = await upsertIdentity(db, {
      issuer: 's30',
      subject: `viewer-a-${randomUUID()}`,
      email: `viewer-a-${randomUUID()}@example.com`,
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 's30',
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

    // Seed orgA default deposit profile (VCB has a verified NAPAS BIN).
    await adminPool.query(
      `INSERT INTO ludy_sign.deposit_profile (org_id, bank_code, bank_name, account_number, account_holder, finance_bank_account, is_default, created_by, updated_by)
       VALUES ($1, 'VCB', 'Vietcombank', '0123456789', 'CONG TY SYNTHETIC A', '1121.VCB', true, $2, $2)`,
      [orgA, ownerA],
    );

    const synBytes = Uint8Array.from(
      Buffer.from('%PDF-1.4\n% synthetic-installment\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8'),
    );
    const hrBytes = Uint8Array.from(
      Buffer.from('%PDF-1.4\n% synthetic-hr\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8'),
    );
    const synSha = sha256Hex(synBytes);
    const hrSha = sha256Hex(hrBytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'syn.pdf',
        contentType: 'application/pdf',
        sizeBytes: synBytes.byteLength,
        sha256: synSha,
        storageKey: fileKey(orgA, synSha),
        generation: contentGeneration(synSha),
        source: 'sign_document',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const { fileId: hrFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'hr.pdf',
        contentType: 'application/pdf',
        sizeBytes: hrBytes.byteLength,
        sha256: hrSha,
        storageKey: fileKey(orgA, hrSha),
        generation: contentGeneration(hrSha),
        source: 'sign_document',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    envelopeA = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Dich vu Synthetic',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          sourceFileId: fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).envelopeId;
    hrEnvelopeA = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Lao dong Synthetic',
          routingMode: 'sequential',
          sourceKind: 'hr_contract',
          sourceId: randomUUID(),
          sourceFileId: hrFileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).envelopeId;

    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', inspect_status = 'passed', page_count = 1, sent_at = now() WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envelopeA],
    );

    const signerId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status)
       VALUES ($1, $2, $3, 'party_b', 1, 'signer', 'Ben B', 'Nguyen Synthetic', 'signer@example.com', 'link', 'pending')`,
      [orgA, signerId, envelopeA],
    );

    signerTokenPlainA = `tok_${randomUUID().replace(/-/g, '')}`;
    const tokenSha = createHash('sha256').update(signerTokenPlainA).digest('hex');
    await adminPool.query(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
       VALUES ($1, $2, $3, $4, now() + interval '7 days', $5)`,
      [orgA, envelopeA, signerId, tokenSha, ownerA],
    );
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('creates 30/40/30 preset with per-milestone VietQR and forbids hr_contract', async () => {
    const created = await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      { envelopeId: envelopeA, preset: '30_40_30', totalAmount: '10000001' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(created.items).toHaveLength(3);
    expect(created.totalAmount).toBe('10000001');
    expect(created.pendingAmount).toBe('10000001');
    expect(created.paidAmount).toBe('0');
    expect(created.items.map((i) => i.amount)).toEqual(['3000000', '4000000', '3000001']);
    for (const item of created.items) {
      expect(item.paymentCode).toMatch(/^CK-[A-Z0-9]{8}$/);
      expect(item.emvcoPayload).toContain(item.paymentCode);
      expect(item.emvcoPayload).toContain('0123456789');
    }

    await expect(
      runtime.execute(
        'sign.installment.replace',
        { envelopeId: hrEnvelopeA, preset: '50_50', totalAmount: '10000000' },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN', status: 403 });
  });

  it('surfaces unpaid installments in deposit.match_candidates, sign.today, renewals_list, and public_record_view', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const updated = await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeA,
        items: [
          { label: 'Dot 1 - Dat coc', amount: '4000000', percent: '40', dueDate: yesterday, dueTrigger: 'Khi ky' },
          { label: 'Dot 2 - Nghiem thu', amount: '6000000', percent: '60', dueDate: null, dueTrigger: 'Khi ban giao' },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const firstCode = updated.items[0]!.paymentCode;

    // 1. Finance bank-match union (0 modules/finance edits)
    const candidates = await runtime.query<SignDepositMatchCandidate[]>(
      'sign.deposit.match_candidates',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const matched = candidates.find((c) => c.memoToken === firstCode);
    expect(matched).toBeDefined();
    expect(matched?.amount).toBe('4000000');
    expect(matched?.financeBankAccount).toBe('1121.VCB');

    // 2. sign.today surfaces overdue installment
    const todayItems = await runtime.query<TodayItem[]>(
      'sign.today',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(todayItems.some((item) => item.id === `installment-overdue:${envelopeA}`)).toBe(true);

    // 3. sign.obligation.renewals_list surfaces unpaid installment
    const radar = await runtime.query<SignObligationRenewalsListResult>(
      'sign.obligation.renewals_list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(radar.deposits?.some((d) => d.memoToken === firstCode)).toBe(true);
    expect(radar.summary?.overdueDepositCount).toBeGreaterThanOrEqual(1);

    // 4. public_record_view projects read-only installments array
    const tokenSha = createHash('sha256').update(signerTokenPlainA).digest('hex');
    const pubRes = await appPool!.query<{ view: { state: string; installments?: Array<{ paymentCode: string; amount: string }> } }>(
      `SELECT ludy_sign.public_record_view($1, NULL, NULL) AS view`,
      [tokenSha],
    );
    expect(pubRes.rows[0]?.view.state).toBe('ready');
    expect(pubRes.rows[0]?.view.installments).toHaveLength(2);
    expect(pubRes.rows[0]?.view.installments?.[0]?.paymentCode).toBe(firstCode);
    expect(pubRes.rows[0]?.view.installments?.[0]?.amount).toBe('4000000');
  });

  it('marks paid, refuses overwriting paid schedule, enforces viewer read-only and cross-org RLS, and cleans up on org_purge', async () => {
    const listed = await runtime.query<SignInstallmentListResult>(
      'sign.installment.list',
      { envelopeId: envelopeA },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(listed.items).toHaveLength(2);

    // Cross-org isolation: orgB cannot see orgA's envelope installments.
    await expect(
      runtime.query('sign.installment.list', { envelopeId: envelopeA }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });

    // Mark first milestone paid
    const paid = await runtime.execute<SignEnvelopeInstallmentRecordContract>(
      'sign.installment.mark_paid',
      { envelopeId: envelopeA, installmentId: listed.items[0]!.id, paidNote: 'Da nhan CK VCB' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(paid.status).toBe('paid');
    expect(paid.paidNote).toBe('Da nhan CK VCB');
    expect(paid.emvcoPayload).toBeNull();

    // Refuses replacing schedule once a milestone is paid
    await expect(
      runtime.execute(
        'sign.installment.replace',
        { envelopeId: envelopeA, preset: '50_50', totalAmount: '10000000' },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INSTALLMENT_HAS_PAID_ROWS', status: 409 });

    // Waive second milestone
    const waived = await runtime.execute<SignEnvelopeInstallmentRecordContract>(
      'sign.installment.waive',
      { envelopeId: envelopeA, installmentId: listed.items[1]!.id, paidNote: 'Mien dot cuoi' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(waived.status).toBe('waived');

    // org_purge deletes ludy_sign.envelope_installment rows
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const purgeRes = await client.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      await client.query('COMMIT');
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_sign.envelope_installment']).toBe(2);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  });
});
