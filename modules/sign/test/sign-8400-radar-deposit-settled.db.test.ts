// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 29 Package B (#8400 Item 1):
//   - Radar deposits (`loadRadarDeposits` via `sign.obligation.renewals_list`) exclude any frozen
//     `ludy_sign.envelope_deposit` row whose `(envelope_id, memo_token)` is already settled by a
//     `paid` or `waived` `ludy_sign.envelope_installment` row (case-insensitive memo match).
//   - Unpaid deposits with no matching settled installment remain visible in radar deposits.
//   - An envelope with a settled deposit AND a separate `pending` installment excludes the settled
//     deposit while still surfacing the pending installment.
//   - Cross-org isolation: another org's settled installment with the same memo token never hides
//     this org's unpaid deposit.
import { randomUUID } from 'node:crypto';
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
import type { SignObligationRenewalsListResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign #8400 radar deposit settled-installment exclusion on PostgreSQL 17', () => {
  const dbName = `ludy_test_sign_8400_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';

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

  async function createCompletedEnvelope(orgId: string, userId: string, tag: string, title: string): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-8400-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256: sha,
        storageKey: fileKey(orgId, sha),
        generation: contentGeneration(sha),
        source: 'sign_document',
      },
      { actor: asUser(userId), orgId },
    );
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId },
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'completed', inspect_status = 'passed', page_count = 1,
           sent_at = now() - interval '2 days', completed_at = now() - interval '1 day'
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, envelopeId],
    );
    return envelopeId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_8400';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: 'test_worker_pw_8400' });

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
      issuer: 's8400',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 's8400',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org A 8400')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org B 8400')).orgId;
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

  it('excludes deposits settled by paid or waived installments while keeping unpaid deposits and pending installments', async () => {
    // 1. Deposit with matching PAID installment -> excluded.
    const envPaid = await createCompletedEnvelope(orgA, ownerA, 'paid-dep', 'HD Coc Da Thu');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit
         (org_id, envelope_id, amount, currency, memo_token, due_days, snapshot_frozen_at,
          snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1::uuid, $2::uuid, '5000000', 'VND', 'CK-PAID01', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid)`,
      [orgA, envPaid, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Dat coc', '5000000', 'VND', current_date + 5, 'CK-PAID01', 'paid', now(), $3::uuid)`,
      [orgA, envPaid, ownerA],
    );

    // 2. Deposit with matching WAIVED installment -> excluded.
    const envWaived = await createCompletedEnvelope(orgA, ownerA, 'waived-dep', 'HD Coc Mien Thu');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit
         (org_id, envelope_id, amount, currency, memo_token, due_days, snapshot_frozen_at,
          snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1::uuid, $2::uuid, '3000000', 'VND', 'CK-WAIV02', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid)`,
      [orgA, envWaived, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Dat coc mien', '3000000', 'VND', current_date + 5, 'CK-WAIV02', 'waived', $3::uuid)`,
      [orgA, envWaived, ownerA],
    );

    // 3. Deposit with matching PAID installment AND a separate PENDING installment -> deposit excluded, pending kept.
    const envMixed = await createCompletedEnvelope(orgA, ownerA, 'mixed-dep', 'HD Coc Da Thu + Ky 2 Cho');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit
         (org_id, envelope_id, amount, currency, memo_token, due_days, snapshot_frozen_at,
          snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1::uuid, $2::uuid, '4000000', 'VND', 'CK-MIX101', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid)`,
      [orgA, envMixed, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES
         ($1::uuid, $2::uuid, 1, 'Ky 1 Coc', '4000000', 'VND', current_date + 3, 'CK-MIX101', 'paid', now(), $3::uuid),
         ($1::uuid, $2::uuid, 2, 'Ky 2 Nghiem thu', '6000000', 'VND', current_date + 10, 'CK-MIX102', 'pending', NULL, $3::uuid)`,
      [orgA, envMixed, ownerA],
    );

    // 4. Genuinely unpaid deposit (no settled matching installment; only a paid installment with a DIFFERENT memo) -> visible.
    const envUnpaid = await createCompletedEnvelope(orgA, ownerA, 'unpaid-dep', 'HD Coc Chua Thu');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit
         (org_id, envelope_id, amount, currency, memo_token, due_days, snapshot_frozen_at,
          snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1::uuid, $2::uuid, '8000000', 'VND', 'CK-OPEN04', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid)`,
      [orgA, envUnpaid, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Phi khac', '1000000', 'VND', current_date + 2, 'CK-OTHER99', 'paid', now(), $3::uuid)`,
      [orgA, envUnpaid, ownerA],
    );

    // 5. Cross-org isolation: orgB has a paid installment with memo 'CK-OPEN04' -> must NOT hide orgA's deposit.
    const envOrgB = await createCompletedEnvelope(orgB, ownerB, 'orgb-dep', 'HD Org B');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Ky 1 Org B', '8000000', 'VND', current_date + 5, 'CK-OPEN04', 'paid', now(), $3::uuid)`,
      [orgB, envOrgB, ownerB],
    );

    const radar = await runtime.query<SignObligationRenewalsListResult>(
      'sign.obligation.renewals_list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );

    const memoTokens = (radar.deposits ?? []).map((d) => d.memoToken);
    expect(memoTokens).not.toContain('CK-PAID01');
    expect(memoTokens).not.toContain('CK-WAIV02');
    expect(memoTokens).not.toContain('CK-MIX101');
    expect(memoTokens).toContain('CK-MIX102');
    expect(memoTokens).toContain('CK-OPEN04');

    const unpaidItem = (radar.deposits ?? []).find((d) => d.memoToken === 'CK-OPEN04');
    expect(unpaidItem?.envelopeId).toBe(envUnpaid);
    expect(unpaidItem?.amount).toBe('8000000');
  });
});
