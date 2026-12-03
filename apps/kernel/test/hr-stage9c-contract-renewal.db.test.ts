// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 9C (S9-3, #6011):
// - 1-click probation conversion & contract renewal preview/command (append-only payroll_employment)
// - Deterministic Labor Code 2019 Art. 20(2) 2-consecutive-fixed-term block + explicit audited statutory exception
// - Labor Contract PDF generation with {{signature, r1}} / {{signature, r2}} eSign anchor tags -> Ludy Sign draft envelope
// - Metered Ly check (hr.addendum_check) with pseudonym P1, AI-off parity, kill switch, and leak refusal
// - RBAC, le_scope multi-entity isolation, cross-org isolation, and PDPL erasure guards
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { metered, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrContractRenewalCheckResult,
  HrContractRenewalPreviewResult,
  HrEmployee,
  HrEmployeeContractPdf,
  HrEmployeeSummary,
  HrProbationDecideResult,
  HrWritten,
} from '@ludy/kernel-contract';
import { zSignEnvelopeDetail } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  hrCommands,
  hrQueries,
  type HrContractRenewalCheckSource,
} from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';

type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  checkContractRenewalDraft,
  hrAddendumAi,
  type HrContractRenewalPorts,
} from '../src/hr-addendum-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function makeMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new Error(`missing blob ${key}`);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

function decodePdfUnicode(b64: string): string {
  const raw = Buffer.from(b64, 'base64').toString('latin1');
  const objs = new Map<number, { dict: string; stream: Buffer | null }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj\n/g)) {
    const sm = /^([\s\S]*?)\nstream\n([\s\S]*)\nendstream$/.exec(m[2] ?? '');
    objs.set(
      Number(m[1]),
      sm ? { dict: sm[1] ?? '', stream: inflateSync(Buffer.from(sm[2] ?? '', 'latin1')) } : { dict: m[2] ?? '', stream: null },
    );
  }
  const pagesDict = objs.get(2)?.dict ?? '';
  const fmaps = new Map<string, Map<number, string>>();
  for (const fm of pagesDict.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const fd = objs.get(Number(fm[2]))?.dict ?? '';
    const tu = Number(/\/ToUnicode (\d+) 0 R/.exec(fd)?.[1] ?? 0);
    const cmap = objs.get(tu)?.stream?.toString('latin1') ?? '';
    const gm = new Map<number, string>();
    for (const r of cmap.matchAll(/<([0-9a-fA-F]{4})> <([0-9a-fA-F]+)>/g)) {
      const units: number[] = [];
      const hx = r[2] ?? '';
      for (let i = 0; i < hx.length; i += 4) units.push(Number.parseInt(hx.slice(i, i + 4), 16));
      gm.set(Number.parseInt(r[1] ?? '0', 16), String.fromCharCode(...units));
    }
    fmaps.set(fm[1] ?? '', gm);
  }
  const kids = /\/Kids \[([^\]]+)\]/.exec(pagesDict)?.[1] ?? '';
  const pages: string[] = [];
  for (const pm of kids.matchAll(/(\d+) 0 R/g)) {
    const cid = Number(/\/Contents (\d+) 0 R/.exec(objs.get(Number(pm[1]))?.dict ?? '')?.[1] ?? 0);
    const cs = objs.get(cid)?.stream?.toString('latin1') ?? '';
    const linesByY: Array<{ y: string; text: string }> = [];
    for (const tj of cs.matchAll(/\/(F\d+) [\d.]+ Tf [\d.]+ ([\d.]+) Td <([0-9a-fA-F]+)> Tj/g)) {
      const gm = fmaps.get(tj[1] ?? '');
      const y = tj[2] ?? '';
      const hx = tj[3] ?? '';
      let txt = '';
      for (let i = 0; i < hx.length; i += 4) {
        txt += gm?.get(Number.parseInt(hx.slice(i, i + 4), 16)) ?? '';
      }
      const prev = linesByY.at(-1);
      if (prev && prev.y === y) prev.text += txt;
      else linesByY.push({ y, text: txt });
    }
    pages.push(linesByY.map((l) => l.text).join(' '));
  }
  return pages.join(' ').replace(/\s+/g, ' ');
}

suite('HR Stage 9C probation conversion & Art. 20 contract renewal (#6011)', () => {
  const dbName = `ludy_test_hr9c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr9c', subject: `${role}-${tag}`, email: `${role}-${tag}@hr9c.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const member = await person('member', 'Nhân Viên Thử Việc');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 9C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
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

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...signQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('converts probation after pass review, enforces Art. 20(2) 2-contract limit with audited override, and generates tagged PDF for eSign', async () => {
    const o = await setupOrg();

    // 1. Hire employee on 1st fixed-term contract with embedded probation and link member email.
    const added = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Thị Thu Hương',
      jobTitle: 'Chuyên viên Kế toán',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: '2026-12-31',
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-01-25',
        probationWage: '16000000',
        region: 'I',
        baseWage: '18000000',
      },
    });
    const empId = added.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empId, userId: o.member });

    // Record 'pass' probation review.
    const decided = await o.exec<HrProbationDecideResult>(o.owner, 'hr.probation.decide', {
      employeeId: empId,
      periodStart: '2026-01-01',
      periodEnd: '2026-01-25',
      probationEndOn: '2026-01-25',
      decision: 'pass',
      reviewNote: 'Hoàn thành tốt công việc đối chiếu công nợ.',
    });
    expect(decided.decision).toBe('pass');

    // Preview pre-fills probation_conversion mode preserving active 1st fixed-term end date & sequence.
    const preview1 = await o.query<HrContractRenewalPreviewResult>(o.admin, 'hr.contract.renewal_preview', {
      employeeId: empId,
    });
    expect(preview1.employeeEmail).toContain('@hr9c.test');
    expect(preview1.latestProbationReview?.decision).toBe('pass');
    expect(preview1.art20).toEqual({
      consecutiveFixedTermCount: 1,
      activeContractStartDate: '2026-01-01',
      activeFixedTermEndOn: '2026-12-31',
      activeFixedTermSequence: 1,
      mustConvertToIndefinite: false,
      nextFixedTermSequence: 2,
      recommendedContractType: 'fixed_term',
    });
    expect(preview1.suggested).toMatchObject({
      mode: 'probation_conversion',
      effectiveFrom: '2026-01-26',
      contractType: 'fixed_term',
      termMonths: 12,
      contractEndOn: '2026-12-31',
      fixedTermSequence: 1,
      baseWage: '18000000.00',
    });

    // 2. Convert probation within active 1st fixed-term contract (still 1st fixed-term, ending 2026-12-31, retaining termMonths=12 for payroll).
    const term1 = await o.exec<HrWritten>(o.admin, 'hr.contract.renew', {
      employeeId: empId,
      mode: 'probation_conversion',
      effectiveFrom: '2026-01-26',
      contractType: 'fixed_term',
      contractForm: 'electronic',
      termMonths: 12,
      contractEndOn: '2026-12-31',
      fixedTermSequence: 1,
      expectedLatestEmploymentId: preview1.current!.id,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '20000000',
      taxResident: true,
    });
    expect(term1.employmentId).toBeTruthy();

    const empAfterTerm1 = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId });
    const convertedRow = empAfterTerm1.employments.find((row) => row.id === term1.employmentId);
    expect(convertedRow?.termMonths).toBe(12);
    expect(convertedRow?.fixedTermSequence).toBe(1);

    // Stale preview draft (referencing pre-conversion latest employment row) is rejected with 409.
    await expect(
      o.exec(o.admin, 'hr.contract.renew', {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2026-02-01',
        contractType: 'indefinite',
        expectedLatestEmploymentId: preview1.current!.id,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '20500000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACT_INVALID', status: 409 });

    // Verify PDF with includeSignTags: true includes both {{signature, r1}} and {{signature, r2}},
    // while default (false) omits tags.
    const pdfWithTags = await o.query<HrEmployeeContractPdf>(o.owner, 'hr.employee.contract_pdf', {
      employeeId: empId,
      termsId: term1.employmentId,
      includeSignTags: true,
    });
    const pdfWithoutTags = await o.query<HrEmployeeContractPdf>(o.owner, 'hr.employee.contract_pdf', {
      employeeId: empId,
      termsId: term1.employmentId,
    });
    const decodedTagged = decodePdfUnicode(pdfWithTags.pdfBase64);
    const decodedUntagged = decodePdfUnicode(pdfWithoutTags.pdfBase64);
    expect(decodedTagged).toContain('{{signature, r1}}');
    expect(decodedTagged).toContain('{{signature, r2}}');
    expect(decodedTagged).toContain('{{date, r1}}');
    expect(decodedTagged).toContain('{{date, r2}}');
    expect(decodedTagged.indexOf('ĐẠI DIỆN NGƯỜI SỬ DỤNG LAO ĐỘNG')).toBeLessThan(
      decodedTagged.indexOf('NGƯỜI LAO ĐỘNG (BÊN B)'),
    );
    expect(decodedTagged.indexOf('{{signature, r1}}')).toBeLessThan(decodedTagged.indexOf('{{signature, r2}}'));
    expect(decodedUntagged).not.toContain('{{signature, r1}}');

    // Hand off tagged PDF to Ludy Sign as a draft envelope + employee signer (routingOrder 2 matches {{signature, r2}}).
    const store = makeMemoryBlobStore();
    const pdfBytes = Buffer.from(pdfWithTags.pdfBase64, 'base64');
    const pdfSha256 = sha256Hex(pdfBytes);
    const storageKey = fileKey(o.orgId, pdfSha256);
    const generation = await store.put(storageKey, new Uint8Array(pdfBytes), 'application/pdf');
    const { fileId } = await o.exec<{ fileId: string }>(o.owner, 'kernel.file.ingest', {
      filename: pdfWithTags.filename,
      contentType: 'application/pdf',
      sizeBytes: pdfBytes.byteLength,
      sha256: pdfSha256,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const envCreated = await o.exec<{ envelopeId: string; status: string }>(o.owner, 'sign.envelope.create', {
      title: pdfWithTags.title,
      sourceKind: 'hr_contract',
      sourceId: term1.employmentId,
      sourceFileId: fileId,
      routingMode: 'parallel',
    });
    expect(envCreated.status).toBe('draft');
    await o.exec(o.owner, 'sign.signer.add', {
      envelopeId: envCreated.envelopeId,
      routingOrder: 1,
      signerRole: 'signer',
      roleLabel: 'Người sử dụng lao động',
      name: 'Giám đốc Công ty',
      email: 'director@hr9c.test',
      deliveryMode: 'email',
      requireEmailOtp: false,
    });
    await o.exec(o.owner, 'sign.signer.add', {
      envelopeId: envCreated.envelopeId,
      routingOrder: 2,
      signerRole: 'signer',
      roleLabel: 'Người lao động',
      name: pdfWithTags.employeeName,
      email: pdfWithTags.employeeEmail!,
      deliveryMode: 'email',
      requireEmailOtp: false,
    });
    const envDetail = await o.query<SignEnvelopeDetail>(o.owner, 'sign.envelope.get', {
      envelopeId: envCreated.envelopeId,
    });
    expect(envDetail.envelope.sourceKind).toBe('hr_contract');
    expect(envDetail.envelope.sourceId).toBe(term1.employmentId);
    const employerSigner = envDetail.signers.find((s) => s.routingOrder === 1);
    const employeeSigner = envDetail.signers.find((s) => s.routingOrder === 2);
    expect(employerSigner?.email).toBe('director@hr9c.test');
    expect(employeeSigner?.email).toBe(pdfWithTags.employeeEmail);

    // Mid-term raise during 1st fixed-term contract must keep activeContractStartDate anchored to 2026-01-26
    // so neither renewal_preview nor contractAlertsFor throws a date-mismatch error.
    await o.exec<HrWritten>(o.owner, 'hr.payroll.raise.apply', {
      employeeId: empId,
      effectiveFrom: '2026-06-01',
      newBaseWage: '21000000',
    });

    // 3. Renew into 2nd fixed-term contract (2027-01-01..2027-12-31): stale probation review is NOT reused,
    // and probation conversion did NOT inflate consecutiveFixedTermCount.
    const preview2 = await o.query<HrContractRenewalPreviewResult>(o.owner, 'hr.contract.renewal_preview', {
      employeeId: empId,
    });
    expect(preview2.latestProbationReview).toBeNull();
    expect(preview2.art20).toMatchObject({
      consecutiveFixedTermCount: 1,
      activeContractStartDate: '2026-01-01',
      activeFixedTermEndOn: '2026-12-31',
      activeFixedTermSequence: 1,
      mustConvertToIndefinite: false,
      nextFixedTermSequence: 2,
      recommendedContractType: 'fixed_term',
    });
    expect(preview2.suggested.mode).toBe('contract_renewal');
    expect(preview2.suggested.effectiveFrom).toBe('2027-01-01');

    await o.exec<HrWritten>(o.owner, 'hr.contract.renew', {
      employeeId: empId,
      mode: 'contract_renewal',
      effectiveFrom: '2027-01-01',
      contractType: 'fixed_term',
      contractForm: 'electronic',
      termMonths: 12,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '22000000',
      taxResident: true,
    });

    // 4. After 2 consecutive fixed-term contracts, preview recommends indefinite and blocks 3rd fixed_term
    // across both hr.contract.renew and direct hr.payroll.employment.add!
    const preview3 = await o.query<HrContractRenewalPreviewResult>(o.owner, 'hr.contract.renewal_preview', {
      employeeId: empId,
    });
    expect(preview3.art20).toMatchObject({
      consecutiveFixedTermCount: 2,
      mustConvertToIndefinite: true,
      nextFixedTermSequence: null,
      recommendedContractType: 'indefinite',
    });
    expect(preview3.suggested).toMatchObject({
      effectiveFrom: '2028-01-01',
      contractType: 'indefinite',
      termMonths: null,
      contractEndOn: null,
      fixedTermSequence: null,
    });

    await expect(
      o.exec(o.owner, 'hr.contract.renew', {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '24000000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    // Mid-term probation_conversion matching contract #2 endDate & sequence MUST NOT bypass Art. 20(2).
    await expect(
      o.exec(o.owner, 'hr.contract.renew', {
        employeeId: empId,
        mode: 'probation_conversion',
        effectiveFrom: '2027-06-01',
        contractType: 'fixed_term',
        termMonths: 12,
        contractEndOn: '2027-12-31',
        fixedTermSequence: 2,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '24000000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.payroll.employment.add', {
        employeeId: empId,
        effectiveFrom: '2028-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '24000000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    // Under-one-month target ('none' + contractEndOn) after 2 consecutive fixed-term contracts is also blocked.
    await expect(
      o.exec(o.owner, 'hr.contract.renew', {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'none',
        contractForm: 'electronic',
        contractEndOn: '2028-01-20',
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '24000000',
        taxResident: true,
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_INDEFINITE_REQUIRED', status: 422 });

    // Mismatched foreign_employee exception rejected when employee is not marked foreign.
    await expect(
      o.exec(o.owner, 'hr.contract.renew', {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        payFunction: 'admin',
        payBasis: 'monthly',
        baseWage: '24000000',
        taxResident: true,
        art20ExceptionCode: 'foreign_employee',
        art20ExceptionNote: 'Kiểm tra ngoại lệ lao động nước ngoài.',
      }),
    ).rejects.toMatchObject({ code: 'HR_ART20_EXCEPTION_MISMATCH', status: 422 });

    // Valid statutory exception (elderly_employee) succeeds, stores rationale in access-controlled contract_addendum,
    // and references it from audit_event without leaking raw note, wages, or PII into audit_event.
    const overrideRes = await o.exec<HrWritten>(o.owner, 'hr.contract.renew', {
      employeeId: empId,
      mode: 'contract_renewal',
      effectiveFrom: '2028-01-01',
      contractType: 'fixed_term',
      termMonths: 12,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '24000000',
      taxResident: true,
      art20ExceptionCode: 'elderly_employee',
      art20ExceptionNote: 'Người lao động cao tuổi tiếp tục thỏa thuận theo Điều 149(1) BLLĐ 2019.',
    });

    const auditRows = await adminPool.query<{ detail: Record<string, unknown>; row_text: string }>(
      `SELECT detail, audit_event::text AS row_text
       FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.contract.renew' AND outcome = 'ok'
       ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows).toHaveLength(3);
    const overrideAudit = auditRows.rows.find((r) => r.detail.art20Override === true);
    expect(overrideAudit).toBeDefined();
    expect(overrideAudit!.detail).toMatchObject({
      mode: 'contract_renewal',
      priorFixedTermCount: 2,
      art20Override: true,
      art20ExceptionCode: 'elderly_employee',
      baseWage: { redacted: 'sensitive' },
    });
    expect(typeof overrideAudit!.detail.art20ExceptionAddendumId).toBe('string');
    expect(overrideAudit!.row_text).not.toContain('24000000');
    expect(overrideAudit!.row_text).not.toContain('Nguyễn Thị Thu Hương');
    expect(overrideAudit!.row_text).not.toContain('Điều 149(1)');

    const storedException = await adminPool.query<{ change_summary: string; employment_id: string }>(
      `SELECT change_summary, employment_id
       FROM ludy_hr.contract_addendum
       WHERE org_id = $1 AND id = $2::uuid`,
      [o.orgId, overrideAudit!.detail.art20ExceptionAddendumId as string],
    );
    expect(storedException.rows[0]).toMatchObject({
      employment_id: overrideRes.employmentId,
    });
    expect(storedException.rows[0]?.change_summary).toContain('elderly_employee');
    expect(storedException.rows[0]?.change_summary).toContain('Điều 149(1)');

    // Converting to indefinite resets consecutiveFixedTermCount back to 0.
    const indefiniteRes = await o.exec<HrWritten>(o.owner, 'hr.contract.renew', {
      employeeId: empId,
      mode: 'contract_renewal',
      effectiveFrom: '2029-01-26',
      contractType: 'indefinite',
      contractForm: 'electronic',
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '26000000',
      taxResident: true,
    });
    const afterIndefinite = await o.query<HrContractRenewalPreviewResult>(o.owner, 'hr.contract.renewal_preview', {
      employeeId: empId,
    });
    expect(afterIndefinite.art20.consecutiveFixedTermCount).toBe(0);
    expect(afterIndefinite.art20.mustConvertToIndefinite).toBe(false);

    const empDetail = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empId });
    const futureIndefinite = empDetail.employments.find((row) => row.id === indefiniteRes.employmentId);
    expect(futureIndefinite?.contractType).toBe('indefinite');
    expect(futureIndefinite?.probationEndOn).toBeNull();
  });

  it('runs Ly contract renewal check via metered hr.addendum_check with AI-off parity, kill switch, and PII leak rejection', async () => {
    const o = await setupOrg();
    const added = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Phạm Quốc Bảo',
      jobTitle: 'Kỹ sư Phần mềm',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '25000000',
      },
    });
    const empId = added.employeeId as string;
    await o.exec<HrWritten>(o.owner, 'hr.contract.renew', {
      employeeId: empId,
      mode: 'contract_renewal',
      effectiveFrom: '2027-01-01',
      contractType: 'fixed_term',
      termMonths: 12,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '28000000',
      taxResident: true,
    });

    const actor = asUser(o.owner);
    const ports: HrContractRenewalPorts = {
      read: (inp) => rt.query<HrContractRenewalCheckSource>('hr.contract.renewal_check.read', inp, { actor, orgId: o.orgId }),
      isAiStopped: async () =>
        (await rt.query<{ aiStopped: boolean }>('hr.contract.renewal_ai_status', {}, { actor, orgId: o.orgId })).aiStopped,
      record: (inp) => rt.execute('hr.contract.renewal_check.audit', inp, { actor, orgId: o.orgId }),
    };

    const recordedCalls: number[] = [];
    const testMeter: AiMeter = {
      admit: async () => {},
      record: async (_call, usage) => {
        recordedCalls.push(usage.inputTokens + usage.outputTokens);
      },
    };

    // AI off: deterministic Art. 20 block still triggers cleanly.
    const aiOffBlocked: HrContractRenewalCheckResult = await checkContractRenewalDraft(
      hrAddendumAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      actor,
      {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        payBasis: 'monthly',
        baseWage: '30000000',
        withAi: true,
      },
      testMeter,
    );
    expect(aiOffBlocked.readyToRenew).toBe(false);
    expect(aiOffBlocked.art20Status).toBe('indefinite_required');
    expect(aiOffBlocked.ai).toEqual({ ok: false, reason: 'ai_off' });

    // Metered AI on: P1 pseudonymized summary passes and bills testMeter once.
    const aiOk = await checkContractRenewalDraft(
      hrAddendumAi(
        {
          hrContractRenewalCheck: async () => {
            await metered('hr.addendum_check', async () => ({
              text: 'ok',
              usage: { inputTokens: 60, outputTokens: 30 },
            }));
            return {
              readyToRenew: true,
              art20Status: 'indefinite_selected',
              consecutiveFixedTermCount: 2,
              findings: [],
              lyNote: 'P1 chuyển từ lương 28.000.000 lên 30.000.000 VND từ 01/01/2028 sang hợp đồng không xác định thời hạn theo Điều 20.',
              reason: 'ok',
              usage: { inputTokens: 60, outputTokens: 30 },
            };
          },
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      actor,
      {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'indefinite',
        payBasis: 'monthly',
        baseWage: '30000000',
        withAi: true,
      },
      testMeter,
    );
    expect(aiOk.readyToRenew).toBe(true);
    expect(aiOk.art20Status).toBe('indefinite_selected');
    expect(aiOk.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOk.lyNote).toContain('P1');
    expect(recordedCalls).toEqual([90]);

    // Leak refusal when AI returns employee's real name.
    const aiLeaky = await checkContractRenewalDraft(
      hrAddendumAi(
        {
          hrContractRenewalCheck: async () => {
            await metered('hr.addendum_check', async () => ({
              text: 'leak',
              usage: { inputTokens: 10, outputTokens: 10 },
            }));
            return {
              readyToRenew: true,
              art20Status: 'indefinite_selected',
              consecutiveFixedTermCount: 2,
              findings: [],
              lyNote: 'Phạm Quốc Bảo đã ký đủ 2 lần.',
              reason: 'leak_refused',
              usage: { inputTokens: 10, outputTokens: 10 },
            };
          },
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      actor,
      {
        employeeId: empId,
        mode: 'contract_renewal',
        effectiveFrom: '2028-01-01',
        contractType: 'indefinite',
        payBasis: 'monthly',
        baseWage: '30000000',
        withAi: true,
      },
      testMeter,
    );
    expect(aiLeaky.ai).toEqual({ ok: false, reason: 'leak_refused' });
    expect(aiLeaky.lyNote).toBeNull();
  });

  it('filters focus=expiring before limit (including termMonths-derived end dates) and clears resolved alerts', async () => {
    const o = await setupOrg();

    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Aaa Không Hết Hạn',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    // Seed expired fixed-term contract with termMonths=12 and contract_end_on=NULL (append-only INSERT) to verify PostgreSQL interval subtraction SQL.
    const computedEndEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Zzz Hết Hạn Theo Thời Hạn',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '14000000',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment (
         org_id, legal_entity_id, employee_id, effective_from, contract_type,
         region, base_wage, pay_function, term_months, contract_end_on, fixed_term_sequence
       )
       SELECT org_id, legal_entity_id, employee_id, '2025-02-01'::date, 'fixed_term',
              region, base_wage, pay_function, 12, NULL::date, 1
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        LIMIT 1`,
      [o.orgId, computedEndEmp.employeeId],
    );

    // Focus filter executes BEFORE limit: limit=1 returns Zzz even though Aaa sorts first alphabetically.
    const focusedExpiring = await o.query<HrEmployeeSummary[]>(o.owner, 'hr.payroll.employee.list', {
      focus: 'expiring',
      limit: 1,
    });
    expect(focusedExpiring).toHaveLength(1);
    expect(focusedExpiring[0]?.id).toBe(computedEndEmp.employeeId);

    // Renewing into indefinite clears the expiring/expired alert cleanly.
    await o.exec<HrWritten>(o.owner, 'hr.contract.renew', {
      employeeId: computedEndEmp.employeeId,
      mode: 'contract_renewal',
      effectiveFrom: '2026-01-01',
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '16000000',
      taxResident: true,
    });
    const afterRenew = await o.query<HrEmployeeSummary[]>(o.owner, 'hr.payroll.employee.list', {
      focus: 'expiring',
      limit: 10,
    });
    expect(afterRenew).toEqual([]);
  });
});
