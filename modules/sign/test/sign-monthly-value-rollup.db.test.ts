// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 40D / Slice 120 (#12136):
//   - Server-side per-currency monthly contract value & deposit rollup via sign.obligation.renewals_list
//   - Multi-currency separation (VND, USD) with exact SQL NUMERIC / decimal.js sums
//   - Excludes hr_contract from commercial totals and scopes excludedHrContractCount by role
//   - Excludes settled-memo deposits via NOT EXISTS and counts awaiting-signature installment schedules
//   - Strict org_id tenant isolation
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

suite('eSign #12136 monthly contract value and deposit rollup on PostgreSQL 17', () => {
  const dbName = `ludy_test_sign_12136_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function createEnvelopeWithStatus(params: {
    orgId: string;
    userId: string;
    tag: string;
    title: string;
    status: 'sent' | 'completed';
    sourceKind?: 'standalone' | 'hr_contract';
    completedAtSql?: string;
  }): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-12136-${params.tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${params.tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256: sha,
        storageKey: fileKey(params.orgId, sha),
        generation: contentGeneration(sha),
        source: 'sign_document',
      },
      { actor: asUser(params.userId), orgId: params.orgId },
    );
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: params.title,
        routingMode: 'parallel',
        sourceKind: params.sourceKind ?? 'standalone',
        ...(params.sourceKind && params.sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: fileId,
      },
      { actor: asUser(params.userId), orgId: params.orgId },
    );
    if (params.status === 'completed') {
      const compExpr = params.completedAtSql ?? 'now()';
      await adminReplica(
        `UPDATE ludy_sign.envelope
         SET status = 'completed', inspect_status = 'passed', page_count = 1,
             sent_at = now() - interval '2 hours', completed_at = ${compExpr}
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [params.orgId, envelopeId],
      );
    } else {
      await adminReplica(
        `UPDATE ludy_sign.envelope
         SET status = 'sent', inspect_status = 'passed', page_count = 1,
             sent_at = now() - interval '1 hour'
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [params.orgId, envelopeId],
      );
    }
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
    const appPw = 'test_app_pw_12136';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: 'test_worker_pw_12136' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, {
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries, ...signQueries],
      manifests,
    });

    const userA = await upsertIdentity(db, {
      email: `owner-a-12136@example.com`,
      displayName: 'Owner A',
    });
    const userB = await upsertIdentity(db, {
      email: `owner-b-12136@example.com`,
      displayName: 'Owner B',
    });
    ownerA = userA.id;
    ownerB = userB.id;

    const createdA = await createOrg(db, {
      slug: `org-a-12136-${randomUUID().slice(0, 8)}`,
      name: 'Org A 12136',
      ownerUserId: ownerA,
    });
    const createdB = await createOrg(db, {
      slug: `org-b-12136-${randomUUID().slice(0, 8)}`,
      name: 'Org B 12136',
      ownerUserId: ownerB,
    });
    orgA = createdA.id;
    orgB = createdB.id;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('aggregates per-currency signed, awaiting, and pending deposit totals while excluding HR and other orgs', async () => {
    const envVnd = await createEnvelopeWithStatus({
      orgId: orgA,
      userId: ownerA,
      tag: 'vnd-signed',
      title: 'Commercial VND',
      status: 'completed',
    });
    const envUsd = await createEnvelopeWithStatus({
      orgId: orgA,
      userId: ownerA,
      tag: 'usd-signed',
      title: 'Commercial USD',
      status: 'completed',
    });
    const envHr = await createEnvelopeWithStatus({
      orgId: orgA,
      userId: ownerA,
      tag: 'hr-signed',
      title: 'HR Salary Contract',
      status: 'completed',
      sourceKind: 'hr_contract',
    });
    const envOld = await createEnvelopeWithStatus({
      orgId: orgA,
      userId: ownerA,
      tag: 'old-signed',
      title: 'Previous Month VND',
      status: 'completed',
      completedAtSql: "now() - interval '45 days'",
    });
    const envSent = await createEnvelopeWithStatus({
      orgId: orgA,
      userId: ownerA,
      tag: 'await-sent',
      title: 'Awaiting Signature Schedule',
      status: 'sent',
    });
    const envOrgB = await createEnvelopeWithStatus({
      orgId: orgB,
      userId: ownerB,
      tag: 'orgb-signed',
      title: 'Org B Contract',
      status: 'completed',
    });

    // Confirmed obligations
    for (const [orgId, envId, amount, currency] of [
      [orgA, envVnd, '120000000', 'VND'],
      [orgA, envUsd, '2500.50', 'USD'],
      [orgA, envHr, '45000000', 'VND'],
      [orgA, envOld, '900000000', 'VND'],
      [orgB, envOrgB, '777000000', 'VND'],
    ] as const) {
      await adminReplica(
        `INSERT INTO ludy_sign.envelope_obligation
           (id, org_id, envelope_id, status, contract_value, currency, obligations_json, confirmed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'confirmed', $4::numeric, $5, '[]'::jsonb, now())`,
        [randomUUID(), orgId, envId, amount, currency],
      );
    }

    // Awaiting signature installment schedule (includes both upfront-paid and pending installments)
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Dot 1', '35000000', 'VND', current_date + 5, 'CK-AWAIT1', 'paid', now(), $3::uuid),
              ($1::uuid, $2::uuid, 2, 'Dot 2', '15000000', 'VND', current_date + 15, 'CK-AWAIT2', 'pending', null, $3::uuid)`,
      [orgA, envSent, ownerA],
    );

    // Completed envelopes:
    // 1. Unpaid frozen deposit on envVnd ('CK-UNPAID1') + duplicate pending installment with same memo (counted ONCE)
    // 2. Settled frozen deposit on envUsd ('CK-SETTL2') with matching paid installment (excluded)
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_deposit
         (org_id, envelope_id, amount, currency, memo_token, due_days, snapshot_frozen_at,
          snapshot_bank_code, snapshot_bank_name, snapshot_account_number, snapshot_account_holder, created_by)
       VALUES ($1::uuid, $2::uuid, '20000000', 'VND', 'CK-UNPAID1', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid),
              ($1::uuid, $4::uuid, '10000000', 'VND', 'CK-SETTL2', 7, now() - interval '1 day',
          'VCB', 'Vietcombank', '0123456789', 'CONG TY ORG A', $3::uuid)`,
      [orgA, envVnd, ownerA, envUsd],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.envelope_installment
         (org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by)
       VALUES ($1::uuid, $2::uuid, 1, 'Dot coc trung memo', '20000000', 'VND', current_date + 5, 'CK-UNPAID1', 'pending', null, $3::uuid),
              ($1::uuid, $4::uuid, 1, 'Deposit Paid', '10000000', 'VND', current_date + 5, 'CK-SETTL2', 'paid', now(), $3::uuid)`,
      [orgA, envVnd, ownerA, envUsd],
    );

    const res = await runtime.query<SignObligationRenewalsListResult>(
      'sign.obligation.renewals_list',
      { limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(res.monthlyValue).toBeDefined();
    expect(res.monthlyValue?.hasAnyValue).toBe(true);
    expect(res.monthlyValue?.signedThisMonth).toEqual([
      { currency: 'VND', total: '120000000', count: 1 },
      { currency: 'USD', total: '2500.5', count: 1 },
    ]);
    expect(res.monthlyValue?.awaitingSignature).toEqual([
      { currency: 'VND', total: '50000000', count: 1 },
    ]);
    expect(res.monthlyValue?.pendingDeposit).toEqual([
      { currency: 'VND', total: '20000000', count: 1 },
    ]);
    expect(res.monthlyValue?.excludedHrContractCount).toBe(1);
  });
});
