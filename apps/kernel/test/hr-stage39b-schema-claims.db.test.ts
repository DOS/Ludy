// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B S39B-1 DB & ludy-extract integration tests (#10650, docs/plan/payroll.md section 39):
// 1. Zero-setup Vietnam SME default categories & soft-cap policies (`hr.staff_expense.policy.list`),
//    policy upsert/archive overrides (org-wide + branch-scoped), archived branch rejection, and role checks.
// 2. Self-service claim CRUD (`submit`, `update_draft`, `submit_draft`, `cancel`), receipt enforcement,
//    cross-table duplicate warning across `staff_expense_claim` + `business_trip_expense`, VAT invoice warning,
//    and sandboxed memory-only receipt OCR autofill (`runHrStaffExpenseOcrAutofill`, AI-off parity).
// 3. Branch-manager scoped approval queue (`hr.staff_expense.{list,approve,reject}`): strict branch isolation,
//    branch cap enforcement (`HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP`), zero payroll/salary field leakage,
//    anti-self-approval in multi-approver org vs sole-owner 1-person OPC self-approval (`selfApproved: true`).
// 4. DB-level mutual-exclusion double-payout constraints, single-shot settlement immutability,
//    cross-org/member/branch RLS, `DELETE false`, `mcp_sealed_closed`/`member_vy_sealed_closed`,
//    zero raw VND amounts in `audit_event`, PDPL erasure (`hr.payroll.employee.erase`), and `org_purge`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrSelfStaffExpenseDuplicateCheckResult,
  HrSelfStaffExpenseListResult,
  HrSelfTripSubmitResult,
  HrStaffExpenseActionResult,
  HrStaffExpenseListResult,
  HrStaffExpensePolicyActionResult,
  HrStaffExpensePolicyListResult,
  HrTripExpenseActionResult,
  HrWorkLocationView,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { runHrStaffExpenseOcrAutofill } from '../src/hr-receipt-ocr.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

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

suite('HR Stage 39B S39B-1 staff expense schema, policies, branch review, PDPL erasure & org_purge (#10650)', () => {
  const dbName = `ludy_test_hr39b1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://extract.local',
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      return Promise.resolve(extractApp.fetch(req));
    },
  });

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function expectSqlError(
    client: pg.PoolClient,
    queryText: string,
    values: unknown[],
    matcher: RegExp | Record<string, unknown>,
  ): Promise<void> {
    await client.query('SAVEPOINT expect_err');
    try {
      await expect(client.query(queryText, values)).rejects.toMatchObject(
        matcher instanceof RegExp ? { message: expect.stringMatching(matcher) } : matcher,
      );
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT expect_err');
      await client.query('RELEASE SAVEPOINT expect_err');
    }
  }

  async function withTenantUser<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'viewer',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', $3::text,
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [orgId, userId, role],
      );
      await client.query('SET LOCAL ROLE ludy_tenant');
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function setupMultiUserOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39b1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39b1.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const branchMgrA = await person('brmgra', 'Quan Ly Chi Nhanh A');
    const branchMgrB = await person('brmgrb', 'Quan Ly Chi Nhanh B');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const plainMember = await person('plain', 'Thanh Vien Chua Lien Ket');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39B-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, branchMgrA, branchMgrB, staffA, staffB, plainMember, viewer],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const locA = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
    });
    const locB = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
    });

    await exec(owner, 'hr.workLocation.setManager', {
      locationId: locA.id,
      managerUserId: branchMgrA,
    });
    await exec(owner, 'hr.workLocation.setManager', {
      locationId: locB.id,
      managerUserId: branchMgrB,
    });

    const empA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van An',
      homeLocationId: locA.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: staffA });

    const empB = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Binh',
      homeLocationId: locB.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: staffB });

    const empMgrA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Quan Ly Chi Nhanh A',
      homeLocationId: locA.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '22000000',
        region: 'I',
      },
    });
    const empMgrAId = empMgrA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empMgrAId, userId: branchMgrA });

    return {
      orgId,
      owner,
      admin,
      branchMgrA,
      branchMgrB,
      staffA,
      staffB,
      plainMember,
      viewer,
      locA,
      locB,
      empAId,
      empBId,
      empMgrAId,
      exec,
      query,
    };
  }

  async function setupSoleOwnerOpc() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr39b1-opc',
      subject: `opc-${tag}`,
      email: `opc-${tag}@hr39b1.test`,
      name: 'Chu OPC Mot Thanh Vien',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `OPC Stage 39B ${tag}`);
    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Chu OPC Mot Thanh Vien',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '25000000',
        region: 'I',
      },
    });
    const empOwnerId = empOwner.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });
    return { orgId, owner, empOwnerId, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (ADMIN) {
      const rootPool = new pg.Client({ connectionString: ADMIN });
      await rootPool.connect();
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('provides zero-setup VN SME defaults, supports policy overrides & archiving, and blocks unauthorized policy mutations', async () => {
    const o = await setupMultiUserOrg();

    const defaults = await o.query<HrStaffExpensePolicyListResult>(
      o.owner,
      'hr.staff_expense.policy.list',
      {},
    );
    expect(defaults.usingDefaults).toBe(true);
    expect(defaults.items).toHaveLength(6);
    expect(defaults.items.every((p) => p.isDefault && p.vatInvoiceThresholdVnd === '200000' && p.branchManagerMaxApproveVnd === '2000000')).toBe(true);

    // Branch manager and plain staff cannot upsert policies
    await expect(
      o.exec(o.branchMgrA, 'hr.staff_expense.policy.upsert', {
        category: 'transport_grab',
        branchManagerMaxApproveVnd: '5000000',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.staff_expense.policy.upsert', {
        category: 'transport_grab',
        branchManagerMaxApproveVnd: '5000000',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner upserts org-wide override + Branch A override for transport_grab
    const orgPolicy = await o.exec<HrStaffExpensePolicyActionResult>(
      o.owner,
      'hr.staff_expense.policy.upsert',
      {
        category: 'transport_grab',
        monthlySoftCapVnd: '3000000',
        branchManagerMaxApproveVnd: '1500000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: false,
      },
    );
    expect(orgPolicy.active).toBe(true);
    expect(orgPolicy.workLocationId).toBeNull();

    const branchPolicy = await o.exec<HrStaffExpensePolicyActionResult>(
      o.owner,
      'hr.staff_expense.policy.upsert',
      {
        workLocationId: o.locA.id,
        category: 'transport_grab',
        monthlySoftCapVnd: '2000000',
        branchManagerMaxApproveVnd: '1000000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: true,
      },
    );
    expect(branchPolicy.workLocationId).toBe(o.locA.id);

    const listedBranch = await o.query<HrStaffExpensePolicyListResult>(
      o.owner,
      'hr.staff_expense.policy.list',
      { workLocationId: o.locA.id },
    );
    expect(listedBranch.usingDefaults).toBe(false);
    const transportRow = listedBranch.items.find((p) => p.category === 'transport_grab');
    expect(transportRow).toMatchObject({
      workLocationId: o.locA.id,
      branchManagerMaxApproveVnd: '1000000',
      requireReceipt: true,
      isDefault: false,
    });

    // Archive branch policy -> falls back to org-wide override
    const archived = await o.exec<HrStaffExpensePolicyActionResult>(
      o.owner,
      'hr.staff_expense.policy.archive',
      { policyId: branchPolicy.policyId },
    );
    expect(archived.active).toBe(false);

    const afterArchive = await o.query<HrStaffExpensePolicyListResult>(
      o.owner,
      'hr.staff_expense.policy.list',
      { workLocationId: o.locA.id },
    );
    const transportFallback = afterArchive.items.find((p) => p.category === 'transport_grab');
    expect(transportFallback?.workLocationId).toBeNull();
    expect(transportFallback?.branchManagerMaxApproveVnd).toBe('1500000');
  });

  it('supports self-service draft/submit/cancel, receipt enforcement, cross-table duplicate check, and sandboxed memory-only OCR', async () => {
    const o = await setupMultiUserOrg();

    // Enforce receipt requirement for delivery_courier at Branch A
    await o.exec<HrStaffExpensePolicyActionResult>(o.owner, 'hr.staff_expense.policy.upsert', {
      workLocationId: o.locA.id,
      category: 'delivery_courier',
      branchManagerMaxApproveVnd: '2000000',
      vatInvoiceThresholdVnd: '200000',
      requireReceipt: true,
    });

    // Direct submit without receipt fails with 422 HR_STAFF_EXPENSE_RECEIPT_REQUIRED
    await expect(
      o.exec(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'delivery_courier',
        expenseOn: '2026-10-12',
        amount: '350000',
        vendorName: 'Giao Hang Nhanh',
        invoiceNumber: 'GHN-2026-01',
        saveAsDraft: false,
      }),
    ).rejects.toMatchObject({ code: 'HR_STAFF_EXPENSE_RECEIPT_REQUIRED', status: 422 });

    // Saving as draft without receipt is allowed, then editing draft to attach receipt and submitting succeeds
    const draft = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-10-12',
      amount: '350000',
      vendorName: 'Giao Hang Nhanh',
      invoiceNumber: 'GHN-2026-01',
      hasVatInvoice: false,
      description: 'Ship hang mau cho khach Q1',
      saveAsDraft: true,
    });
    expect(draft.status).toBe('draft');

    // Run sandboxed memory-only OCR autofill with AI off
    const pdfBytes = buildMinimalPdf([
      'Don vi ban hang: CONG TY CO PHAN DICH VU GIAO HANG NHANH',
      'So hoa don: GHN-2026-01',
      'Ngay: 2026-10-12',
      'Tong cong tien thanh toan: 350.000 VND',
    ]);
    const ocrResult = await runHrStaffExpenseOcrAutofill({
      runtime: rt,
      orgId: o.orgId,
      actor: asUser(o.staffA),
      input: {
        fileName: 'ghn-receipt.pdf',
        mimeType: 'application/pdf',
        fileBase64: Buffer.from(pdfBytes).toString('base64'),
      },
      extract: realExtractClient,
    });
    expect(ocrResult.available).toBe(true);
    expect(ocrResult.persistedRawImage).toBe(false);
    expect(ocrResult.tainted).toBe(true);
    expect(ocrResult.autoSaved).toBe(false);
    expect(ocrResult.draft?.ai).toEqual({ ok: false, reason: 'off' });
    expect(ocrResult.draft?.amount).toBe('350000');
    expect(ocrResult.draft?.invoiceNumber).toBe('GHN-2026-01');
    expect(store.blobs.size).toBe(0);

    // Invalid magic bytes rejected with 422
    await expect(
      runHrStaffExpenseOcrAutofill({
        runtime: rt,
        orgId: o.orgId,
        actor: asUser(o.staffA),
        input: {
          fileName: 'fake.pdf',
          mimeType: 'application/pdf',
          fileBase64: Buffer.from('not-a-pdf-payload').toString('base64'),
        },
        extract: realExtractClient,
      }),
    ).rejects.toMatchObject({ code: 'HR_RECEIPT_OCR_INVALID', status: 422 });

    // Attach receipt metadata via update_draft and submit_draft
    await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.update_draft', {
      claimId: draft.claimId,
      receipt: ocrResult.receiptMeta,
      ocrSuggested: true,
    });
    const submitted = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.submit_draft',
      { claimId: draft.claimId },
    );
    expect(submitted.status).toBe('submitted');

    // Duplicate check detects same invoice_number + receipt_sha256 on staff_expense_claim
    const dupStaff = await o.query<HrSelfStaffExpenseDuplicateCheckResult>(
      o.staffA,
      'hr.self.staff_expense.check_duplicate',
      {
        expenseOn: '2026-10-12',
        amount: '350000',
        vendorName: 'Giao Hang Nhanh',
        invoiceNumber: 'ghn-2026-01',
        receiptSha256: ocrResult.receiptMeta.sha256,
      },
    );
    expect(dupStaff.duplicateWarning).toBe(true);
    expect(dupStaff.duplicateReasons).toContain('invoice_tuple');
    expect(dupStaff.duplicateReasons).toContain('receipt_sha256');

    // Cross-table duplicate check: create an approved business trip + trip expense, then check from staff_expense
    const trip = await o.exec<HrSelfTripSubmitResult>(o.staffA, 'hr.self.business_trip.submit', {
      destination: 'Da Nang',
      startOn: '2026-10-14',
      endOn: '2026-10-15',
      purpose: 'Gap khach hang',
      estimatedAllowance: '1000000',
    });
    if (trip.status === 'pending_l1') {
      await o.exec(o.owner, 'hr.business_trip.approve_l1', { requestId: trip.requestId });
    }
    await o.exec(o.owner, 'hr.business_trip.approve_final', { requestId: trip.requestId });
    await o.exec<HrTripExpenseActionResult>(o.staffA, 'hr.self.business_trip_expense.submit', {
      tripRequestId: trip.requestId,
      category: 'transport',
      expenseOn: '2026-10-14',
      amount: '420000',
      vendorName: 'Grab Vietnam',
      invoiceNumber: 'GRB-CROSS-99',
    });

    const dupCrossTable = await o.query<HrSelfStaffExpenseDuplicateCheckResult>(
      o.staffA,
      'hr.self.staff_expense.check_duplicate',
      {
        expenseOn: '2026-10-14',
        amount: '420000',
        vendorName: 'Grab Vietnam',
        invoiceNumber: 'GRB-CROSS-99',
      },
    );
    expect(dupCrossTable.duplicateWarning).toBe(true);
    expect(dupCrossTable.duplicateReasons).toContain('invoice_tuple');

    // Self-list shows missingVatInvoiceWarning (>= 200k without VAT invoice) and totals
    const selfList = await o.query<HrSelfStaffExpenseListResult>(
      o.staffA,
      'hr.self.staff_expense.list',
      {},
    );
    expect(selfList.items).toHaveLength(1);
    expect(selfList.items[0]?.missingVatInvoiceWarning).toBe(true);
    expect(selfList.totals.submittedTotal).toBe('350000');

    // Cancel works on submitted claim
    const cancelled = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.cancel',
      { claimId: draft.claimId },
    );
    expect(cancelled.status).toBe('cancelled');
  });

  it('enforces branch-manager scope, branch approval cap, zero salary leakage, and anti-self-approval (with sole-owner OPC exception)', async () => {
    const o = await setupMultiUserOrg();

    // Staff A submits 2 claims at Branch A: 1.2M (within 2M cap) and 2.5M (above 2M cap)
    const claimAUnderCap = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'stationery_supplies',
        expenseOn: '2026-10-10',
        amount: '1200000',
        vendorName: 'Thien Long',
        invoiceNumber: 'TL-001',
        hasVatInvoice: true,
      },
    );
    const claimAOverCap = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'branch_petty_cash',
        expenseOn: '2026-10-11',
        amount: '2500000',
        vendorName: 'Dien Luc TPHCM',
        invoiceNumber: 'EVN-002',
        hasVatInvoice: true,
      },
    );
    // Staff B submits 1 claim at Branch B
    const claimB = await o.exec<HrStaffExpenseActionResult>(
      o.staffB,
      'hr.self.staff_expense.submit',
      {
        category: 'transport_grab',
        expenseOn: '2026-10-11',
        amount: '180000',
        vendorName: 'Grab',
      },
    );
    // Branch Manager A submits own claim at Branch A (must NOT self-approve in multi-approver org)
    const mgrOwnClaim = await o.exec<HrStaffExpenseActionResult>(
      o.branchMgrA,
      'hr.self.staff_expense.submit',
      {
        category: 'client_hospitality',
        expenseOn: '2026-10-11',
        amount: '500000',
        vendorName: 'Highlands Coffee',
      },
    );

    // Staff A cannot spoof workLocationId to Branch B on self-service submit
    await expect(
      o.exec(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'transport_grab',
        workLocationId: o.locB.id,
        expenseOn: '2026-10-12',
        amount: '150000',
        vendorName: 'Grab Spoof',
      }),
    ).rejects.toMatchObject({ code: 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN', status: 403 });

    // Staff A also saves a draft at Branch A; Branch Manager A must NOT see unsubmitted drafts
    const staffADraft = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'utilities_other',
        expenseOn: '2026-10-12',
        amount: '95000',
        vendorName: 'Draft Private Vendor',
        saveAsDraft: true,
      },
    );

    // Branch Manager A sees ONLY submitted Branch A claims, NEVER drafts or Branch B, and ZERO salary/payroll fields
    const queueA = await o.query<HrStaffExpenseListResult>(o.branchMgrA, 'hr.staff_expense.list', {});
    expect(queueA.scope).toBe('branch');
    expect(queueA.canManagePolicies).toBe(false);
    expect(queueA.managedLocationIds).toEqual([o.locA.id]);
    expect(queueA.items.map((i) => i.id).sort()).toEqual(
      [claimAUnderCap.claimId, claimAOverCap.claimId, mgrOwnClaim.claimId].sort(),
    );
    expect(queueA.items.some((i) => i.id === claimB.claimId)).toBe(false);
    expect(queueA.items.some((i) => i.id === staffADraft.claimId)).toBe(false);

    // Verify zero salary/payroll fields in branch manager payload
    const serializedQueue = JSON.stringify(queueA);
    for (const forbiddenKey of ['baseWage', 'base_wage', 'netPay', 'grossPay', 'bankAccount', '15000000', '22000000']) {
      expect(serializedQueue, forbiddenKey).not.toContain(forbiddenKey);
    }

    // Branch Manager A approves under-cap claim at Branch A -> OK
    const approvedA = await o.exec<HrStaffExpenseActionResult>(
      o.branchMgrA,
      'hr.staff_expense.approve',
      { claimId: claimAUnderCap.claimId, note: 'Da kiem tra chung tu tai CN Q1' },
    );
    expect(approvedA.status).toBe('approved');

    // Branch Manager A blocked from approving over-cap claim at Branch A -> 403 HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP
    await expect(
      o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: claimAOverCap.claimId }),
    ).rejects.toMatchObject({ code: 'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP', status: 403 });

    // Branch Manager A blocked from approving Branch B claim -> 403 HR_STAFF_EXPENSE_BRANCH_FORBIDDEN or 404 anti-IDOR
    await expect(
      o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: claimB.claimId }),
    ).rejects.toMatchObject({ status: 404 });

    // Branch Manager A blocked from self-approving own claim -> 403 HR_SELF_APPROVAL_BLOCKED
    await expect(
      o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: mgrOwnClaim.claimId }),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Owner approves over-cap Branch A claim and rejects Branch B claim
    const ownerApproved = await o.exec<HrStaffExpenseActionResult>(
      o.owner,
      'hr.staff_expense.approve',
      { claimId: claimAOverCap.claimId, note: 'Chu doanh nghiep duyet vuot han muc CN' },
    );
    expect(ownerApproved.status).toBe('approved');

    const ownerRejected = await o.exec<HrStaffExpenseActionResult>(
      o.owner,
      'hr.staff_expense.reject',
      { claimId: claimB.claimId, note: 'Thieu thong tin lo trinh' },
    );
    expect(ownerRejected.status).toBe('rejected');

    // Sole-owner 1-person OPC: sole owner CAN approve their own claim (`selfApproved: true`)
    const opc = await setupSoleOwnerOpc();
    const opcClaim = await opc.exec<HrStaffExpenseActionResult>(
      opc.owner,
      'hr.self.staff_expense.submit',
      {
        category: 'utilities_other',
        expenseOn: '2026-10-12',
        amount: '650000',
        vendorName: 'VNPT Internet',
        hasVatInvoice: true,
      },
    );
    const opcApproved = await opc.exec<HrStaffExpenseActionResult>(
      opc.owner,
      'hr.staff_expense.approve',
      { claimId: opcClaim.claimId },
    );
    expect(opcApproved.status).toBe('approved');
    expect(opcApproved.selfApproved).toBe(true);
  });

  it('enforces DB double-payout mutual exclusion, RLS isolation, zero raw VND in audit_event, PDPL erasure, and org_purge', async () => {
    const o1 = await setupMultiUserOrg();
    const o2 = await setupMultiUserOrg();

    // Create policy + 2 claims for Staff A (1 approved, 1 submitted)
    await o1.exec<HrStaffExpensePolicyActionResult>(o1.owner, 'hr.staff_expense.policy.upsert', {
      workLocationId: o1.locA.id,
      category: 'transport_grab',
      monthlySoftCapVnd: '2500000',
      branchManagerMaxApproveVnd: '2000000',
      vatInvoiceThresholdVnd: '200000',
      requireReceipt: false,
    });

    const approvedClaim = await o1.exec<HrStaffExpenseActionResult>(
      o1.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'transport_grab',
        expenseOn: '2026-10-10',
        amount: '475000',
        vendorName: 'Grab Secret Merchant',
        invoiceNumber: 'INV-PII-7788',
        description: 'Di gap khach hang VIP',
      },
    );
    await o1.exec(o1.owner, 'hr.staff_expense.approve', {
      claimId: approvedClaim.claimId,
      note: 'Duyet chi phi di chuyen',
    });

    const openClaim = await o1.exec<HrStaffExpenseActionResult>(
      o1.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'stationery_supplies',
        expenseOn: '2026-10-11',
        amount: '215000',
        vendorName: 'Fahasa PII',
        invoiceNumber: 'FHS-9900',
        description: 'Giay in A4',
      },
    );

    // 1. Direct SQL double-payout mutual exclusion & immutability
    const seededProposalId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
       VALUES ($1, $2, 'finance.cash_voucher.post', 'finance.cash_voucher.post', 'pending', 'Petty cash voucher test', '{}'::jsonb, ARRAY[$3::uuid], '[]'::jsonb)`,
      [o1.orgId, seededProposalId, o1.owner],
    );

    await withTenantUser(o1.orgId, o1.owner, 'owner', async (client) => {
      // Setting both payroll_run_id and finance_proposal_id violates CHECK/trigger
      await expectSqlError(
        client,
        `UPDATE ludy_hr.staff_expense_claim
            SET settlement_mode = 'finance_voucher',
                settlement_month = '2026-10',
                finance_proposal_id = $3,
                settled_at = now()
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, approvedClaim.claimId, seededProposalId],
        { code: '42501' },
      );

      // Single-shot finance_voucher settlement succeeds once
      await client.query(
        `UPDATE ludy_hr.staff_expense_claim
            SET settlement_mode = 'finance_voucher',
                finance_proposal_id = $3,
                settled_at = now()
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, approvedClaim.claimId, seededProposalId],
      );

      // Second settlement attempt (switching to payroll_reimbursement) fails closed
      await expectSqlError(
        client,
        `UPDATE ludy_hr.staff_expense_claim
            SET settlement_mode = 'payroll_reimbursement',
                settlement_month = '2026-10',
                finance_proposal_id = NULL
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, approvedClaim.claimId],
        /HR_STAFF_EXPENSE_SETTLEMENT_IMMUTABLE/,
      );

      // Direct DELETE fails closed (DELETE false / revoke)
      await expectSqlError(
        client,
        `DELETE FROM ludy_hr.staff_expense_claim WHERE org_id = $1 AND id = $2`,
        [o1.orgId, approvedClaim.claimId],
        { code: '42501' },
      );
    });

    // 2. Direct SQL RLS: cross-org owner, plain unlinked member, viewer, and Staff B see 0 rows of Staff A's claims
    for (const [orgIdCheck, userIdCheck, roleCheck] of [
      [o2.orgId, o2.owner, 'owner'],
      [o1.orgId, o1.plainMember, 'member'],
      [o1.orgId, o1.viewer, 'viewer'],
      [o1.orgId, o1.staffB, 'member'],
      [o1.orgId, o1.branchMgrB, 'member'],
    ] as const) {
      await withTenantUser(orgIdCheck, userIdCheck, roleCheck, async (client) => {
        const res = await client.query(
          `SELECT id FROM ludy_hr.staff_expense_claim WHERE org_id = $1`,
          [o1.orgId],
        );
        expect(res.rows).toEqual([]);
      });
    }

    // 3. Zero raw VND amounts or merchant PII in audit_event for all staff_expense commands
    const audits = await adminPool.query<{ command: string; row_text: string }>(
      `SELECT command, audit_event::text AS row_text
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND (command LIKE 'hr.staff_expense.%' OR command LIKE 'hr.self.staff_expense.%')`,
      [o1.orgId],
    );
    expect(audits.rows.length).toBeGreaterThan(0);
    for (const row of audits.rows) {
      for (const forbidden of ['475000', '215000', '2500000', 'Grab Secret Merchant', 'INV-PII-7788', 'Fahasa PII']) {
        expect(row.row_text, `${row.command} leaked ${forbidden}`).not.toContain(forbidden);
      }
    }

    // 4. PDPL erasure (`hr.payroll.employee.erase`): cancels open claims, scrubs PII while preserving amount
    await o1.exec(o1.owner, 'hr.payroll.employee.end', {
      employeeId: o1.empAId,
      endedOn: '2026-10-20',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o1.orgId, o1.empAId],
    );
    await o1.exec(o1.owner, 'hr.payroll.employee.erase', { employeeId: o1.empAId });

    const afterErase = await adminPool.query<{
      id: string;
      status: string;
      amount: string;
      vendor_name: string | null;
      invoice_number: string | null;
      description: string | null;
      decision_note: string | null;
    }>(
      `SELECT id, status, amount::text, vendor_name, invoice_number, description, decision_note
         FROM ludy_hr.staff_expense_claim
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY id`,
      [o1.orgId, o1.empAId],
    );
    const byId = new Map(afterErase.rows.map((r) => [r.id, r]));
    expect(byId.get(approvedClaim.claimId)).toEqual({
      id: approvedClaim.claimId,
      status: 'approved',
      amount: '475000.00',
      vendor_name: null,
      invoice_number: null,
      description: null,
      decision_note: null,
    });
    expect(byId.get(openClaim.claimId)).toEqual({
      id: openClaim.claimId,
      status: 'cancelled',
      amount: '215000.00',
      vendor_name: null,
      invoice_number: null,
      description: null,
      decision_note: null,
    });

    // Post-erasure submission by Staff A is rejected (erased employee is unlinked -> 403 HR_SELF_NOT_LINKED)
    await expect(
      o1.exec(o1.staffA, 'hr.self.staff_expense.submit', {
        category: 'transport_grab',
        expenseOn: '2026-10-25',
        amount: '100000',
      }),
    ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });

    // 5. `ludy_kernel.org_purge` cleans up both staff_expense_claim and staff_expense_policy
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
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
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 39B-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.staff_expense_claim', 'ludy_hr.staff_expense_policy']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o1.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
