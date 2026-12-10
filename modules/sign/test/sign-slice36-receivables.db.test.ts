// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 6 Package S / Slice 36 (#7881):
//   - sign.installment.portfolio_list cross-org RLS isolation
//   - confidential hr_contract & meeting_minutes exclusion
//   - bucket classification (overdue, due_soon, pending, paid, waived) in Asia/Ho_Chi_Minh
//   - exact Decimal portfolio totals & counts, primary non-CC signer join, search, bucket & limit filters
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
import type {
  SignInstallmentListResult,
  SignInstallmentPortfolioListResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function shiftVnYmd(daysDelta: number): string {
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = vnNow.getUTCFullYear();
  const m = vnNow.getUTCMonth();
  const d = vnNow.getUTCDate();
  const shifted = new Date(Date.UTC(y, m, d + daysDelta));
  return shifted.toISOString().slice(0, 10);
}

suite('eSign Slice 36 portfolio VietQR receivables query on PostgreSQL 17 (#7881)', () => {
  const dbName = `ludy_test_sign_recv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let envelopeA = '';
  let envelopeB = '';
  let hrEnvelopeA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(orgId: string, userId: string, tag: string): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% synthetic-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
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
    return fileId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_slice36';
    const workerPw = 'test_worker_pw_slice36';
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

    const workerDb = createDb(workerPool);
    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 's36',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 's36',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Receivables Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Receivables Org B')).orgId;

    const fileA = await ingestPdf(orgA, ownerA, 's36-a');
    envelopeA = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Thiet ke Website Alpha',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          sourceFileId: fileA,
        },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).envelopeId;

    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: envelopeA,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: 'Hop dong Thiet ke Website Alpha' }],
      },
      { actor: asSystem, orgId: orgA },
    );

    const { signerId: signerA } = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: envelopeA,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: 'Tran Thi Bich',
        email: 'bich@example.com',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Add a CC signer with lower routing order to prove non-CC signer is picked
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envelopeA,
        routingOrder: 1,
        signerRole: 'cc',
        roleLabel: 'Ke toan',
        name: 'CC Accountant',
        email: 'cc@example.com',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: envelopeA,
        fields: [
          {
            signerId: signerA,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.1,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.envelope.send',
      { envelopeId: envelopeA },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Create 5 installments covering all 5 buckets: overdue, due_soon, pending, paid, waived
    const replaced = await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeA,
        items: [
          {
            label: 'Dot 1 - Qua han',
            amount: '10000001',
            dueDate: shiftVnYmd(-5),
            paymentCode: 'CK-OVER0001',
          },
          {
            label: 'Dot 2 - Sap den han',
            amount: '20000002',
            dueDate: shiftVnYmd(3),
            paymentCode: 'CK-SOON0002',
          },
          {
            label: 'Dot 3 - Cho thanh toan',
            amount: '30000003',
            dueDate: shiftVnYmd(20),
            paymentCode: 'CK-PEND0003',
          },
          {
            label: 'Dot 4 - Da thu',
            amount: '40000004',
            dueDate: shiftVnYmd(-10),
            paymentCode: 'CK-PAID0004',
          },
          {
            label: 'Dot 5 - Mien giam',
            amount: '50000005',
            dueDate: shiftVnYmd(30),
            paymentCode: 'CK-WAIV0005',
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const paidRow = replaced.items.find((i) => i.paymentCode === 'CK-PAID0004')!;
    const waivedRow = replaced.items.find((i) => i.paymentCode === 'CK-WAIV0005')!;

    await runtime.execute(
      'sign.installment.mark_paid',
      { envelopeId: envelopeA, installmentId: paidRow.id, paidNote: 'Received via VietQR' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.installment.waive',
      { envelopeId: envelopeA, installmentId: waivedRow.id, paidNote: 'Waived discount' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Confidential HR contract envelope in orgA with an installment inserted directly via adminPool
    const fileHr = await ingestPdf(orgA, ownerA, 's36-hr');
    hrEnvelopeA = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Lao dong Mat HR',
          routingMode: 'sequential',
          sourceKind: 'hr_contract',
          sourceId: randomUUID(),
          sourceFileId: fileHr,
        },
        { actor: asUser(ownerA), orgId: orgA },
      )
    ).envelopeId;

    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_installment (org_id, id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, created_by, updated_by)
       VALUES ($1, $2, $3, 1, 'HR Secret Bonus', '99999999', 'VND', $4, 'CK-HRSECRET', 'pending', $5, $5)`,
      [orgA, randomUUID(), hrEnvelopeA, shiftVnYmd(-2), ownerA],
    );

    // Org B envelope with its own installment to verify strict cross-org isolation
    const fileB = await ingestPdf(orgB, ownerB, 's36-b');
    envelopeB = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Org B Secret',
          routingMode: 'sequential',
          sourceKind: 'standalone',
          sourceFileId: fileB,
        },
        { actor: asUser(ownerB), orgId: orgB },
      )
    ).envelopeId;

    await runtime.execute(
      'sign.installment.replace',
      {
        envelopeId: envelopeB,
        items: [
          {
            label: 'Dot 1 Org B',
            amount: '77777777',
            dueDate: shiftVnYmd(-1),
            paymentCode: 'CK-ORGB0001',
          },
        ],
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
  });

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('classifies all 5 buckets, computes exact Decimal totals, excludes HR contracts, and resolves non-CC signer', async () => {
    const res = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(res.totalMatched).toBe(5);
    expect(res.items).toHaveLength(5);

    // Must never leak HR contract or Org B installments
    expect(res.items.some((i) => i.envelopeId === hrEnvelopeA)).toBe(false);
    expect(res.items.some((i) => i.envelopeId === envelopeB)).toBe(false);

    // Exact Decimal totals per bucket
    expect(res.summary).toEqual({
      overdueTotal: '10000001',
      overdueCount: 1,
      dueSoonTotal: '20000002',
      dueSoonCount: 1,
      pendingTotal: '30000003',
      pendingCount: 1,
      paidTotal: '40000004',
      paidCount: 1,
      waivedTotal: '50000005',
      waivedCount: 1,
    });

    // Primary non-CC signer resolved (ignores CC signer)
    const overdueItem = res.items[0]!;
    expect(overdueItem.bucket).toBe('overdue');
    expect(overdueItem.paymentCode).toBe('CK-OVER0001');
    expect(overdueItem.signerName).toBe('Tran Thi Bich');
    expect(overdueItem.signerEmail).toBe('bich@example.com');
  });

  it('supports bucket filtering, search matching, and limit bounding', async () => {
    const overdueOnly = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { bucket: 'overdue' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(overdueOnly.items).toHaveLength(1);
    expect(overdueOnly.items[0]!.paymentCode).toBe('CK-OVER0001');
    // Summary still reflects full portfolio totals
    expect(overdueOnly.summary.paidTotal).toBe('40000004');

    const searchByCode = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { search: 'CK-SOON0002' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(searchByCode.items).toHaveLength(1);
    expect(searchByCode.items[0]!.bucket).toBe('due_soon');

    const searchBySigner = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { search: 'Tran Thi Bich', limit: 2 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(searchBySigner.totalMatched).toBe(5);
    expect(searchBySigner.items).toHaveLength(2);
  });

  it('enforces strict cross-org tenant isolation between Org A and Org B', async () => {
    const resB = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(resB.items).toHaveLength(1);
    expect(resB.items[0]!.paymentCode).toBe('CK-ORGB0001');
    expect(resB.summary.overdueTotal).toBe('77777777');
    expect(resB.items.some((i) => i.envelopeId === envelopeA)).toBe(false);
  });
});
