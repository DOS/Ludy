// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 regression tests for #12749 (Batch 98 P1 blockers):
// 1. Server-side addendum pay-basis & currency guard in hr.job_pay_change.create:
//    rejects createAddendumDraft: true for hourly, piece_rate, basis transitions, and non-VND
//    (Global Mode) pay changes with 422 HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY while
//    allowing VN monthly VND pay changes and non-pay (title-only) addenda.
// 2. Early-signed future non-pay linked addendum preservation:
//    completing eSign on a future-dated title-only addendum does NOT insert a synthetic
//    payroll_employment row (synced_employment_id stays NULL), preserves intervening scheduled
//    pay raises when applied, blocks cancelling once signed, stays idempotent across single and
//    batch sync, and also handles due-now and applied-first-signed-later non-pay addenda cleanly.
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
  HrJobPayChangeApplyDueResult,
  HrJobPayChangeView,
  HrRunSheet,
  HrRunWritten,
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
  type UserActor,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { createSessionStatusSource } from '../src/sessions.ts';
import { createTestDatabase, dropTestDatabase } from './fixtures/test-db.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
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

/** Runs `work` with `Date` pinned to 10:00 Vietnam time (`Asia/Ho_Chi_Minh`) on `dateIso`. */
async function withVietnamDate<T>(dateIso: string, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${dateIso}T03:00:00Z`));
  try {
    return await work();
  } finally {
    vi.useRealTimers();
  }
}

suite('HR #12749 Addendum Pay-Basis/Currency Guard & Future Non-Pay Sync Preservation', () => {
  const dbName = `ludy_test_hr12749_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const store = makeMemoryBlobStore();

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(
    new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
  );

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    await createTestDatabase(ADMIN as string, dbName);

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'app_pw';
    appUrl = appUrlObj.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl, max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands, ...signCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...hrQueries,
        ...financeQueries,
        ...signQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr12749',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr12749.test`,
        name,
      });

    const owner = await person('owner', `Owner 12749 ${tag}`);
    const admin = await person('admin', `Admin 12749 ${tag}`);

    const { orgId } = await createOrg(rt, asMfa(owner), `Org 12749 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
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
      actor: UserActor = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
    ) => rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      exec,
      query,
    };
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

  it('rejects createAddendumDraft for hourly, piece_rate, basis transitions, and non-VND pay changes while allowing VN monthly VND and title-only addenda', async () => {
    const vn = await setupOrg('vn-guard');

    const monthlyEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      legalEntityId: vn.legalEntityId,
      displayName: 'Nguyen Monthly',
      jobTitle: 'Chuyên viên',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const hourlyEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      legalEntityId: vn.legalEntityId,
      displayName: 'Tran Hourly',
      jobTitle: 'Nhân viên ca',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        fixedTermSequence: 1,
        region: 'I',
        payBasis: 'hourly',
        hourlyRate: '50000',
        scheduledHoursPerDay: '8',
        baseWage: '0',
      },
    });
    const pieceEmp = await vn.exec<HrWritten>(vn.owner, 'hr.payroll.employee.add', {
      legalEntityId: vn.legalEntityId,
      displayName: 'Le PieceRate',
      jobTitle: 'Công nhân',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        fixedTermSequence: 1,
        region: 'I',
        payBasis: 'piece_rate',
        pieceRate: '12000',
        baseWage: '0',
      },
    });

    // 1. Hourly pay change + createAddendumDraft -> 422
    await expect(
      vn.exec(vn.owner, 'hr.job_pay_change.create', {
        employeeId: hourlyEmp.employeeId,
        changeKind: 'raise',
        effectiveOn: '2030-03-01',
        newHourlyRate: '60000',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // 2. Piece-rate pay change + createAddendumDraft -> 422
    await expect(
      vn.exec(vn.owner, 'hr.job_pay_change.create', {
        employeeId: pieceEmp.employeeId,
        changeKind: 'raise',
        effectiveOn: '2030-03-01',
        newPieceRate: '15000',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // 3. Monthly -> hourly pay-basis transition + createAddendumDraft -> 422
    await expect(
      vn.exec(vn.owner, 'hr.job_pay_change.create', {
        employeeId: monthlyEmp.employeeId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2030-03-01',
        newPayBasis: 'hourly',
        newHourlyRate: '80000',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // 4. Hourly -> monthly pay-basis transition + createAddendumDraft -> 422
    await expect(
      vn.exec(vn.owner, 'hr.job_pay_change.create', {
        employeeId: hourlyEmp.employeeId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2030-03-01',
        newPayBasis: 'monthly',
        newBaseWage: '16000000',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // 5. Monthly employee sneaking newHourlyRate alongside baseWage + createAddendumDraft -> 422
    await expect(
      vn.exec(vn.owner, 'hr.job_pay_change.create', {
        employeeId: monthlyEmp.employeeId,
        changeKind: 'pay_adjustment',
        effectiveOn: '2030-03-01',
        newBaseWage: '18000000',
        newHourlyRate: '95000',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // Verify rejected requests inserted zero contract_addendum and zero employee_lifecycle_change rows
    const { rows: vnCountsBefore } = await adminPool.query<{ addenda: string; changes: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM ludy_hr.contract_addendum WHERE org_id = $1) AS addenda,
         (SELECT COUNT(*)::text FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1) AS changes`,
      [vn.orgId],
    );
    expect(vnCountsBefore[0]).toEqual({ addenda: '0', changes: '0' });

    // 6. Global Mode (USD) monthly pay raise + createAddendumDraft -> 422
    const us = await setupOrg('global-guard', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const usEmp = await us.exec<HrWritten>(us.owner, 'hr.payroll.employee.add', {
      legalEntityId: us.legalEntityId,
      displayName: 'Alex Global',
      jobTitle: 'Engineer',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });
    await expect(
      us.exec(us.owner, 'hr.job_pay_change.create', {
        employeeId: usEmp.employeeId,
        changeKind: 'raise',
        effectiveOn: '2030-03-01',
        newBaseWage: '6000.00',
        createAddendumDraft: true,
      }),
    ).rejects.toMatchObject({
      code: 'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
      status: 422,
    });

    // 7. Positive: VN monthly VND pay raise with createAddendumDraft succeeds with exact pay rates
    const vnRaise = await vn.exec<HrJobPayChangeView>(vn.owner, 'hr.job_pay_change.create', {
      employeeId: monthlyEmp.employeeId,
      changeKind: 'raise',
      effectiveOn: '2030-03-01',
      newBaseWage: '18000000',
      createAddendumDraft: true,
      addendumNumber: 'PL-12749-VN-MONTHLY',
    });
    expect(vnRaise.contractAddendumId).toBeTruthy();
    const { rows: vnRaiseAddendum } = await adminPool.query<{
      previous_pay_rate: string | null;
      new_pay_rate: string | null;
    }>(
      `SELECT previous_pay_rate::text, new_pay_rate::text
         FROM ludy_hr.contract_addendum
        WHERE org_id = $1 AND id = $2`,
      [vn.orgId, vnRaise.contractAddendumId],
    );
    expect(money(vnRaiseAddendum[0]?.previous_pay_rate ?? '0').equals('15000000')).toBe(true);
    expect(money(vnRaiseAddendum[0]?.new_pay_rate ?? '0').equals('18000000')).toBe(true);

    // 8. Positive: title-only (non-pay) change with createAddendumDraft succeeds on VN hourly & Global USD
    const hourlyTitle = await vn.exec<HrJobPayChangeView>(vn.owner, 'hr.job_pay_change.create', {
      employeeId: hourlyEmp.employeeId,
      changeKind: 'title_change',
      effectiveOn: '2030-04-01',
      newJobTitle: 'Tổ trưởng ca',
      createAddendumDraft: true,
      addendumNumber: 'PL-12749-HOURLY-TITLE',
    });
    expect(hourlyTitle.contractAddendumId).toBeTruthy();
    const { rows: hourlyTitleAddendum } = await adminPool.query<{
      previous_pay_rate: string | null;
      new_pay_rate: string | null;
    }>(
      `SELECT previous_pay_rate::text, new_pay_rate::text
         FROM ludy_hr.contract_addendum
        WHERE org_id = $1 AND id = $2`,
      [vn.orgId, hourlyTitle.contractAddendumId],
    );
    expect(hourlyTitleAddendum[0]).toEqual({ previous_pay_rate: null, new_pay_rate: null });

    const usTitle = await us.exec<HrJobPayChangeView>(us.owner, 'hr.job_pay_change.create', {
      employeeId: usEmp.employeeId,
      changeKind: 'title_change',
      effectiveOn: '2030-04-01',
      newJobTitle: 'Senior Engineer',
      createAddendumDraft: true,
      addendumNumber: 'PL-12749-USD-TITLE',
    });
    expect(usTitle.contractAddendumId).toBeTruthy();
    const { rows: usTitleAddendum } = await adminPool.query<{
      previous_pay_rate: string | null;
      new_pay_rate: string | null;
    }>(
      `SELECT previous_pay_rate::text, new_pay_rate::text
         FROM ludy_hr.contract_addendum
        WHERE org_id = $1 AND id = $2`,
      [us.orgId, usTitle.contractAddendumId],
    );
    expect(usTitleAddendum[0]).toEqual({ previous_pay_rate: null, new_pay_rate: null });

    // 9. Non-addendum pay changes for hourly & Global USD still succeed as normal
    const hourlyRaiseNoAddendum = await vn.exec<HrJobPayChangeView>(vn.owner, 'hr.job_pay_change.create', {
      employeeId: hourlyEmp.employeeId,
      changeKind: 'raise',
      effectiveOn: '2030-05-01',
      newHourlyRate: '60000',
    });
    expect(hourlyRaiseNoAddendum.contractAddendumId).toBeNull();
  }, 60_000);

  it('prevents early-signed future title-only addendum from inserting stale payroll_employment or reverting intervening Feb 1 pay raise', async () => {
    const o = await setupOrg('vn-no-revert');

    const emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Pham Van FutureTitle',
      jobTitle: 'Chuyên viên',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const employeeId = emp.employeeId as string;

    let febRaiseId = '';
    let marTitleId = '';
    let marAddendumId = '';
    let marSealedFileId = '';

    // Step 1 (2030-01-15): schedule Feb 1 raise (15M -> 20M) and Mar 1 title-only addendum, sign Mar 1 early
    await withVietnamDate('2030-01-15', async () => {
      const febRaise = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId,
        changeKind: 'raise',
        effectiveOn: '2030-02-01',
        newBaseWage: '20000000',
      });
      febRaiseId = febRaise.id;
      const febApproved = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
        changeId: febRaiseId,
      });
      expect(febApproved.status).toBe('scheduled');

      const marTitle = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId,
        changeKind: 'title_change',
        effectiveOn: '2030-03-01',
        newJobTitle: 'Trưởng nhóm',
        createAddendumDraft: true,
        addendumNumber: 'PL-12749-MAR-TITLE',
      });
      marTitleId = marTitle.id;
      marAddendumId = marTitle.contractAddendumId as string;
      expect(marAddendumId).toBeTruthy();

      const marApproved = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
        changeId: marTitleId,
      });
      expect(marApproved.status).toBe('scheduled');

      await o.exec(o.owner, 'hr.addendum.issue', { addendumId: marAddendumId });
      const env = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, marAddendumId);
      marSealedFileId = env.fileId;
      await o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: marAddendumId,
        signEnvelopeId: env.envelopeId,
      });
      await markEnvelopeCompleted(o.orgId, env.envelopeId, env.fileId);

      const sync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        addendumId: marAddendumId,
      });
      expect(sync.checkedCount).toBe(1);
      expect(sync.completedCount).toBe(1);
      expect(sync.syncedCount).toBe(1);
      expect(sync.items[0]).toMatchObject({
        addendumId: marAddendumId,
        esignStatus: 'completed',
        outcome: 'synced',
        syncedEmploymentId: null,
      });

      // Contract addendum records completion + sealed PDF while leaving synced_employment_id NULL
      const { rows: addendumRows } = await adminPool.query<{
        esign_status: string | null;
        signed_pdf_file_id: string | null;
        synced_employment_id: string | null;
        synced_at: Date | null;
      }>(
        `SELECT esign_status, signed_pdf_file_id, synced_employment_id, synced_at
           FROM ludy_hr.contract_addendum
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, marAddendumId],
      );
      expect(addendumRows[0]).toEqual({
        esign_status: 'completed',
        signed_pdf_file_id: marSealedFileId,
        synced_employment_id: null,
        synced_at: null,
      });

      // CRITICAL: NO synthetic 2030-03-01 payroll_employment row was inserted in January
      const { rows: empRowsJan } = await adminPool.query<{ effective_from: string; base_wage: string }>(
        `SELECT effective_from::text, base_wage::text
           FROM ludy_hr.payroll_employment
          WHERE org_id = $1 AND employee_id = $2
          ORDER BY effective_from ASC`,
        [o.orgId, employeeId],
      );
      expect(empRowsJan).toHaveLength(1);
      expect(empRowsJan[0]?.effective_from).toBe('2026-01-01');
      expect(money(empRowsJan[0]?.base_wage ?? '0').equals('15000000')).toBe(true);

      // Title is NOT prematurely mutated and lifecycle change stays scheduled until 2030-03-01
      const { rows: profileJan } = await adminPool.query<{ job_title: string | null }>(
        `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
        [o.orgId, employeeId],
      );
      expect(profileJan[0]?.job_title).toBe('Chuyên viên');

      const { rows: lcJan } = await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
        [o.orgId, marTitleId],
      );
      expect(lcJan[0]?.status).toBe('scheduled');

      // Cancelling the signed scheduled title change is blocked with 409
      await expect(
        o.exec(o.admin, 'hr.job_pay_change.cancel', {
          changeId: marTitleId,
          decisionNote: 'Attempt cancel after eSign completion',
        }),
      ).rejects.toMatchObject({
        code: 'HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED',
        status: 409,
      });

      // Voiding the signed non-pay addendum while linked change is scheduled is blocked with 409
      await expect(
        o.exec(o.admin, 'hr.addendum.void', {
          addendumId: marAddendumId,
          reason: 'Attempt void after eSign completion while scheduled',
        }),
      ).rejects.toMatchObject({
        code: 'HR_ADDENDUM_SYNCED_IMMUTABLE',
        status: 409,
      });

      // Idempotency: both single-targeted and batch sync skip the already-completed future non-pay addendum
      const repeatSingle = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        addendumId: marAddendumId,
      });
      expect(repeatSingle).toMatchObject({ checkedCount: 0, syncedCount: 0, items: [] });

      const repeatBatch = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        employeeId,
      });
      expect(repeatBatch).toMatchObject({ checkedCount: 0, syncedCount: 0, items: [] });
    });

    // Step 2 (2030-02-01): apply_due applies the intervening Feb 1 pay raise (15M -> 20M)
    await withVietnamDate('2030-02-01', async () => {
      const febApplied = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-02-01',
        employeeId,
      });
      expect(febApplied.appliedCount).toBe(1);
      expect(febApplied.items[0]?.changeId).toBe(febRaiseId);

      const { rows: empRowsFeb } = await adminPool.query<{ effective_from: string; base_wage: string }>(
        `SELECT effective_from::text, base_wage::text
           FROM ludy_hr.payroll_employment
          WHERE org_id = $1 AND employee_id = $2
          ORDER BY effective_from ASC`,
        [o.orgId, employeeId],
      );
      expect(empRowsFeb).toHaveLength(2);
      expect(empRowsFeb[1]?.effective_from).toBe('2030-02-01');
      expect(money(empRowsFeb[1]?.base_wage ?? '0').equals('20000000')).toBe(true);
    });

    // Step 3 (2030-03-01): apply_due applies the Mar 1 title change without reverting Feb 1 salary
    await withVietnamDate('2030-03-01', async () => {
      const marApplied = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-03-01',
        employeeId,
      });
      expect(marApplied.appliedCount).toBe(1);
      expect(marApplied.items[0]).toMatchObject({
        changeId: marTitleId,
        outcome: 'applied',
        appliedEmploymentId: null,
      });

      const { rows: profileMar } = await adminPool.query<{ job_title: string | null }>(
        `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
        [o.orgId, employeeId],
      );
      expect(profileMar[0]?.job_title).toBe('Trưởng nhóm');

      // payroll_employment STILL has strictly 2 rows (2026-01-01 @ 15M, 2030-02-01 @ 20M)
      const { rows: empRowsMar } = await adminPool.query<{ effective_from: string; base_wage: string }>(
        `SELECT effective_from::text, base_wage::text
           FROM ludy_hr.payroll_employment
          WHERE org_id = $1 AND employee_id = $2
          ORDER BY effective_from ASC`,
        [o.orgId, employeeId],
      );
      expect(empRowsMar).toHaveLength(2);
      expect(empRowsMar[0]?.effective_from).toBe('2026-01-01');
      expect(money(empRowsMar[0]?.base_wage ?? '0').equals('15000000')).toBe(true);
      expect(empRowsMar[1]?.effective_from).toBe('2030-02-01');
      expect(money(empRowsMar[1]?.base_wage ?? '0').equals('20000000')).toBe(true);

      // March 2030 payroll pays the Feb 1 raised salary (20,000,000 VND), never reverted to 15,000,000
      const marRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2030-03',
        legalEntityId: o.legalEntityId,
      });
      const marSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
        runId: marRun.runId,
      });
      expect(money(marSheet.lines[0]?.figures?.gross ?? '0').equals('20000000')).toBe(true);

      // Voiding the signed non-pay addendum after linked change is applied is also blocked with 409
      await expect(
        o.exec(o.admin, 'hr.addendum.void', {
          addendumId: marAddendumId,
          reason: 'Attempt void after linked title change applied',
        }),
      ).rejects.toMatchObject({
        code: 'HR_ADDENDUM_SYNCED_IMMUTABLE',
        status: 409,
      });

      // Post-apply batch sync stays idempotent
      const afterApplySync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        employeeId,
      });
      expect(afterApplySync).toMatchObject({ checkedCount: 0, syncedCount: 0, items: [] });
    });
  }, 60_000);

  it('handles due-now eSign sync and applied-first-signed-later non-pay linked addenda without synthetic employment rows', async () => {
    const o = await setupOrg('vn-nonpay-edge');

    const emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Hoang Thi Edge',
      jobTitle: 'Nhân viên',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const employeeId = emp.employeeId as string;

    // Case A: Due-now non-pay addendum scheduled beforehand, then signed & synced on effectiveOn
    let dueChangeId = '';
    let dueAddendumId = '';
    await withVietnamDate('2030-03-15', async () => {
      const dueChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId,
        changeKind: 'title_change',
        effectiveOn: '2030-04-01',
        newJobTitle: 'Chuyên viên chính',
        createAddendumDraft: true,
        addendumNumber: 'PL-12749-DUE-TITLE',
      });
      dueChangeId = dueChange.id;
      dueAddendumId = dueChange.contractAddendumId as string;
      const approved = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
        changeId: dueChangeId,
      });
      expect(approved.status).toBe('scheduled');
    });

    await withVietnamDate('2030-04-01', async () => {
      await o.exec(o.owner, 'hr.addendum.issue', { addendumId: dueAddendumId });
      const env = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, dueAddendumId);
      await o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: dueAddendumId,
        signEnvelopeId: env.envelopeId,
      });
      await markEnvelopeCompleted(o.orgId, env.envelopeId, env.fileId);

      const sync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        addendumId: dueAddendumId,
      });
      expect(sync.syncedCount).toBe(1);
      expect(sync.items[0]).toMatchObject({
        addendumId: dueAddendumId,
        esignStatus: 'completed',
        outcome: 'synced',
        syncedEmploymentId: null,
      });

      const { rows: profile } = await adminPool.query<{ job_title: string | null }>(
        `SELECT job_title FROM ludy_hr.payroll_employee WHERE org_id = $1 AND id = $2`,
        [o.orgId, employeeId],
      );
      expect(profile[0]?.job_title).toBe('Chuyên viên chính');

      const { rows: lc } = await adminPool.query<{ status: string; applied_employment_id: string | null }>(
        `SELECT status, applied_employment_id FROM ludy_hr.employee_lifecycle_change WHERE org_id = $1 AND id = $2`,
        [o.orgId, dueChangeId],
      );
      expect(lc[0]).toEqual({ status: 'applied', applied_employment_id: null });

      await expect(
        o.exec(o.admin, 'hr.addendum.void', {
          addendumId: dueAddendumId,
          reason: 'Attempt void after due-now non-pay eSign sync',
        }),
      ).rejects.toMatchObject({
        code: 'HR_ADDENDUM_SYNCED_IMMUTABLE',
        status: 409,
      });

      const repeat = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        addendumId: dueAddendumId,
      });
      expect(repeat).toMatchObject({ checkedCount: 0, syncedCount: 0, items: [] });
    });

    // Case B: Scheduled beforehand, applied-first via apply_due on effectiveOn, then signed & synced later
    let laterChangeId = '';
    let laterAddendumId = '';
    await withVietnamDate('2030-04-15', async () => {
      const laterChange = await o.exec<HrJobPayChangeView>(o.owner, 'hr.job_pay_change.create', {
        employeeId,
        changeKind: 'title_change',
        effectiveOn: '2030-05-01',
        newJobTitle: 'Phó phòng',
        createAddendumDraft: true,
        addendumNumber: 'PL-12749-LATER-SIGN',
      });
      laterChangeId = laterChange.id;
      laterAddendumId = laterChange.contractAddendumId as string;
      const approved = await o.exec<HrJobPayChangeView>(o.admin, 'hr.job_pay_change.approve', {
        changeId: laterChangeId,
      });
      expect(approved.status).toBe('scheduled');
    });

    await withVietnamDate('2030-05-01', async () => {
      const applied = await o.exec<HrJobPayChangeApplyDueResult>(o.admin, 'hr.job_pay_change.apply_due', {
        asOfDate: '2030-05-01',
        changeId: laterChangeId,
      });
      expect(applied.appliedCount).toBe(1);

      await o.exec(o.owner, 'hr.addendum.issue', { addendumId: laterAddendumId });
      const env = await ingestAddendumPdfAndCreateEnvelope(o, o.owner, laterAddendumId);
      await o.exec(o.owner, 'hr.addendum.esign.link', {
        addendumId: laterAddendumId,
        signEnvelopeId: env.envelopeId,
      });
      await markEnvelopeCompleted(o.orgId, env.envelopeId, env.fileId);

      const sync = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        addendumId: laterAddendumId,
      });
      expect(sync.syncedCount).toBe(1);
      expect(sync.items[0]).toMatchObject({
        addendumId: laterAddendumId,
        esignStatus: 'completed',
        outcome: 'synced',
        syncedEmploymentId: null,
      });

      const { rows: empRows } = await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
        [o.orgId, employeeId],
      );
      expect(empRows).toHaveLength(1);

      await expect(
        o.exec(o.admin, 'hr.addendum.void', {
          addendumId: laterAddendumId,
          reason: 'Attempt void after applied-first non-pay eSign sync',
        }),
      ).rejects.toMatchObject({
        code: 'HR_ADDENDUM_SYNCED_IMMUTABLE',
        status: 409,
      });

      const repeat = await o.exec<HrAddendumEsignSyncResult>(o.admin, 'hr.addendum.esign.sync', {
        employeeId,
      });
      expect(repeat).toMatchObject({ checkedCount: 0, syncedCount: 0, items: [] });
    });
  }, 60_000);
});
