// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 43 (S43-1, #12518, docs/plan/payroll.md section 45):
// - VN + Global (USD) preview parity via calculatePayroll / calculateGlobalPayroll
// - Mid-month payrollEffectiveMonth & exact decimal.js midMonthProRataDelta
// - Effective-dated lifecycle (create -> approve -> scheduled -> cancel / reject / apply_due)
// - MFA step-up (aal2 <= 300s) & self-approval block on pay changes / high-risk changes
// - Arbitrary-depth transitive manager cycle detection (3+ hops) & cross-entity manager guard
// - Atomic contract addendum draft creation & eSign anti-double-sync guard (both orderings)
// - Multi-source hr.timeline.get with org baseCurrency and strict salary-free projection
// - PDPL employee.erase redaction + direct-report manager nullification + org_purge FK safety
// - Zero raw salary amounts or PII in WORM ludy_kernel.audit_event
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAddendumEsignSyncResult,
  HrAddendumPdfResult,
  HrEmployeeErased,
  HrJobPayChangeApplyDueResult,
  HrJobPayChangeListResult,
  HrJobPayChangePreviewResult,
  HrJobPayChangeView,
  HrTimelineResult,
  HrWritten,
} from '@ludy/kernel-contract';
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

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

/** Runs `work` with `Date` pinned to `isoTimestamp` (default 10:00 Vietnam time on `YYYY-MM-DD`). */
async function withVietnamClock<T>(dateOrTimestamp: string, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(dateOrTimestamp.includes('T') ? dateOrTimestamp : `${dateOrTimestamp}T03:00:00Z`));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

suite('HR Stage 43 S43-1 Job & Pay Change Engine, Timeline & eSign Anti-Double-Sync (#12518)', () => {
  const dbName = `ludy_test_hr43s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = makeMemoryBlobStore();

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

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr43s1',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr43s1.test`,
        name,
      });

    const owner = await person('owner', 'Org Owner S43');
    const admin = await person('admin', 'Org Admin S43');
    const member = await person('member', 'Org Member S43');
    const viewer = await person('viewer', 'Org Viewer S43');

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S43 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    return { orgId, legalEntityId, owner, admin, member, viewer, exec, query };
  }

  async function ingestAddendumPdfAndCreateEnvelope(
    o: Awaited<ReturnType<typeof setupOrg>>,
    actorId: string,
    addendumId: string,
  ): Promise<{ fileId: string; envelopeId: string }> {
    const pdf = await o.query<HrAddendumPdfResult>(actorId, 'hr.addendum.pdf', {
      addendumId,
      includeSignTags: true,
    });
    const pdfBytes = Buffer.from(pdf.pdfBase64, 'base64');
    const storageKey = fileKey(o.orgId, pdf.sha256);
    const generation = await store.put(storageKey, new Uint8Array(pdfBytes), 'application/pdf');
    const { fileId } = await o.exec<{ fileId: string }>(actorId, 'kernel.file.ingest', {
      filename: pdf.filename,
      contentType: 'application/pdf',
      sizeBytes: pdfBytes.byteLength,
      sha256: pdf.sha256,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const env = await o.exec<{ envelopeId: string }>(actorId, 'sign.envelope.create', {
      title: `Addendum ${addendumId.slice(0, 8)}`,
      sourceKind: 'hr_contract',
      sourceId: addendumId,
      sourceFileId: fileId,
      routingMode: 'sequential',
    });
    return { fileId, envelopeId: env.envelopeId };
  }

  async function markEnvelopeCompleted(orgId: string, envelopeId: string, sealedFileId: string): Promise<void> {
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_sign.envelope
            SET status = 'completed',
                sealed_file_id = $2
          WHERE org_id = $1 AND id = $3`,
        [orgId, sealedFileId, envelopeId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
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
      commands: [...kernelCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...signQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('previews VN & Global (USD) pay changes with mid-month pro-rata estimate and deterministic risk flags', async () => {
    // 1. Vietnam org preview + mid-month pro-rata delta + risk flags
    const vn = await setupOrg('vn-prev');
    const empVn = await vn.exec<HrWritten>(
      vn.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Minh Quân',
        jobTitle: 'Kỹ sư Phần mềm',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(vn.owner),
    );
    const empVnId = empVn.employeeId as string;

    const midMonthPreview = await vn.query<HrJobPayChangePreviewResult>(vn.owner, 'hr.job_pay_change.preview', {
      employeeId: empVnId,
      changeKind: 'raise',
      effectiveOn: '2026-06-15',
      newBaseWage: '20000000',
    });
    expect(midMonthPreview.localizationPack).toBe('vn');
    expect(midMonthPreview.currency).toBe('VND');
    expect(midMonthPreview.hasPayChange).toBe(true);
    expect(midMonthPreview.payrollEffectiveMonth).toBe('2026-07');
    expect(midMonthPreview.isMidMonth).toBe(true);
    // (20,000,000 - 15,000,000) * (30 - 15 + 1) / 30 = 2,666,666.666... -> 2666667 VND
    expect(midMonthPreview.midMonthProRataDelta).toBe('2666667');
    expect(midMonthPreview.before.gross).toBe('15000000');
    expect(midMonthPreview.after.gross).toBe('20000000');
    expect(midMonthPreview.deltas.gross).toBe('5000000');
    expect(Number(midMonthPreview.after.employerStatutoryCost)).toBeGreaterThan(0);
    expect(Number(midMonthPreview.deltas.totalEmployerCost)).toBeGreaterThan(5000000);
    expect(midMonthPreview.requiresStepUpMfa).toBe(true);
    expect(midMonthPreview.riskFindings.some((f) => f.code === 'mid_month_effective_proration')).toBe(true);
    expect(midMonthPreview.riskFindings.some((f) => f.code === 'extreme_pay_delta')).toBe(true);

    // First-of-month effective date: same month, zero pro-rata delta
    const firstDayPreview = await vn.query<HrJobPayChangePreviewResult>(vn.owner, 'hr.job_pay_change.preview', {
      employeeId: empVnId,
      changeKind: 'raise',
      effectiveOn: '2026-07-01',
      newBaseWage: '16500000',
    });
    expect(firstDayPreview.payrollEffectiveMonth).toBe('2026-07');
    expect(firstDayPreview.isMidMonth).toBe(false);
    expect(firstDayPreview.midMonthProRataDelta).toBe('0');
    expect(firstDayPreview.riskFindings.some((f) => f.severity === 'blocking')).toBe(false);

    // Below regional minimum wage + pay decrease triggers blocking finding + pay reduction warning
    const lowWagePreview = await vn.query<HrJobPayChangePreviewResult>(vn.owner, 'hr.job_pay_change.preview', {
      employeeId: empVnId,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-07-01',
      newBaseWage: '3000000',
    });
    expect(
      lowWagePreview.riskFindings.some((f) => f.code === 'below_regional_min_wage' && f.severity === 'blocking'),
    ).toBe(true);
    expect(lowWagePreview.riskFindings.some((f) => f.code === 'pay_reduction')).toBe(true);

    // 2. Global (USD) org preview via calculateGlobalPayroll with active global_deduction_rule
    const us = await setupOrg('us-prev', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const empUs = await us.exec<HrWritten>(
      us.owner,
      'hr.payroll.employee.add',
      {
        legalEntityId: us.legalEntityId,
        displayName: 'Alice Global',
        jobTitle: 'Product Engineer',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '5000.00',
        },
      },
      asMfa(us.owner),
    );
    const empUsId = empUs.employeeId as string;

    await us.exec(
      us.owner,
      'hr.globalDeduction.rule.upsert',
      {
        legalEntityId: us.legalEntityId,
        code: 'FED_WHT',
        label: 'Federal Withholding',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        ratePct: '10',
        appliesToAll: true,
      },
      asMfa(us.owner),
    );
    await us.exec(
      us.owner,
      'hr.globalDeduction.rule.upsert',
      {
        legalEntityId: us.legalEntityId,
        code: 'HEALTH_E1',
        label: 'Health Insurance Plan',
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: '150.50',
        appliesToAll: false,
        employeeId: empUsId,
      },
      asMfa(us.owner),
    );

    const globalPreview = await us.query<HrJobPayChangePreviewResult>(us.owner, 'hr.job_pay_change.preview', {
      employeeId: empUsId,
      changeKind: 'raise',
      effectiveOn: '2026-06-15',
      newBaseWage: '6000.00',
    });
    expect(globalPreview.localizationPack).toBe('global');
    expect(globalPreview.currency).toBe('USD');
    expect(globalPreview.payrollEffectiveMonth).toBe('2026-07');
    expect(globalPreview.isMidMonth).toBe(true);
    // (6000 - 5000) * 16 / 30 = 533.333... -> 533.33 USD
    expect(globalPreview.midMonthProRataDelta).toBe('533.33');
    expect(globalPreview.before).toEqual({
      payBasis: 'monthly',
      baseWage: '5000.00',
      hourlyRate: null,
      pieceRate: null,
      gross: '5000.00',
      employeeDeductions: '150.50',
      taxWithholding: '500.00',
      net: '4349.50',
      employerStatutoryCost: '0',
      totalEmployerCost: '5000.00',
    });
    expect(globalPreview.after).toEqual({
      payBasis: 'monthly',
      baseWage: '6000.00',
      hourlyRate: null,
      pieceRate: null,
      gross: '6000.00',
      employeeDeductions: '150.50',
      taxWithholding: '600.00',
      net: '5249.50',
      employerStatutoryCost: '0',
      totalEmployerCost: '6000.00',
    });
    expect(globalPreview.deltas.gross).toBe('1000.00');
    expect(globalPreview.deltas.net).toBe('900.00');
    expect(globalPreview.deltas.employerStatutoryCost).toBe('0');
    expect(globalPreview.deltas.totalEmployerCost).toBe('1000.00');

    // Global timeline must report org currency USD (never hardcoded VND)
    const usTimeline = await us.query<HrTimelineResult>(us.owner, 'hr.timeline.get', { employeeId: empUsId });
    expect(usTimeline.currency).toBe('USD');
    expect(usTimeline.salaryVisible).toBe(true);
    expect(usTimeline.events[0]?.subtitle).toContain('USD');
    expect(usTimeline.events[0]?.subtitle).not.toContain('VND');
  });

  it('enforces effective-dated lifecycle, MFA step-up, self-approval block, DB terminal write-guard, and RLS', async () => {
    const o = await setupOrg('lifecycle');
    const o2 = await setupOrg('lifecycle-other');

    const emp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Trần Gia Huy',
        jobTitle: 'Nhân viên Kinh doanh',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empId = emp.employeeId as string;

    // 1. Future pay change stays scheduled until effective_on and requires fresh MFA + non-creator approver
    const chg1 = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'promotion',
      effectiveOn: '2030-09-01',
      newJobTitle: 'Trưởng nhóm Kinh doanh',
      newBaseWage: '19000000',
      reasonCode: 'annual_review',
      note: 'Secret salary note 19000000 for Trần Gia Huy',
    });
    expect(chg1.status).toBe('pending_approval');
    expect(chg1.previousBaseWage).toBe('15000000');
    expect(chg1.newBaseWage).toBe('19000000');
    expect(chg1.previousJobTitle).toBe('Nhân viên Kinh doanh');
    expect(chg1.newJobTitle).toBe('Trưởng nhóm Kinh doanh');

    // Non-managers and cross-org users are denied at runtime and via RLS
    await expect(o.query(o.member, 'hr.job_pay_change.list', { employeeId: empId })).rejects.toMatchObject({
      status: 403,
    });
    await expect(o.query(o.viewer, 'hr.job_pay_change.list', { employeeId: empId })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      o2.exec(o2.owner, 'hr.job_pay_change.cancel', { changeId: chg1.id }),
    ).rejects.toMatchObject({ status: 404 });

    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o.member, o.orgId);
      const rlsRows = await c.query(`SELECT id FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1`, [o.orgId]);
      expect(rlsRows.rows).toHaveLength(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }

    // Approve without MFA -> 403 STEP_UP_REQUIRED
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: chg1.id }, asUser(o.admin)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Self-approval by creator even with fresh MFA -> 403 HR_SELF_APPROVAL_BLOCKED
    await expect(
      o.exec(o.owner, 'hr.job_pay_change.approve', { changeId: chg1.id }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Non-creator admin with fresh MFA -> scheduled (not applied yet because effectiveOn is in the future)
    const approved1 = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: chg1.id, decisionNote: 'Approved Q3 promotion for Trần Gia Huy' },
      asMfa(o.admin),
    );
    expect(approved1.status).toBe('scheduled');
    expect(approved1.appliedEmploymentId).toBeNull();

    // Cancel scheduled change -> cancelled (terminal)
    const cancelled1 = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.cancel', {
      changeId: chg1.id,
      decisionNote: 'Postponed',
    });
    expect(cancelled1.status).toBe('cancelled');

    // Terminal DB write-guard rejects mutating cancelled row
    await expect(
      adminPool.query(
        `UPDATE ludy_hr.employee_lifecycle_change SET status = 'scheduled' WHERE org_id = $1 AND id = $2`,
        [o.orgId, chg1.id],
      ),
    ).rejects.toThrow(/HR_LIFECYCLE_CHANGE_TERMINAL/);

    // 2. Reject flow
    const chg2 = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'title_change',
      effectiveOn: '2030-09-15',
      newJobTitle: 'Chuyên viên Cao cấp',
    });
    const rejected2 = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.reject', {
      changeId: chg2.id,
      decisionNote: 'Not aligned with org chart',
    });
    expect(rejected2.status).toBe('rejected');

    // 3. Scheduled -> apply_due flow
    const chg3 = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'promotion',
      effectiveOn: '2030-08-01',
      newJobTitle: 'Trưởng phòng Kinh doanh',
      newBaseWage: '22000000',
      reasonCode: 'promotion_2026',
    });
    const scheduled3 = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: chg3.id },
      asMfa(o.admin),
    );
    expect(scheduled3.status).toBe('scheduled');

    const beforeDue = await withVietnamClock('2030-07-31', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-07-31',
        employeeId: empId,
      }),
    );
    expect(beforeDue.appliedCount).toBe(0);

    const onDue = await withVietnamClock('2030-08-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-08-01',
        employeeId: empId,
      }),
    );
    expect(onDue.appliedCount).toBe(1);
    expect(onDue.skippedConflictCount).toBe(0);
    expect(onDue.items[0]?.outcome).toBe('applied');
    expect(onDue.items[0]?.appliedEmploymentId).toBeTruthy();

    const { rows: empRows } = await adminPool.query<{ job_title: string | null }>(
      `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    expect(empRows[0]?.job_title).toBe('Trưởng phòng Kinh doanh');

    const { rows: terms } = await adminPool.query<{ effective_from: string; base_wage: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, base_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_from ASC`,
      [o.orgId, empId],
    );
    expect(terms.map((t) => [t.effective_from, Number(t.base_wage)])).toEqual([
      ['2026-01-01', 15000000],
      ['2030-08-01', 22000000],
    ]);

    const listed = await o.query<HrJobPayChangeListResult>(o.owner, 'hr.job_pay_change.list', {
      employeeId: empId,
    });
    expect(listed.items).toHaveLength(3);

    // 4. WORM audit_event hygiene: zero raw salary amounts or PII in audit_event detail
    const { rows: auditRows } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command LIKE 'hr.job_pay_change.%'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(5);
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain('15000000');
    expect(serializedAudit).not.toContain('19000000');
    expect(serializedAudit).not.toContain('22000000');
    expect(serializedAudit).not.toContain('Trần Gia Huy');
    expect(serializedAudit).not.toContain('Secret salary note');
  });

  it('blocks arbitrary-depth transitive manager cycles (3+ hops) and cross-entity manager assignments', async () => {
    const o = await setupOrg('mgr-cycle');

    const [branchEntity] = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh B', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows;
    const branchId = branchEntity!.id;

    const addEmp = async (name: string, legalEntityId = o.legalEntityId) => {
      const res = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          legalEntityId,
          displayName: name,
          jobTitle: 'Staff',
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '12000000',
          },
        },
        asMfa(o.owner),
      );
      return res.employeeId as string;
    };

    const empA = await addEmp('Emp A');
    const empB = await addEmp('Emp B');
    const empC = await addEmp('Emp C');
    const empD = await addEmp('Emp D');
    const empOtherEntity = await addEmp('Emp Entity B', branchId);

    // Self-manager blocked
    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empA,
        changeKind: 'manager_change',
        effectiveOn: '2026-05-01',
        newManagerEmployeeId: empA,
      }),
    ).rejects.toMatchObject({ code: 'HR_MANAGER_CYCLE_DETECTED', status: 409 });

    // Cross-entity manager blocked (400)
    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empA,
        changeKind: 'manager_change',
        effectiveOn: '2026-05-01',
        newManagerEmployeeId: empOtherEntity,
      }),
    ).rejects.toMatchObject({ code: 'HR_MANAGER_CROSS_ENTITY', status: 400 });

    // Build 4-node reporting chain: D -> C -> B -> A (future effective date applied via apply_due)
    const assignManager = async (subordinateId: string, managerId: string) => {
      const created = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId: subordinateId,
        changeKind: 'manager_change',
        effectiveOn: '2030-05-01',
        newManagerEmployeeId: managerId,
      });
      await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: created.id }, asMfa(o.admin));
      await withVietnamClock('2030-05-01', () =>
        o.exec(o.admin, 'hr.job_pay_change.apply_due', {
          asOfDate: '2030-05-01',
          changeId: created.id,
        }),
      );
    };

    await assignManager(empB, empA);
    await assignManager(empC, empB);
    await assignManager(empD, empC);

    // Setting A -> D creates a 4-hop transitive cycle (A -> D -> C -> B -> A) and MUST reject 409!
    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empA,
        changeKind: 'manager_change',
        effectiveOn: '2030-06-01',
        newManagerEmployeeId: empD,
      }),
    ).rejects.toMatchObject({ code: 'HR_MANAGER_CYCLE_DETECTED', status: 409 });

    // Also prove apply_due catches a cycle when two mutually referencing changes are both scheduled before either applies
    const empX = await addEmp('Emp X');
    const empY = await addEmp('Emp Y');
    const chgXY = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empX,
      changeKind: 'manager_change',
      effectiveOn: '2030-06-01',
      newManagerEmployeeId: empY,
    });
    const chgYX = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empY,
      changeKind: 'manager_change',
      effectiveOn: '2030-06-01',
      newManagerEmployeeId: empX,
    });
    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: chgXY.id }, asMfa(o.admin));
    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: chgYX.id }, asMfa(o.admin));

    const batchCycle = await withVietnamClock('2030-06-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-06-01',
      }),
    );
    expect(batchCycle.appliedCount).toBe(1);
    expect(batchCycle.skippedConflictCount).toBe(1);
    expect(batchCycle.items.some((i) => i.outcome === 'skipped_conflict' && i.errorCode === 'HR_MANAGER_CYCLE_DETECTED')).toBe(
      true,
    );
  });

  it('creates atomic addendum draft and enforces eSign anti-double-sync in both execution orders', async () => {
    const o = await setupOrg('esign-dedupe');

    const emp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Lê Hoàng Nam',
        jobTitle: 'Chuyên viên',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empId = emp.employeeId as string;

    // Ordering A: lifecycle change applies FIRST, then eSign addendum syncs LATER -> zero duplicate employment rows
    const changeA = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'raise',
      effectiveOn: '2030-06-01',
      newJobTitle: 'Chuyên viên Chính',
      newBaseWage: '18000000',
      createAddendumDraft: true,
      addendumNumber: 'PL-S43-A',
    });
    expect(changeA.contractAddendumId).toBeTruthy();
    const addendumAId = changeA.contractAddendumId as string;

    // Lifecycle-linked addendum locks effectiveOn / pay / title from drifting via hr.addendum.update
    await expect(
      o.exec(o.owner, 'hr.addendum.update', {
        addendumId: addendumAId,
        effectiveOn: '2030-09-01',
      }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_LINKED_TERMS_LOCKED', status: 409 });

    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: changeA.id }, asMfa(o.admin));
    const applyA = await withVietnamClock('2030-06-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-06-01',
        changeId: changeA.id,
      }),
    );
    expect(applyA.appliedCount).toBe(1);
    const appliedEmpAId = applyA.items[0]!.appliedEmploymentId!;

    await o.exec(o.owner, 'hr.addendum.issue', { addendumId: addendumAId });
    const envA = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, addendumAId);
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: addendumAId,
      signEnvelopeId: envA.envelopeId,
    });
    await markEnvelopeCompleted(o.orgId, envA.envelopeId, envA.fileId);

    const syncA = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: addendumAId,
    });
    expect(syncA.syncedCount).toBe(1);
    expect(syncA.items[0]?.syncedEmploymentId).toBe(appliedEmpAId);

    const { rows: termsAfterA } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empId],
    );
    expect(termsAfterA).toHaveLength(2); // initial + strictly 1 row for 2030-06-01

    // Ordering B: eSign addendum syncs FIRST while lifecycle change is future-dated (2030-07-01) with a newJobTitle.
    // eSign sync inserts strictly 1 payroll_employment row and keeps the lifecycle change scheduled so apply_due
    // applies newJobTitle on effectiveOn while reusing synced_employment_id with zero duplicate employment rows.
    const changeB = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'promotion',
      effectiveOn: '2030-07-01',
      newJobTitle: 'Trưởng nhóm',
      newBaseWage: '21000000',
      createAddendumDraft: true,
      addendumNumber: 'PL-S43-B',
    });
    const addendumBId = changeB.contractAddendumId as string;

    await o.exec(o.owner, 'hr.addendum.issue', { addendumId: addendumBId });
    const envB = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, addendumBId);
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId: addendumBId,
      signEnvelopeId: envB.envelopeId,
    });
    await markEnvelopeCompleted(o.orgId, envB.envelopeId, envB.fileId);

    // Must refuse eSign sync while linked lifecycle change is still pending_approval (prevents R3 MFA bypass).
    await expect(
      o.exec(o.admin, 'hr.addendum.esign.sync', { addendumId: addendumBId }),
    ).rejects.toMatchObject({ code: 'HR_ADDENDUM_LINKED_CHANGE_NOT_APPROVED', status: 409 });

    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: changeB.id }, asMfa(o.admin));

    const syncB = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId: addendumBId,
    });
    expect(syncB.syncedCount).toBe(1);
    const syncedEmpBId = syncB.items[0]!.syncedEmploymentId!;

    // Must refuse cancelling changeB now that its linked addendum already synced payroll_employment.
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: changeB.id }),
    ).rejects.toMatchObject({ code: 'HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED', status: 409 });

    const applyB = await withVietnamClock('2030-07-01', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-07-01',
        changeId: changeB.id,
      }),
    );
    expect(applyB.appliedCount).toBe(1);
    expect(applyB.items[0]?.appliedEmploymentId).toBe(syncedEmpBId);

    const { rows: empAfterB } = await adminPool.query<{ job_title: string | null }>(
      `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    expect(empAfterB[0]?.job_title).toBe('Trưởng nhóm');

    const { rows: changeBRows } = await adminPool.query<{ status: string; applied_employment_id: string | null }>(
      `SELECT status, applied_employment_id FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
      [o.orgId, changeB.id],
    );
    expect(changeBRows[0]).toEqual({
      status: 'applied',
      applied_employment_id: syncedEmpBId,
    });

    const { rows: termsAfterB } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empId],
    );
    expect(termsAfterB).toHaveLength(3); // initial + A + B, zero duplicates
  });

  it('aggregates multi-source hr.timeline.get with salary-free projection, PDPL employee.erase, and org_purge FK safety', async () => {
    const o = await setupOrg('timeline-pdpl');

    const mgr = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Phạm Quốc Bảo',
        jobTitle: 'Quản lý Vận hành',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '25000000',
        },
      },
      asMfa(o.owner),
    );
    const mgrId = mgr.employeeId as string;

    const report = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Đỗ Lan Anh',
        jobTitle: 'Nhân viên Vận hành',
        employment: {
          effectiveFrom: '2026-01-15',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '14000000',
        },
      },
      asMfa(o.owner),
    );
    const reportId = report.employeeId as string;

    // Assign mgr as report's manager (immediate apply on approve since 2026-02-01 <= today)
    const mgrAssign = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: reportId,
      changeKind: 'manager_change',
      effectiveOn: '2026-02-01',
      newManagerEmployeeId: mgrId,
    });
    const mgrAssignApproved = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: mgrAssign.id },
      asMfa(o.admin),
    );
    if (mgrAssignApproved.status === 'scheduled') {
      await o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2026-02-01', changeId: mgrAssign.id });
    }

    // Create probation, issued addendum, scheduled + pending lifecycle changes, recognition, and offboarding on mgr
    await o.exec(o.owner, 'hr.probation.decide', {
      employeeId: mgrId,
      periodStart: '2026-01-01',
      periodEnd: '2026-03-01',
      probationEndOn: '2026-03-01',
      decision: 'pass',
      reviewNote: 'Passed probation',
    });

    const appliedChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: mgrId,
      changeKind: 'raise',
      effectiveOn: '2030-04-01',
      newBaseWage: '28000000',
      note: 'Sensitive appraisal comment',
      createAddendumDraft: true,
      addendumNumber: 'PL-TL-01',
    });
    await o.exec(o.owner, 'hr.addendum.issue', { addendumId: appliedChange.contractAddendumId! });
    await o.exec(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: appliedChange.id, decisionNote: 'Sensitive approval note' },
      asMfa(o.admin),
    );
    await withVietnamClock('2030-04-01', () =>
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2030-04-01', changeId: appliedChange.id }),
    );

    const pendingChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: mgrId,
      changeKind: 'title_change',
      effectiveOn: '2030-10-01',
      newJobTitle: 'Giám đốc Vận hành',
      note: 'Pending title change note',
    });

    await o.exec(o.admin, 'hr.recognition_discipline.create', {
      employeeId: mgrId,
      entryKind: 'recognition',
      title: 'Khen thưởng xuất sắc Q2',
      summary: 'Hoàn thành vượt mức KPI.',
      issuedOn: '2026-05-15',
    });

    // End employment to surface offboarding event on timeline
    await o.exec(
      o.owner,
      'hr.payroll.employee.end',
      { employeeId: mgrId, endedOn: '2026-11-30' },
      asMfa(o.owner),
    );

    // 1. Full timeline (salary visible)
    const fullTimeline = await o.query<HrTimelineResult>(o.owner, 'hr.timeline.get', { employeeId: mgrId });
    expect(fullTimeline.currency).toBe('VND');
    expect(fullTimeline.salaryVisible).toBe(true);
    const kinds = new Set(fullTimeline.events.map((e) => e.kind));
    expect(kinds).toEqual(
      new Set([
        'employment_started',
        'probation_reviewed',
        'addendum_issued',
        'job_pay_change',
        'recognition_discipline',
        'offboarding',
      ]),
    );
    expect(
      fullTimeline.events.some((e) => e.kind === 'job_pay_change' && e.status === 'pending_approval'),
    ).toBe(true);

    // 2. Salary-free projection (includeSalary: false) strips all wage/pay numbers
    const salaryFreeTimeline = await o.query<HrTimelineResult>(o.owner, 'hr.timeline.get', {
      employeeId: mgrId,
      includeSalary: false,
    });
    expect(salaryFreeTimeline.salaryVisible).toBe(false);
    const salaryFreeText = JSON.stringify(salaryFreeTimeline.events);
    expect(salaryFreeText).not.toContain('25000000');
    expect(salaryFreeText).not.toContain('28000000');
    for (const ev of salaryFreeTimeline.events) {
      expect(ev.metadata.baseWage ?? null).toBeNull();
      expect(ev.metadata.previousPayRate ?? null).toBeNull();
      expect(ev.metadata.newPayRate ?? null).toBeNull();
    }

    // 3. PDPL employee.erase cancels pending changes, redacts note/decision_note, clears titles, nullifies direct reports
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, mgrId],
    );
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: mgrId },
      asMfa(o.owner),
    );
    expect(erased.employeeId).toBe(mgrId);
    expect(erased.cleared).toContain('job and pay change notes and titles');

    const { rows: erasedChanges } = await adminPool.query<{
      id: string;
      status: string;
      note: string | null;
      decision_note: string | null;
      previous_job_title: string | null;
      new_job_title: string | null;
    }>(
      `SELECT id, status, note, decision_note, previous_job_title, new_job_title
         FROM ludy_hr.employee_lifecycle_change
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_on ASC`,
      [o.orgId, mgrId],
    );
    expect(erasedChanges).toHaveLength(2);
    const erasedApplied = erasedChanges.find((r) => r.id === appliedChange.id)!;
    const erasedPending = erasedChanges.find((r) => r.id === pendingChange.id)!;
    expect(erasedApplied.status).toBe('applied');
    expect(erasedApplied.note).toBe('[erased]');
    expect(erasedApplied.decision_note).toBe('[erased]');
    expect(erasedApplied.previous_job_title).toBeNull();
    expect(erasedApplied.new_job_title).toBeNull();
    expect(erasedPending.status).toBe('cancelled');
    expect(erasedPending.note).toBe('[erased]');

    const { rows: directReportRows } = await adminPool.query<{ manager_employee_id: string | null }>(
      `SELECT manager_employee_id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, reportId],
    );
    expect(directReportRows[0]?.manager_employee_id).toBeNull();

    // 4. org_purge cleans up employee_lifecycle_change and self-FK payroll_employee.manager_employee_id cleanly
    // Re-attach a self-FK manager relation on a fresh employee pair before purging the org
    const mgr2 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Purge Manager',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
      },
      asMfa(o.owner),
    );
    const mgr2Assign = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: reportId,
      changeKind: 'manager_change',
      effectiveOn: '2030-06-01',
      newManagerEmployeeId: mgr2.employeeId as string,
    });
    await o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: mgr2Assign.id }, asMfa(o.admin));
    await withVietnamClock('2030-06-01', () =>
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { asOfDate: '2030-06-01', changeId: mgr2Assign.id }),
    );

    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 43 S43-1 purge check' });
    expect(purged.kind).toBe('purged');

    const { rows: remainingChanges } = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(remainingChanges[0]?.cnt)).toBe(0);
    const { rows: remainingEmps } = await adminPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_hr.payroll_employee WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(remainingEmps[0]?.cnt)).toBe(0);
  });

  it('rejects pre-hire effectiveOn in preview/create/brief_read/apply and rejects future asOfDate in apply_due (#12658)', async () => {
    const o = await setupOrg('date-guards');

    const emp = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Nguyễn Văn Bảo',
        jobTitle: 'Nhân viên Kỹ thuật',
        employment: {
          effectiveFrom: '2026-06-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      },
      asMfa(o.owner),
    );
    const empId = emp.employeeId as string;

    // Add a later employment row so the employee has multiple contracts (2026-06-01 and 2026-09-01).
    // Pre-hire effectiveOn must NOT fall back to the newest future contract.
    await o.exec(
      o.owner,
      'hr.payroll.employment.add',
      {
        employeeId: empId,
        effectiveFrom: '2026-09-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '17000000',
      },
      asMfa(o.owner),
    );

    // 1. Pre-hire effectiveOn (2026-05-31 < 2026-06-01) is rejected in preview, create, and brief_read
    const beforeHireErr = { code: 'HR_LIFECYCLE_CHANGE_BEFORE_HIRE', status: 422 };
    await expect(
      o.query(o.owner, 'hr.job_pay_change.preview', {
        employeeId: empId,
        changeKind: 'raise',
        effectiveOn: '2026-05-31',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject(beforeHireErr);

    await expect(
      o.query(o.owner, 'hr.job_pay_change.preview', {
        employeeId: empId,
        changeKind: 'title_change',
        effectiveOn: '2026-05-31',
        newJobTitle: 'Trưởng nhóm Kỹ thuật',
      }),
    ).rejects.toMatchObject(beforeHireErr);

    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empId,
        changeKind: 'raise',
        effectiveOn: '2026-05-31',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject(beforeHireErr);

    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empId,
        changeKind: 'title_change',
        effectiveOn: '2026-05-31',
        newJobTitle: 'Trưởng nhóm Kỹ thuật',
      }),
    ).rejects.toMatchObject(beforeHireErr);

    await expect(
      o.query(o.owner, 'hr.job_pay_change.brief_read', {
        draft: {
          employeeId: empId,
          changeKind: 'raise',
          effectiveOn: '2026-05-31',
          newBaseWage: '18000000',
        },
      }),
    ).rejects.toMatchObject(beforeHireErr);

    // Same-day hire date (2026-06-01) remains valid for preview (uses the 2026-06-01 baseline, not 2026-09-01)
    const onHirePreview = await o.query<HrJobPayChangePreviewResult>(o.owner, 'hr.job_pay_change.preview', {
      employeeId: empId,
      changeKind: 'raise',
      effectiveOn: '2026-06-01',
      newBaseWage: '16000000',
    });
    expect(onHirePreview.before.baseWage).toBe('15000000');
    expect(onHirePreview.after.baseWage).toBe('16000000');

    // Defensive apply_due guard: a legacy scheduled pre-hire pay change row cannot create a pre-hire employment row
    const legacyPreHireId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_lifecycle_change (
         org_id, id, legal_entity_id, employee_id, change_kind, effective_on, status, currency,
         previous_pay_basis, new_pay_basis, previous_base_wage, new_base_wage,
         approved_by, approved_at, created_by
       ) VALUES (
         $1, $2, $3, $4, 'raise', '2026-05-01', 'scheduled', 'VND',
         'monthly', 'monthly', 15000000, 18000000,
         $5, now(), $6
       )`,
      [o.orgId, legacyPreHireId, o.legalEntityId, empId, o.admin, o.owner],
    );

    await expect(
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { changeId: legacyPreHireId }),
    ).rejects.toMatchObject(beforeHireErr);

    const legacyBatch = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
      employeeId: empId,
    });
    expect(legacyBatch.appliedCount).toBe(0);
    expect(legacyBatch.skippedConflictCount).toBe(1);
    expect(legacyBatch.items[0]).toMatchObject({
      changeId: legacyPreHireId,
      outcome: 'skipped_conflict',
      errorCode: 'HR_LIFECYCLE_CHANGE_BEFORE_HIRE',
    });

    const { rows: preHireTerms } = await adminPool.query<{ effective_from: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_from ASC`,
      [o.orgId, empId],
    );
    expect(preHireTerms.map((r) => r.effective_from)).toEqual(['2026-06-01', '2026-09-01']);

    // Cancel the synthetic legacy row so the remaining test checks only the future-dated change
    await o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: legacyPreHireId });

    // Legacy pre-hire non-pay (title_change) rows are also blocked defensively on approve and apply_due
    const legacyTitlePendingId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_lifecycle_change (
         org_id, id, legal_entity_id, employee_id, change_kind, effective_on, status, currency,
         previous_job_title, new_job_title, created_by
       ) VALUES (
         $1, $2, $3, $4, 'title_change', '2026-05-15', 'pending_approval', 'VND',
         'Nhân viên Kỹ thuật', 'Trưởng nhóm Kỹ thuật', $5
       )`,
      [o.orgId, legacyTitlePendingId, o.legalEntityId, empId, o.owner],
    );
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: legacyTitlePendingId }, asMfa(o.admin)),
    ).rejects.toMatchObject(beforeHireErr);
    await o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: legacyTitlePendingId });

    const legacyTitleScheduledId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.employee_lifecycle_change (
         org_id, id, legal_entity_id, employee_id, change_kind, effective_on, status, currency,
         previous_job_title, new_job_title, approved_by, approved_at, created_by
       ) VALUES (
         $1, $2, $3, $4, 'title_change', '2026-05-15', 'scheduled', 'VND',
         'Nhân viên Kỹ thuật', 'Trưởng nhóm Kỹ thuật', $5, now(), $6
       )`,
      [o.orgId, legacyTitleScheduledId, o.legalEntityId, empId, o.admin, o.owner],
    );
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.apply_due', { changeId: legacyTitleScheduledId }),
    ).rejects.toMatchObject(beforeHireErr);
    await o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: legacyTitleScheduledId });

    // Verify employee job_title was never mutated by the rejected legacy title changes
    const { rows: titleAfterLegacy } = await adminPool.query<{ job_title: string | null }>(
      `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    expect(titleAfterLegacy[0]?.job_title).toBe('Nhân viên Kỹ thuật');

    // 2. Future asOfDate in hr.job_pay_change.apply_due is rejected and cannot prematurely apply a scheduled change
    const futureChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empId,
      changeKind: 'promotion',
      effectiveOn: '2030-08-01',
      newJobTitle: 'Giám đốc Kỹ thuật',
      newBaseWage: '26000000',
    });
    const scheduled = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: futureChange.id },
      asMfa(o.admin),
    );
    expect(scheduled.status).toBe('scheduled');

    const futureAsOfErr = { code: 'HR_LIFECYCLE_CHANGE_FUTURE_AS_OF_DATE', status: 400 };
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-08-01',
        changeId: futureChange.id,
      }),
    ).rejects.toMatchObject(futureAsOfErr);

    await expect(
      o.exec(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-08-01',
        employeeId: empId,
      }),
    ).rejects.toMatchObject(futureAsOfErr);

    // Employee title, employment rows, and scheduled status remain untouched
    const { rows: beforeClockEmp } = await adminPool.query<{ job_title: string | null }>(
      `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    expect(beforeClockEmp[0]?.job_title).toBe('Nhân viên Kỹ thuật');
    const { rows: beforeClockChange } = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
      [o.orgId, futureChange.id],
    );
    expect(beforeClockChange[0]?.status).toBe('scheduled');

    // Exact Asia/Ho_Chi_Minh (UTC+7) midnight boundary:
    // 2030-07-31T16:59:59Z is 2030-07-31 23:59:59+07:00 -> asOfDate 2030-08-01 is still in the future (400),
    // while asOfDate 2030-07-31 succeeds with appliedCount 0.
    await withVietnamClock('2030-07-31T16:59:59Z', async () => {
      await expect(
        o.exec(o.admin, 'hr.job_pay_change.apply_due', {
          asOfDate: '2030-08-01',
          changeId: futureChange.id,
        }),
      ).rejects.toMatchObject(futureAsOfErr);

      const justBefore = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-07-31',
        changeId: futureChange.id,
      });
      expect(justBefore.appliedCount).toBe(0);
    });

    // 1 second later: 2030-07-31T17:00:00Z is 2030-08-01 00:00:00+07:00 -> apply_due succeeds and applies!
    const atMidnightVn = await withVietnamClock('2030-07-31T17:00:00Z', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-08-01',
        changeId: futureChange.id,
      }),
    );
    expect(atMidnightVn.appliedCount).toBe(1);
    expect(atMidnightVn.items[0]?.outcome).toBe('applied');
    expect(atMidnightVn.items[0]?.appliedEmploymentId).toBeTruthy();

    const { rows: afterClockEmp } = await adminPool.query<{ job_title: string | null }>(
      `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
      [o.orgId, empId],
    );
    expect(afterClockEmp[0]?.job_title).toBe('Giám đốc Kỹ thuật');

    const { rows: afterClockTerms } = await adminPool.query<{ effective_from: string; base_wage: string }>(
      `SELECT to_char(effective_from, 'YYYY-MM-DD') AS effective_from, base_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_from ASC`,
      [o.orgId, empId],
    );
    expect(afterClockTerms.map((r) => [r.effective_from, Number(r.base_wage)])).toEqual([
      ['2026-06-01', 15000000],
      ['2026-09-01', 17000000],
      ['2030-08-01', 26000000],
    ]);
  });

  it('preserves active probation terms on non-conversion pay changes and clears them on probation_conversion or post-probation dates', async () => {
    const o = await setupOrg('probation-preserve');

    // Employee 1: active probation 2026-06-01..2026-07-30 (60 calendar days, 90% probation wage)
    const emp1 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Trần Gia Huy',
        jobTitle: 'Kỹ sư Dữ liệu',
        employment: {
          effectiveFrom: '2026-06-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
          probationRoleTier: 'college_or_above',
          probationEndOn: '2026-07-30',
          probationWage: '18000000',
        },
      },
      asMfa(o.owner),
    );
    const emp1Id = emp1.employeeId as string;

    // 1. Non-conversion pay_adjustment during active probation preserves all probation fields
    const midProbAdj = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: emp1Id,
      changeKind: 'pay_adjustment',
      effectiveOn: '2026-06-15',
      newBaseWage: '21000000',
    });
    const appliedAdj = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: midProbAdj.id },
      asMfa(o.admin),
    );
    expect(appliedAdj.status).toBe('applied');
    expect(appliedAdj.appliedEmploymentId).toBeTruthy();

    const { rows: adjRow } = await adminPool.query<{
      base_wage: string;
      probation_role_tier: string | null;
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT base_wage::text,
              probation_role_tier,
              to_char(probation_end_on, 'YYYY-MM-DD') AS probation_end_on,
              probation_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, appliedAdj.appliedEmploymentId],
    );
    expect(adjRow[0]).toBeDefined();
    expect(Number(adjRow[0]!.base_wage)).toBe(21000000);
    expect(adjRow[0]!.probation_role_tier).toBe('college_or_above');
    expect(adjRow[0]!.probation_end_on).toBe('2026-07-30');
    expect(Number(adjRow[0]!.probation_wage)).toBe(18000000);

    // 2. Non-conversion raise during active probation that pushes preserved probation_wage below 85% floor is rejected
    const belowFloorRaise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: emp1Id,
      changeKind: 'raise',
      effectiveOn: '2026-06-20',
      newBaseWage: '25000000',
    });
    await expect(
      o.exec(o.admin, 'hr.job_pay_change.approve', { changeId: belowFloorRaise.id }, asMfa(o.admin)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACT_INVALID', status: 422 });
    await o.exec(o.admin, 'hr.job_pay_change.cancel', { changeId: belowFloorRaise.id });

    // 3. Explicit probation_conversion during active probation clears probation fields
    const conversion = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: emp1Id,
      changeKind: 'probation_conversion',
      effectiveOn: '2026-07-15',
      newBaseWage: '25000000',
    });
    const appliedConv = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: conversion.id },
      asMfa(o.admin),
    );
    expect(appliedConv.status).toBe('applied');
    expect(appliedConv.appliedEmploymentId).toBeTruthy();

    const { rows: convRow } = await adminPool.query<{
      base_wage: string;
      probation_role_tier: string | null;
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT base_wage::text,
              probation_role_tier,
              to_char(probation_end_on, 'YYYY-MM-DD') AS probation_end_on,
              probation_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, appliedConv.appliedEmploymentId],
    );
    expect(convRow[0]).toBeDefined();
    expect(Number(convRow[0]!.base_wage)).toBe(25000000);
    expect(convRow[0]!.probation_role_tier).toBeNull();
    expect(convRow[0]!.probation_end_on).toBeNull();
    expect(convRow[0]!.probation_wage).toBeNull();

    // 4. Non-conversion change effective AFTER probationEndOn clears probation fields
    const emp2 = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Lê Thảo Vy',
        jobTitle: 'Chuyên viên Tài chính',
        employment: {
          effectiveFrom: '2026-06-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
          probationRoleTier: 'college_or_above',
          probationEndOn: '2026-07-30',
          probationWage: '17500000',
        },
      },
      asMfa(o.owner),
    );
    const emp2Id = emp2.employeeId as string;

    const postProbRaise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: emp2Id,
      changeKind: 'raise',
      effectiveOn: '2026-08-01',
      newBaseWage: '24000000',
    });
    const appliedPostProb = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: postProbRaise.id },
      asMfa(o.admin),
    );
    expect(appliedPostProb.status).toBe('applied');
    expect(appliedPostProb.appliedEmploymentId).toBeTruthy();

    const { rows: postProbRow } = await adminPool.query<{
      base_wage: string;
      probation_role_tier: string | null;
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT base_wage::text,
              probation_role_tier,
              to_char(probation_end_on, 'YYYY-MM-DD') AS probation_end_on,
              probation_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, appliedPostProb.appliedEmploymentId],
    );
    expect(postProbRow[0]).toBeDefined();
    expect(Number(postProbRow[0]!.base_wage)).toBe(24000000);
    expect(postProbRow[0]!.probation_role_tier).toBeNull();
    expect(postProbRow[0]!.probation_end_on).toBeNull();
    expect(postProbRow[0]!.probation_wage).toBeNull();

    // 5. Mid-probation pay_basis switch (monthly -> hourly and hourly -> monthly) with probation_wage set is rejected
    const basisConflictErr = { code: 'HR_LIFECYCLE_CHANGE_PROBATION_PAY_BASIS_CONFLICT', status: 422 };
    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: emp2Id,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-07-30', // exact probationEndOn boundary: probation is still active
        newPayBasis: 'hourly',
        newHourlyRate: '120000',
      }),
    ).rejects.toMatchObject(basisConflictErr);

    const empHourly = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Phạm Quốc Bảo',
        jobTitle: 'Nhân viên Vận hành',
        employment: {
          effectiveFrom: '2026-06-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
          payBasis: 'hourly',
          hourlyRate: '100000',
          scheduledHoursPerDay: '8',
          probationRoleTier: 'college_or_above',
          probationEndOn: '2026-07-30',
          probationWage: '90000',
        },
      },
      asMfa(o.owner),
    );
    const empHourlyId = empHourly.employeeId as string;

    await expect(
      o.exec(o.owner, 'hr.job_pay_change.create', {
        employeeId: empHourlyId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2026-07-01',
        newPayBasis: 'monthly',
        newBaseWage: '18000000',
      }),
    ).rejects.toMatchObject(basisConflictErr);

    // Explicit probation_conversion switching hourly -> monthly clears probation and succeeds
    const convBasis = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empHourlyId,
      changeKind: 'probation_conversion',
      effectiveOn: '2026-07-15',
      newPayBasis: 'monthly',
      newBaseWage: '18000000',
    });
    const appliedConvBasis = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: convBasis.id },
      asMfa(o.admin),
    );
    expect(appliedConvBasis.status).toBe('applied');
    const { rows: convBasisRow } = await adminPool.query<{
      pay_basis: string;
      probation_role_tier: string | null;
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT pay_basis,
              probation_role_tier,
              to_char(probation_end_on, 'YYYY-MM-DD') AS probation_end_on,
              probation_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, appliedConvBasis.appliedEmploymentId],
    );
    expect(convBasisRow[0]).toEqual({
      pay_basis: 'monthly',
      probation_role_tier: null,
      probation_end_on: null,
      probation_wage: null,
    });

    // 6. eSign-first sync path during active probation preserves probation fields (exact probationEndOn boundary)
    const empEsign = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Đỗ Hải Đăng',
        jobTitle: 'Chuyên viên Nhân sự',
        employment: {
          effectiveFrom: '2030-06-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
          probationRoleTier: 'college_or_above',
          probationEndOn: '2030-07-30',
          probationWage: '18000000',
        },
      },
      asMfa(o.owner),
    );
    const empEsignId = empEsign.employeeId as string;

    const scheduledWithAddendum = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
      employeeId: empEsignId,
      changeKind: 'pay_adjustment',
      effectiveOn: '2030-07-30',
      newJobTitle: 'Chuyên viên Nhân sự Cao cấp',
      newBaseWage: '21000000',
      createAddendumDraft: true,
    });
    expect(scheduledWithAddendum.contractAddendumId).toBeTruthy();
    const addendumId = scheduledWithAddendum.contractAddendumId!;

    const approvedScheduled = await o.exec<HrJobPayChangeView>(
      o.admin,
      'hr.job_pay_change.approve',
      { changeId: scheduledWithAddendum.id },
      asMfa(o.admin),
    );
    expect(approvedScheduled.status).toBe('scheduled');

    await o.exec(o.owner, 'hr.addendum.issue', { addendumId });
    const env = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, addendumId);
    await o.exec(o.owner, 'hr.addendum.esign.link', {
      addendumId,
      signEnvelopeId: env.envelopeId,
    });
    await markEnvelopeCompleted(o.orgId, env.envelopeId, env.fileId);

    const esignSync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
      addendumId,
    });
    expect(esignSync.syncedCount).toBe(1);
    const syncedEmpId = esignSync.items[0]!.syncedEmploymentId!;

    const { rows: esignRow } = await adminPool.query<{
      base_wage: string;
      probation_role_tier: string | null;
      probation_end_on: string | null;
      probation_wage: string | null;
    }>(
      `SELECT base_wage::text,
              probation_role_tier,
              to_char(probation_end_on, 'YYYY-MM-DD') AS probation_end_on,
              probation_wage::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, syncedEmpId],
    );
    expect(esignRow[0]).toBeDefined();
    expect(Number(esignRow[0]!.base_wage)).toBe(21000000);
    expect(esignRow[0]!.probation_role_tier).toBe('college_or_above');
    expect(esignRow[0]!.probation_end_on).toBe('2030-07-30');
    expect(Number(esignRow[0]!.probation_wage)).toBe(18000000);

    // Subsequent apply_due reuses the synced employment row without stripping probation
    const dueResult = await withVietnamClock('2030-07-30', () =>
      o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        changeId: scheduledWithAddendum.id,
      }),
    );
    expect(dueResult.appliedCount).toBe(1);
    expect(dueResult.items[0]?.appliedEmploymentId).toBe(syncedEmpId);
  });
});
