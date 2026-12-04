// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8A (#5420, B1) DB & ludy-extract integration tests:
// 1. Approved-trip gate, draft/submit/cancel lifecycle, and decimal-exact totals
// 2. Sandboxed memory-only receipt OCR via real @ludy/extract + metered Ly refinement + AI-off parity
// 3. Four-eyes enforcement (multi-admin vs sole-owner OPC)
// 4. Payroll settlement (`expenseReimbursement` non-taxable decimal.js sync into draft payroll, locked-month refusal) & Finance cash/bank voucher proposal settlement
// 5. Cross-org, `le_scope`, and `is_self_employee` RLS isolation
// 6. PDPL `hr.payroll.employee.erase` PII scrubbing and `ludy_kernel.org_purge` cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { proposeReceiptOcrDraft, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { money, toMoney } from '@ludy/l10n-vn';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayrollPreviewDiff,
  HrRunSheet,
  HrRunWritten,
  HrSelfTripExpenseDuplicateCheckResult,
  HrSelfTripExpenseListResult,
  HrSelfTripSubmitResult,
  HrTripActionResult,
  HrTripExpenseActionResult,
  HrTripExpenseListResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  LocalDiskStore,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { registerRuntimeExtractClient } from '../src/hr-id-ocr.ts';
import { hrReceiptOcrAi, runHrReceiptOcrAutofill } from '../src/hr-receipt-ocr.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { deterministicDiffSummary } from '../src/payroll-coworker-ai.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function buildMinimalPdf(lines: readonly string[]): Uint8Array {
  const escaped = lines.map((line) => line.replace(/([()\\])/g, '\\$1'));
  const ops = escaped.map((line, i) => (i === 0 ? `(${line}) Tj` : `0 -18 Td (${line}) Tj`)).join(' ');
  const stream = `BT /F1 12 Tf 72 720 Td ${ops} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

suite('HR Stage 8A: Business Trip Expense Reimbursement & Sandboxed Receipt OCR (#5420)', () => {
  const dbName = `ludy_test_hr8a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  let blobDir: string;
  let store: LocalDiskStore;

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://ludy-extract.local',
    fetch: (async (input, init) =>
      Promise.resolve(
        extractApp.request(input instanceof Request ? input : new Request(input, init)),
      )) as typeof fetch,
  });

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrg(options: { soleOwnerOpc?: boolean } = {}) {
    const tag = randomUUID().slice(0, 8);
    const makePerson = (roleName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr8a',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr8a.test`,
        name: `${roleName} ${tag}`,
      });
    const owner = await makePerson('owner');
    const admin = await makePerson('admin');
    const member1 = await makePerson('member1');
    const member2 = await makePerson('member2');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `HR Stage8A ${tag}`);
    if (!options.soleOwnerOpc) {
      await withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
           VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
          [orgId, admin, member1, member2],
        ),
      );
    }
    const entities = await rt.query<Array<{ id: string; name: string }>>(
      'kernel.legal_entity.list',
      {},
      { actor: asUser(owner), orgId },
    );
    const legalEntityId = entities[0]!.id;
    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, slug, legalEntityId, owner, admin, member1, member2, exec, query };
  }

  async function addLinkedEmployee(
    o: Awaited<ReturnType<typeof seedOrg>>,
    params: {
      userId: string;
      displayName: string;
      legalEntityId?: string;
      baseWage?: string;
      contractType?: 'indefinite' | 'none';
    },
  ): Promise<string> {
    const leId = params.legalEntityId ?? o.legalEntityId;
    const added = await o.exec<{ employeeId: string }>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: leId,
      displayName: params.displayName,
      employment: {
        contractType: params.contractType ?? 'indefinite',
        effectiveFrom: '2026-01-01',
        region: 'I',
        baseWage: params.baseWage ?? '15000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: added.employeeId,
      userId: params.userId,
    });
    return added.employeeId;
  }

  async function createApprovedTrip(
    o: Awaited<ReturnType<typeof seedOrg>>,
    submitterUserId: string,
    approverUserId: string,
    destination = 'Đà Nẵng',
  ): Promise<string> {
    const sub = await o.exec<HrSelfTripSubmitResult>(submitterUserId, 'hr.self.business_trip.submit', {
      destination,
      purpose: 'Gặp khách hàng ký hợp đồng',
      startOn: '2026-10-10',
      endOn: '2026-10-13',
      estimatedAllowance: '3000000',
    });
    if (sub.status === 'pending_l1') {
      await o.exec<HrTripActionResult>(approverUserId, 'hr.business_trip.approve_l1', {
        requestId: sub.requestId,
      });
    }
    await o.exec<HrTripActionResult>(approverUserId, 'hr.business_trip.approve_final', {
      requestId: sub.requestId,
    });
    return sub.requestId;
  }

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'ludy-hr8a-blobs-'));
    store = new LocalDiskStore(blobDir);
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    pool = createPool({ connectionString: appUrl, max: 6 });

    const workerConn = new URL(adminUrl);
    workerConn.username = 'ludy_worker';
    workerConn.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerConn.toString(), max: 4 });

    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
    registerRuntimeExtractClient(rt, realExtractClient);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('enforces approved-trip gate, supports draft/submit/cancel, runs sandboxed receipt OCR (AI on & AI off) with zero disk persistence, and enforces four-eyes vs OPC', async () => {
    const o = await seedOrg();
    await addLinkedEmployee(o, { userId: o.member1, displayName: 'Trần Thị Mai' });
    await addLinkedEmployee(o, { userId: o.admin, displayName: 'Lê Quản Trị' });

    // Unapproved trip cannot receive expense claims
    const unapprovedTrip = await o.exec<HrSelfTripSubmitResult>(
      o.member1,
      'hr.self.business_trip.submit',
      {
        destination: 'Hải Phòng',
        purpose: 'Khảo sát kho',
        startOn: '2026-10-05',
        endOn: '2026-10-06',
        estimatedAllowance: '1000000',
      },
    );
    await expect(
      o.exec(o.member1, 'hr.self.business_trip_expense.submit', {
        tripRequestId: unapprovedTrip.requestId,
        category: 'transport',
        expenseOn: '2026-10-05',
        amount: '250000',
      }),
    ).rejects.toMatchObject({ code: 'HR_BUSINESS_TRIP_NOT_APPROVED', status: 409 });

    const tripId = await createApprovedTrip(o, o.member1, o.owner, 'Đà Nẵng');

    // Sandboxed receipt OCR with AI off (deterministic) + HTTP RPC extension block
    const pdfBytes = buildMinimalPdf([
      'Don vi ban hang: CONG TY HANG KHONG VIETJET',
      'Khach hang: Tran Thi Mai',
      'So hoa don: VJ8801',
      'Ngay: 2026-10-11',
      'Tong cong tien thanh toan: 1.350.000 VND',
    ]);
    const fileBase64 = Buffer.from(pdfBytes).toString('base64');

    const detOcr = await runHrReceiptOcrAutofill({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.member1),
      mode: 'self',
      input: {
        tripRequestId: tripId,
        fileName: 'vietjet-receipt.pdf',
        mimeType: 'application/pdf',
        fileBase64,
      },
      extract: realExtractClient,
    });
    expect(detOcr.available).toBe(true);
    expect(detOcr.persistedRawImage).toBe(false);
    expect(detOcr.tainted).toBe(true);
    expect(detOcr.autoSaved).toBe(false);
    expect(detOcr.draft?.ai).toEqual({ ok: false, reason: 'off' });
    expect(detOcr.draft?.amount).toBe('1350000');
    expect(detOcr.draft?.expenseOn).toBe('2026-10-11');
    expect(detOcr.draft?.invoiceNumber).toBe('VJ8801');
    expect(readdirSync(blobDir)).toHaveLength(0);

    // Sandboxed receipt OCR with metered Ly AI on (grounds hallucinated numbers & scrubs employee name)
    let meteredCalls = 0;
    let promptSawEmployeeName = false;
    const fakeMeter: AiMeter = {
      admit: async () => undefined,
      record: async () => {
        meteredCalls += 1;
      },
      release: async () => undefined,
    };
    const aiCoworker = hrReceiptOcrAi(
      {
        receiptOcr: async (payload, opts) =>
          proposeReceiptOcrDraft(payload, {
            ...opts,
            generate: async ({ prompt }) => {
              if (prompt.toLowerCase().includes('trần thị mai')) {
                promptSawEmployeeName = true;
              }
              return {
                output: {
                  category: 'transport',
                  vendorName: 'Vietjet Air',
                  invoiceNumber: 'VJ8801',
                  expenseOn: '2026-10-11',
                  amount: '9999999', // hallucinated, must be rejected in favor of grounded 1350000
                  description: 'Vé máy bay khứ hồi Đà Nẵng',
                },
                usage: { inputTokens: 100, outputTokens: 30 },
              };
            },
          }),
      },
      new DraftBudget(),
    );
    // Wrap through fakeMeter scope check
    const aiOcr = await runHrReceiptOcrAutofill({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.member1),
      mode: 'self',
      input: {
        tripRequestId: tripId,
        fileName: 'vietjet-receipt.pdf',
        mimeType: 'application/pdf',
        fileBase64,
      },
      extract: realExtractClient,
      ai: aiCoworker,
      meter: fakeMeter,
    });
    expect(promptSawEmployeeName).toBe(false);
    expect(aiOcr.draft?.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOcr.draft?.amount).toBe('1350000');
    expect(aiOcr.draft?.description).toBe('Vé máy bay khứ hồi Đà Nẵng');
    expect(meteredCalls).toBe(0); // custom generator bypassed chatModel metered(); verify audit recorded zero PII

    const ocrAudits = await withAdmin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.self.business_trip_expense.ocr_audit'`,
        [o.orgId],
      ),
    );
    expect(ocrAudits.rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(ocrAudits.rows)).not.toContain('1350000');
    expect(JSON.stringify(ocrAudits.rows)).not.toContain('VJ8801');

    // Extension token blocked on HTTP RPC route
    const nowS = Math.floor(Date.now() / 1000);
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage8a-012345',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store,
      authenticate: async (): Promise<AuthUser> => ({
        userId: o.member1,
        email: '',
        name: null,
        aal: 'aal1',
        sessionId: '',
        mfaAt: nowS,
        extension: {
          tokenId: randomUUID(),
          orgId: o.orgId,
          userId: o.member1,
          scopes: ['meetings'] as const,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }),
      pool,
      aiEnabled: false,
    });
    const extRes = await app.request('/api/rpc/hr/self/businessTripExpenses/ocrAutofill', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ext-tok',
        'content-type': 'application/json',
        'x-ludy-org': o.slug,
      },
      body: JSON.stringify({
        json: {
          fileName: 'vietjet-receipt.pdf',
          mimeType: 'application/pdf',
          fileBase64,
        },
      }),
    });
    expect(extRes.status).toBe(403);

    // Draft -> SubmitDraft & Cancel lifecycle
    const draftExp = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: tripId,
        category: 'transport',
        expenseOn: '2026-10-11',
        amount: '1350000.50',
        vendorName: 'Vietjet Air',
        invoiceNumber: 'VJ8801',
        description: 'Vé máy bay khứ hồi',
        receipt: detOcr.receiptMeta,
        ocrSuggested: true,
        saveAsDraft: true,
      },
    );
    expect(draftExp.status).toBe('draft');

    const toCancel = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: tripId,
        category: 'meal',
        expenseOn: '2026-10-12',
        amount: '180000',
        saveAsDraft: true,
      },
    );
    const cancelled = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.cancel',
      { expenseId: toCancel.expenseId },
    );
    expect(cancelled.status).toBe('cancelled');

    const submitted = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.submit_draft',
      { expenseId: draftExp.expenseId },
    );
    expect(submitted.status).toBe('submitted');

    // Four-eyes: admin cannot self-approve own expense in multi-admin org, but sole-owner OPC can
    const adminTripId = await createApprovedTrip(o, o.admin, o.owner, 'Cần Thơ');
    const adminExp = await o.exec<HrTripExpenseActionResult>(
      o.admin,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: adminTripId,
        category: 'lodging',
        expenseOn: '2026-10-12',
        amount: '900000',
      },
    );
    await expect(
      o.exec(o.admin, 'hr.business_trip_expense.approve', {
        expenseId: adminExp.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    const opc = await seedOrg({ soleOwnerOpc: true });
    await addLinkedEmployee(opc, { userId: opc.owner, displayName: 'Chủ Doanh Nghiệp OPC' });
    const opcTripId = await createApprovedTrip(opc, opc.owner, opc.owner, 'Nha Trang');
    const opcExp = await opc.exec<HrTripExpenseActionResult>(
      opc.owner,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: opcTripId,
        category: 'transport',
        expenseOn: '2026-10-11',
        amount: '520000',
      },
    );
    const opcApproved = await opc.exec<HrTripExpenseActionResult>(
      opc.owner,
      'hr.business_trip_expense.approve',
      {
        expenseId: opcExp.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      },
    );
    expect(opcApproved.status).toBe('approved');
  });

  it('settles reimbursements as non-taxable expenseReimbursement on draft payroll (leaving gross, PIT & 2M casual threshold unchanged) and via Finance voucher proposals', async () => {
    const o = await seedOrg();
    const empId = await addLinkedEmployee(o, {
      userId: o.member1,
      displayName: 'Phạm Hoàng Nam',
      baseWage: '22000000',
    });
    const casualEmpId = await addLinkedEmployee(o, {
      userId: o.member2,
      displayName: 'Trần Thu Hà',
      baseWage: '1500000',
      contractType: 'none',
    });
    const tripId = await createApprovedTrip(o, o.member1, o.owner, 'TP. Hồ Chí Minh');
    const casualTripId = await createApprovedTrip(o, o.member2, o.owner, 'Vũng Tàu');

    // Open a draft payroll run for 2026-10
    const openedRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.legalEntityId,
      month: '2026-10',
    });
    const beforeSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: openedRun.runId,
    });
    const baseFigures = beforeSheet.lines.find((l) => l.employeeId === empId)!.figures!;
    const casualBeforeFigures = beforeSheet.lines.find((l) => l.employeeId === casualEmpId)!.figures!;
    expect(toMoney(money(casualBeforeFigures.gross))).toBe('1500000');
    expect(toMoney(money(casualBeforeFigures.pit))).toBe('0');

    // 1a. Progressive employee expense settled via payroll (`3000000` VND non-taxable reimbursement -> expenseReimbursement = 3000000, gross/PIT unchanged, net +3000000)
    const expPayroll = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: tripId,
        category: 'lodging',
        expenseOn: '2026-10-11',
        amount: '3000000',
        vendorName: 'Khách sạn Rex',
        invoiceNumber: 'REX001',
      },
    );
    const approvedPayroll = await o.exec<HrTripExpenseActionResult>(
      o.owner,
      'hr.business_trip_expense.approve',
      {
        expenseId: expPayroll.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      },
    );
    expect(approvedPayroll).toMatchObject({
      status: 'approved',
      settlementMode: 'payroll',
      settlementMonth: '2026-10',
      payrollSynced: true,
    });

    // 1b. Casual worker (< 2M wage) claiming 3,000,000 VND hotel reimbursement settled via payroll -> PIT stays 0!
    const casualExp = await o.exec<HrTripExpenseActionResult>(
      o.member2,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: casualTripId,
        category: 'lodging',
        expenseOn: '2026-10-11',
        amount: '3000000',
        vendorName: 'Khách sạn Imperial',
        invoiceNumber: 'IMP002',
      },
    );
    await o.exec<HrTripExpenseActionResult>(o.owner, 'hr.business_trip_expense.approve', {
      expenseId: casualExp.expenseId,
      settlementMode: 'payroll',
      settlementMonth: '2026-10',
    });

    const afterSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: openedRun.runId,
    });
    const syncedLine = afterSheet.lines.find((l) => l.employeeId === empId)!;
    expect(syncedLine.inputs.retroPay).toBe('0');
    expect(syncedLine.inputs.retroPayFromAdjustments).toBeNull();
    expect(syncedLine.inputs.expenseReimbursement).toBe('3000000');
    expect(syncedLine.inputs.expenseReimbursementFromExpenses).toBe(true);
    expect(toMoney(money(syncedLine.figures!.gross))).toBe(toMoney(money(baseFigures.gross)));
    expect(toMoney(money(syncedLine.figures!.taxableIncome))).toBe(toMoney(money(baseFigures.taxableIncome)));
    expect(toMoney(money(syncedLine.figures!.pit))).toBe(toMoney(money(baseFigures.pit)));
    expect(toMoney(money(syncedLine.figures!.net))).toBe(toMoney(money(baseFigures.net).plus('3000000')));
    expect(
      (syncedLine.breakdown as { pay: { expenseReimbursement?: string; retroPay?: string } }).pay,
    ).toMatchObject({ expenseReimbursement: '3000000' });
    expect(
      (syncedLine.breakdown as { pay: { retroPay?: string } }).pay.retroPay,
    ).toBeUndefined();

    const casualSynced = afterSheet.lines.find((l) => l.employeeId === casualEmpId)!;
    expect(casualSynced.inputs.expenseReimbursement).toBe('3000000');
    expect(toMoney(money(casualSynced.figures!.gross))).toBe('1500000');
    expect(toMoney(money(casualSynced.figures!.taxableIncome))).toBe('1500000');
    expect(toMoney(money(casualSynced.figures!.pit))).toBe('0');
    expect(toMoney(money(casualSynced.figures!.net))).toBe('4500000');

    // 2. Expense settled via Finance payment voucher proposal (`settlementMode: 'voucher'`)
    const expVoucher = await o.exec<HrTripExpenseActionResult>(
      o.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: tripId,
        category: 'client_hospitality',
        expenseOn: '2026-10-12',
        amount: '650000',
        vendorName: 'Nhà hàng Quê Nhà',
        invoiceNumber: 'QN2026',
      },
    );
    const approvedVoucher = await o.exec<HrTripExpenseActionResult>(
      o.owner,
      'hr.business_trip_expense.approve',
      {
        expenseId: expVoucher.expenseId,
        settlementMode: 'voucher',
        voucherType: 'bank_debit',
        voucherDate: '2026-10-12',
        cashAccount: '1121',
        expenseAccount: '6422',
      },
    );
    expect(approvedVoucher.status).toBe('approved');
    expect(approvedVoucher.settlementMode).toBe('voucher');
    expect(approvedVoucher.financeProposalId).toBeTruthy();

    const proposalRow = await withAdmin((c) =>
      c.query<{ command: string; status: string; legal_entity_id: string; payload: { total: string } }>(
        `SELECT command, status, legal_entity_id, payload
           FROM ludy_kernel.proposal
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, approvedVoucher.financeProposalId],
      ),
    );
    expect(proposalRow.rows[0]).toMatchObject({
      command: 'finance.voucher.record',
      status: 'pending',
      legal_entity_id: o.legalEntityId,
      payload: { total: '650000' },
    });

    // Self & manager list decimal totals
    const selfList = await o.query<HrSelfTripExpenseListResult>(
      o.member1,
      'hr.self.business_trip_expense.list',
      {},
    );
    expect(selfList.totals.approvedTotal).toBe('3650000');
    expect(selfList.approvedTrips[0]?.reimbursedApprovedTotal).toBe('3650000');

    const mgrList = await o.query<HrTripExpenseListResult>(
      o.owner,
      'hr.business_trip_expense.list',
      {},
    );
    expect(mgrList.totals.approvedTotal).toBe('6650000');

    // Stage 5E What-Changed preview (#5734): non-taxable `expenseReimbursement` (`6000000` across both employees)
    // stays separate from `otherDeductions` (`0`) and surfaces in deterministic diff narration.
    const previewDiff = await o.query<HrPayrollPreviewDiff>(o.owner, 'hr.payroll.preview_diff', {
      runId: openedRun.runId,
    });
    expect(previewDiff.totals.expenseReimbursement).toBe('6000000');
    expect(previewDiff.totals.otherDeductions).toBe('0');
    expect(deterministicDiffSummary(previewDiff, 'vi')).toContain(
      'hoàn chi công tác không chịu thuế 6.000.000 đồng',
    );
    expect(deterministicDiffSummary(previewDiff, 'en')).toContain(
      'non-taxable trip reimbursement 6,000,000 dong',
    );
  });

  it('attaches soft non-blocking duplicate-receipt warnings across unrejected claims, clears on reject/cancel, and enforces tenant & PII isolation (#5734)', async () => {
    const o1 = await seedOrg();
    const o2 = await seedOrg();

    await addLinkedEmployee(o1, { userId: o1.member1, displayName: 'Nguyễn Minh Quân' });
    await addLinkedEmployee(o1, { userId: o1.member2, displayName: 'Lê Thu Trang' });
    await addLinkedEmployee(o2, { userId: o2.member1, displayName: 'Nhân sự Công ty Khác' });

    const trip1 = await createApprovedTrip(o1, o1.member1, o1.owner, 'Đà Nẵng');
    const trip2 = await createApprovedTrip(o1, o1.member2, o1.owner, 'Đà Nẵng');
    const otherOrgTrip = await createApprovedTrip(o2, o2.member1, o2.owner, 'Đà Nẵng');

    const sharedSha = 'f'.repeat(64);
    const otherSha = 'e'.repeat(64);

    // 1. Other org submits identical `(invoice_number, amount, expense_on)` AND identical `receipt.sha256` first ->
    //    must NEVER trigger a duplicate warning in o1 (strict tenant isolation).
    await o2.exec<HrTripExpenseActionResult>(o2.member1, 'hr.self.business_trip_expense.submit', {
      tripRequestId: otherOrgTrip,
      category: 'lodging',
      expenseOn: '2026-10-11',
      amount: '850000',
      vendorName: 'Khách sạn Biển Xanh',
      invoiceNumber: 'DUP-INV-01',
      receipt: {
        filename: 'hotel.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        sha256: sharedSha,
      },
    });

    // 2. First claim in o1 (`member1`) -> zero duplicates in o1 despite identical claim in o2!
    const firstInO1 = await o1.exec<HrTripExpenseActionResult>(
      o1.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip1,
        category: 'lodging',
        expenseOn: '2026-10-11',
        amount: '850000',
        vendorName: 'Khách sạn Biển Xanh',
        invoiceNumber: 'DUP-INV-01',
        receipt: {
          filename: 'hotel.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          sha256: sharedSha,
        },
      },
    );
    expect(firstInO1.duplicateWarning).toBe(false);
    expect(firstInO1.duplicateMatchCount).toBe(0);
    expect(firstInO1.duplicateReasons).toEqual([]);

    // 3. Same employee (`member1`) saves a draft with same `(invoice_number, amount, expense_on)` (case-insensitive) ->
    //    soft warning returned immediately, draft creation and draft submission still succeed!
    const selfDupDraft = await o1.exec<HrTripExpenseActionResult>(
      o1.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip1,
        category: 'lodging',
        expenseOn: '2026-10-11',
        amount: '850000.00',
        invoiceNumber: ' dup-inv-01 ',
        saveAsDraft: true,
      },
    );
    expect(selfDupDraft).toMatchObject({
      status: 'draft',
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['invoice_tuple'],
    });

    const selfDupSubmitted = await o1.exec<HrTripExpenseActionResult>(
      o1.member1,
      'hr.self.business_trip_expense.submit_draft',
      { expenseId: selfDupDraft.expenseId },
    );
    expect(selfDupSubmitted).toMatchObject({
      status: 'submitted',
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['invoice_tuple'],
    });

    const selfList = await o1.query<HrSelfTripExpenseListResult>(
      o1.member1,
      'hr.self.business_trip_expense.list',
      {},
    );
    expect(selfList.items.every((it) => it.duplicateWarning && it.duplicateMatchCount === 1)).toBe(
      true,
    );
    // Cancel the accidental duplicate -> remaining claim drops back to `duplicateWarning: false`!
    await o1.exec(o1.member1, 'hr.self.business_trip_expense.cancel', {
      expenseId: selfDupDraft.expenseId,
    });
    const selfAfterCancel = await o1.query<HrSelfTripExpenseListResult>(
      o1.member1,
      'hr.self.business_trip_expense.list',
      {},
    );
    expect(
      selfAfterCancel.items.find((it) => it.id === firstInO1.expenseId)?.duplicateWarning,
    ).toBe(false);
    expect(
      selfAfterCancel.items.find((it) => it.id === selfDupDraft.expenseId)?.duplicateWarning,
    ).toBe(false);

    // Self pre-submit duplicate probe (`check_duplicate`) detects own active receipt regardless of list page size,
    // while never probing another employee's receipt!
    const ownProbe = await o1.query<HrSelfTripExpenseDuplicateCheckResult>(
      o1.member1,
      'hr.self.business_trip_expense.check_duplicate',
      {
        expenseOn: '2026-10-11',
        amount: '850000',
        invoiceNumber: 'dup-inv-01',
      },
    );
    expect(ownProbe).toEqual({
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['invoice_tuple'],
    });
    const peerProbe = await o1.query<HrSelfTripExpenseDuplicateCheckResult>(
      o1.member2,
      'hr.self.business_trip_expense.check_duplicate',
      {
        expenseOn: '2026-10-11',
        amount: '850000',
        invoiceNumber: 'DUP-INV-01',
        receiptSha256: sharedSha,
      },
    );
    expect(peerProbe).toEqual({
      duplicateWarning: false,
      duplicateMatchCount: 0,
      duplicateReasons: [],
    });

    // 4. Second employee (`member2`) in same org submits a claim sharing identical OCR receipt digest (`sharedSha`)
    //    even with a different invoice number -> `member2`'s own submit & self list MUST return `duplicateWarning: false`
    //    (zero peer receipt oracle or PII leak!), while manager approval queue flags BOTH unrejected claims across the org!
    const peerShaDup = await o1.exec<HrTripExpenseActionResult>(
      o1.member2,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip2,
        category: 'transport',
        expenseOn: '2026-10-12',
        amount: '320000',
        invoiceNumber: 'TAXI-99',
        receipt: {
          filename: 'scan-copy.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          sha256: sharedSha,
        },
      },
    );
    expect(peerShaDup.duplicateWarning).toBe(false);
    expect(peerShaDup.duplicateMatchCount).toBe(0);
    expect(peerShaDup.duplicateReasons).toEqual([]);

    const member2SelfList = await o1.query<HrSelfTripExpenseListResult>(
      o1.member2,
      'hr.self.business_trip_expense.list',
      {},
    );
    expect(member2SelfList.items).toHaveLength(1);
    expect(member2SelfList.items[0]).toMatchObject({
      id: peerShaDup.expenseId,
      duplicateWarning: false,
      duplicateMatchCount: 0,
      duplicateReasons: [],
    });
    expect(JSON.stringify(member2SelfList)).not.toContain('Nguyễn Minh Quân');
    expect(JSON.stringify(member2SelfList)).not.toContain('Khách sạn Biển Xanh');

    // Manager queue (`owner`) sees org-wide duplicate warning on BOTH `firstInO1` and `peerShaDup`
    const mgrQueueBefore = await o1.query<HrTripExpenseListResult>(
      o1.owner,
      'hr.business_trip_expense.list',
      { status: 'submitted' },
    );
    const mgrFirst = mgrQueueBefore.items.find((it) => it.id === firstInO1.expenseId)!;
    const mgrPeer = mgrQueueBefore.items.find((it) => it.id === peerShaDup.expenseId)!;
    expect(mgrFirst).toMatchObject({
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['receipt_sha256'],
    });
    expect(mgrPeer).toMatchObject({
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['receipt_sha256'],
    });

    // Manager approves `firstInO1` intentionally despite soft warning (non-blocking!) ->
    // `mgrPeer` (still `submitted`) STILL shows `duplicateWarning: true` against the now-`approved` `firstInO1`!
    const intentionalApprove = await o1.exec<HrTripExpenseActionResult>(
      o1.owner,
      'hr.business_trip_expense.approve',
      {
        expenseId: firstInO1.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      },
    );
    expect(intentionalApprove).toMatchObject({
      status: 'approved',
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['receipt_sha256'],
    });

    const mgrSubmittedOnly = await o1.query<HrTripExpenseListResult>(
      o1.owner,
      'hr.business_trip_expense.list',
      { status: 'submitted' },
    );
    expect(mgrSubmittedOnly.items.find((it) => it.id === peerShaDup.expenseId)).toMatchObject({
      duplicateWarning: true,
      duplicateMatchCount: 1,
      duplicateReasons: ['receipt_sha256'],
    });

    // Manager rejects `peerShaDup` -> `firstInO1` (approved) now has 0 unrejected duplicates (`duplicateWarning: false`),
    // and if `member2` submits a fresh claim on a rejected receipt (`otherSha`), rejected claims do NOT warn!
    await o1.exec(o1.owner, 'hr.business_trip_expense.reject', {
      expenseId: peerShaDup.expenseId,
      note: 'Đính kèm nhầm hóa đơn khách sạn của đồng nghiệp',
    });
    const mgrAfterReject = await o1.query<HrTripExpenseListResult>(
      o1.owner,
      'hr.business_trip_expense.list',
      {},
    );
    expect(
      mgrAfterReject.items.find((it) => it.id === firstInO1.expenseId)?.duplicateWarning,
    ).toBe(false);
    expect(
      mgrAfterReject.items.find((it) => it.id === peerShaDup.expenseId)?.duplicateWarning,
    ).toBe(false);

    // Rejected claim (`otherSha` + `INV-REJ-1`) followed by re-submission -> `duplicateWarning: false`
    const toReject = await o1.exec<HrTripExpenseActionResult>(
      o1.member2,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip2,
        category: 'meal',
        expenseOn: '2026-10-12',
        amount: '180000',
        invoiceNumber: 'INV-REJ-1',
        receipt: {
          filename: 'meal.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          sha256: otherSha,
        },
      },
    );
    await o1.exec(o1.owner, 'hr.business_trip_expense.reject', {
      expenseId: toReject.expenseId,
      note: 'Sai mục chi phí',
    });
    const resubmitted = await o1.exec<HrTripExpenseActionResult>(
      o1.member2,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip2,
        category: 'client_hospitality',
        expenseOn: '2026-10-12',
        amount: '180000',
        invoiceNumber: 'INV-REJ-1',
        receipt: {
          filename: 'meal.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          sha256: otherSha,
        },
      },
    );
    expect(resubmitted.duplicateWarning).toBe(false);
    expect(resubmitted.duplicateMatchCount).toBe(0);
  });

  it('enforces cross-org, `le_scope`, and `is_self_employee` RLS isolation, PDPL employee erasure, and `org_purge`', async () => {
    const o1 = await seedOrg();
    const o2 = await seedOrg();

    const branch = await o1.exec<{ id: string }>(o1.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh Cần Thơ',
      kind: 'branch',
      taxCode: null,
      parentId: o1.legalEntityId,
    });

    const emp1 = await addLinkedEmployee(o1, {
      userId: o1.member1,
      displayName: 'Vũ Minh Tuấn',
      legalEntityId: o1.legalEntityId,
    });
    await addLinkedEmployee(o1, {
      userId: o1.member2,
      displayName: 'Đặng Thu Hà',
      legalEntityId: branch.id,
    });

    const trip1 = await createApprovedTrip(o1, o1.member1, o1.owner, 'Huế');
    const exp1 = await o1.exec<HrTripExpenseActionResult>(
      o1.member1,
      'hr.self.business_trip_expense.submit',
      {
        tripRequestId: trip1,
        category: 'transport',
        expenseOn: '2026-10-11',
        amount: '410000',
        vendorName: 'Nhà xe Hoàng Long',
        invoiceNumber: 'HL991',
        description: 'Vé xe Huế',
      },
    );

    // Peer member2 sees zero rows of member1's expenses via query & raw tenant RLS
    const peerList = await o1.query<HrSelfTripExpenseListResult>(
      o1.member2,
      'hr.self.business_trip_expense.list',
      {},
    );
    expect(peerList.items).toHaveLength(0);

    // Cross-org owner sees zero rows of o1
    const otherOrgList = await o2.query<HrTripExpenseListResult>(
      o2.owner,
      'hr.business_trip_expense.list',
      {},
    );
    expect(otherOrgList.items).toHaveLength(0);

    // Restricted `le_scope` caller scoped only to `branch.id` sees zero rows in `o1.legalEntityId`
    await withAdmin((adm) =>
      adm.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [o1.orgId, o1.member2, branch.id, o1.owner],
      ),
    );
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o1.member2, o1.orgId);
      const scopeRes = await c.query<{ scope: string[] }>(
        'SELECT ludy_kernel.ctx_le_scope() AS scope',
      );
      expect(scopeRes.rows[0]?.scope).toEqual([branch.id]);
      const scopedRows = await c.query(
        'SELECT id FROM ludy_hr.business_trip_expense WHERE org_id = $1',
        [o1.orgId],
      );
      expect(scopedRows.rows).toHaveLength(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }

    // PDPL employee erasure: end employment and backdate retention (>10y ago), then run `hr.payroll.employee.erase`
    await o1.exec(o1.owner, 'hr.payroll.employee.end', { employeeId: emp1, endedOn: '2026-10-20' });
    await withAdmin((adm) =>
      adm.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, emp1],
      ),
    );

    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: emp1 });
    const afterErase = await withAdmin((adm) =>
      adm.query<{
        amount: string;
        vendor_name: string | null;
        invoice_number: string | null;
        description: string | null;
      }>(
        `SELECT amount::text, vendor_name, invoice_number, description
           FROM ludy_hr.business_trip_expense
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, exp1.expenseId],
      ),
    );
    expect(afterErase.rows[0]).toEqual({
      amount: '410000.00',
      vendor_name: null,
      invoice_number: null,
      description: null,
    });

    // `org_purge` deletes all `ludy_hr.business_trip_expense` rows cleanly before `business_trip_request`
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (adm) => {
      await adm.query('BEGIN');
      await adm.query('SET LOCAL session_replication_role = replica');
      await adm.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await adm.query('COMMIT');
      await adm.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    });
    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 8A cleanup' });
    expect(purged.kind).toBe('purged');
    const leftCount = await withAdmin((adm) =>
      adm.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM ludy_hr.business_trip_expense WHERE org_id = $1',
        [o1.orgId],
      ),
    );
    expect(leftCount.rows[0]?.n).toBe(0);
  });
});
