// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 8 Package AB / Slice 45 (#8003, Refs #3318, #3319):
//   - sign.installment.portfolio_list quarterly filtering in Asia/Ho_Chi_Minh (UTC+7 boundary check)
//   - contractSummary Decimal rollups (distinctContracts, signedContracts, totalContractValueVnd)
//   - confidential hr_contract exclusion before rollups
//   - strict cross-org tenant isolation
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

suite('eSign Slice 45 quarterly receivables query & contract rollups on PostgreSQL 17 (#8003)', () => {
  const dbName = `ludy_test_sign_qrecv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let envelopeCompletedA = '';
  let envelopeSentA = '';
  let envelopeOrgB = '';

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

  async function createInspectableEnvelope(
    orgId: string,
    userId: string,
    title: string,
    tag: string,
  ): Promise<string> {
    const fileId = await ingestPdf(orgId, userId, tag);
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind: 'standalone',
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: title }],
      },
      { actor: asSystem, orgId },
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
    const appPw = 'test_app_pw_slice45';
    const workerPw = 'test_worker_pw_slice45';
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
      issuer: 's45',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 's45',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty TNHH Minh Phat')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty TNHH Khac Tenant')).orgId;

    // Envelope 1 in orgA: completed contract with Q1 due installment + Q2/Q3 boundary paid_at installment
    envelopeCompletedA = await createInspectableEnvelope(
      orgA,
      ownerA,
      'Hop dong Dich vu Q1 Completed',
      's45-a1',
    );
    await adminPool.query(
      `UPDATE ludy_sign.envelope SET status = 'completed', completed_at = '2026-02-15T03:00:00Z' WHERE org_id = $1 AND id = $2`,
      [orgA, envelopeCompletedA],
    );

    const inst1 = await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeCompletedA,
        items: [
          {
            label: 'Dot 1 - Q1 coc',
            amount: '15000000',
            dueDate: '2026-02-20',
            paymentCode: 'CK-Q1A00001',
          },
          {
            label: 'Dot 2 - Q3 VN boundary',
            amount: '25000000',
            dueDate: null,
            paymentCode: 'CK-Q3VN0002',
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // 2026-06-30T17:30:00Z is 2026-07-01 00:30:00 +07:00 (Asia/Ho_Chi_Minh) -> Q3 2026, NOT Q2!
    const boundaryRow = inst1.items.find((i) => i.paymentCode === 'CK-Q3VN0002')!;
    await runtime.execute(
      'sign.installment.mark_paid',
      {
        envelopeId: envelopeCompletedA,
        installmentId: boundaryRow.id,
        paidAt: '2026-06-30T17:30:00.000Z',
        paidNote: 'Paid after midnight VN time on July 1',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Envelope 2 in orgA: non-completed contract with Q1 installment + Q2 installment
    envelopeSentA = await createInspectableEnvelope(
      orgA,
      ownerA,
      'Hop dong Tu van Q1-Q2 Sent',
      's45-a2',
    );
    await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeSentA,
        items: [
          {
            label: 'Dot 1 - Q1 sent',
            amount: '10000005',
            dueDate: '2026-03-31',
            paymentCode: 'CK-Q1A00003',
          },
          {
            label: 'Dot 2 - Q2 sent',
            amount: '30000000',
            dueDate: '2026-05-15',
            paymentCode: 'CK-Q2A00004',
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Confidential HR contract in orgA with Q1 installment: must NEVER appear or inflate rollups
    const fileHr = await ingestPdf(orgA, ownerA, 's45-hr');
    const hrEnv = (
      await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        {
          title: 'Hop dong Lao dong Mat Q1',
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
       VALUES ($1, $2, $3, 1, 'HR Secret Q1', '88888888', 'VND', '2026-02-10', 'CK-HRQ10001', 'pending', $4, $4)`,
      [orgA, randomUUID(), hrEnv, ownerA],
    );

    // Org B envelope with Q1 installment: must NEVER leak into Org A
    envelopeOrgB = await createInspectableEnvelope(
      orgB,
      ownerB,
      'Hop dong Org B Q1',
      's45-b1',
    );
    await runtime.execute<SignInstallmentListResult>(
      'sign.installment.replace',
      {
        envelopeId: envelopeOrgB,
        items: [
          {
            label: 'Dot 1 - Org B Q1',
            amount: '99999999',
            dueDate: '2026-01-20',
            paymentCode: 'CK-ORGBQ101',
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

  it('filters Q1 2026 rows and computes exact Decimal contractSummary excluding HR contracts', async () => {
    const q1 = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { quarter: 'Q1', year: 2026 },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(q1.orgName).toBe('Cong ty TNHH Minh Phat');
    expect(q1.totalMatched).toBe(2);
    expect(q1.items.map((i) => i.paymentCode).sort()).toEqual(['CK-Q1A00001', 'CK-Q1A00003']);
    expect(q1.contractSummary).toEqual({
      distinctContracts: 2,
      signedContracts: 1,
      totalContractValueVnd: '25000005',
    });
  });

  it('applies Asia/Ho_Chi_Minh quarter boundary so 2026-06-30T17:30Z lands in Q3 2026, not Q2', async () => {
    const q2 = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { quarter: 'Q2', year: 2026 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(q2.items.map((i) => i.paymentCode)).toEqual(['CK-Q2A00004']);
    expect(q2.contractSummary).toEqual({
      distinctContracts: 1,
      signedContracts: 0,
      totalContractValueVnd: '30000000',
    });

    const q3 = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { quarter: 'Q3', year: 2026 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(q3.items.map((i) => i.paymentCode)).toEqual(['CK-Q3VN0002']);
    expect(q3.summary.paidTotal).toBe('25000000');
    expect(q3.contractSummary).toEqual({
      distinctContracts: 1,
      signedContracts: 1,
      totalContractValueVnd: '25000000',
    });
  });

  it('enforces cross-org tenant isolation for quarterly queries', async () => {
    const q1OrgB = await runtime.query<SignInstallmentPortfolioListResult>(
      'sign.installment.portfolio_list',
      { quarter: 'Q1', year: 2026 },
      { actor: asUser(ownerB), orgId: orgB },
    );

    expect(q1OrgB.orgName).toBe('Cong ty TNHH Khac Tenant');
    expect(q1OrgB.items.map((i) => i.paymentCode)).toEqual(['CK-ORGBQ101']);
    expect(q1OrgB.items.some((i) => i.envelopeId === envelopeCompletedA)).toBe(false);
    expect(q1OrgB.items.some((i) => i.envelopeId === envelopeSentA)).toBe(false);
    expect(q1OrgB.contractSummary).toEqual({
      distinctContracts: 1,
      signedContracts: 0,
      totalContractValueVnd: '99999999',
    });
  });
});
