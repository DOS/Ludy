// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11E (S11-5, #7023): Per-employee payroll VietQR payment codes on real PostgreSQL 17.
// Covers:
// - Fresh MFA owner/admin returns valid EMVCo NAPAS 247 VietQR payloads (A000000727 / QRIBFTTA / CRC16-CCITT)
// - Adjustment lines folded per employee into net amount and totals
// - Fallbacks: unsupported_bank_bin (CAKE), missing_bank, missing_account, erased employee, invalid_account_format
// - Stale MFA -> STEP_UP_REQUIRED (0 audit rows), member/viewer -> FORBIDDEN, cross-org -> HR_RUN_NOT_FOUND
// - Wrong le_scope -> FORBIDDEN, draft/paid/closed runs -> HR_RUN_NOT_APPROVED, negative net -> HR_BANK_FILE_NEGATIVE
// - Audit row check: ludy_kernel.audit_event records kind='payroll_vietqr' with ZERO plaintext accounts or names
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_PAYROLL_VIETQR_MAX_PEOPLE,
  type HrPayrollVietQrList,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { PAYROLL_RULES, crc16Ccitt, money } from '@ludy/l10n-vn';
import { hrCommands, hrQueries, payrollVietQrList } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const TEAM = [
  { key: 'ready', name: 'Nguyễn Văn An', wage: '15000000', account: '1020304050', bank: 'VCB' },
  { key: 'cake', name: 'Trần Thị Bình', wage: '12000000', account: '0901234567', bank: 'CAKE' },
  { key: 'nobank', name: 'Lê Văn Cường', wage: '10000000', account: '8888999900', bank: null },
  { key: 'noacct', name: 'Phạm Thị Dung', wage: '11000000', account: null, bank: 'TCB' },
  { key: 'badacct', name: 'Hoàng Văn Em', wage: '9000000', account: '1020-3040.50', bank: 'ACB' },
  { key: 'erased', name: 'Vũ Thị Phương', wage: '9500000', account: '7777666655', bank: 'MBB' },
] as const;

suite('HR Stage 11E per-employee payroll VietQR (#7023)', () => {
  const dbName = `ludy_test_vietqr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let adminPool: pg.Pool;
  let rt: Runtime;
  let orgId = '';
  let defaultEntityId = '';
  let ownerId = '';
  let adminUserId = '';
  let memberId = '';
  let viewerId = '';
  let runId = '';
  const employeeIds: Record<string, string> = {};

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asStaleMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000) - 600,
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O>(
    name: string,
    input: unknown,
    actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(ownerId),
  ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });

  const rows = async <T extends pg.QueryResultRow>(sqlText: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(sqlText, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function approvedRun(month: string, beforeApprove?: (id: string) => Promise<void>) {
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const run = await exec<HrRunWritten>('hr.payroll.run.open', { month });
    await beforeApprove?.(run.runId as string);
    const sheet = await rt.query<HrRunSheet>('hr.payroll.run.sheet', { runId: run.runId }, { actor: asUser(ownerId), orgId });
    await exec<HrRunWritten>(
      'hr.payroll.run.approve',
      { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
      asMfa(ownerId),
    );
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'commentary';
    return { runId: run.runId as string, net: sheet.totals.net };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db = createDb(pool);

    const subjectVault = new SubjectVault(
      new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
    );

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'vietqr-test',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID()}@vietqr.test`,
      name: 'Chủ doanh nghiệp',
    });
    const created = await createOrg(rt, asUser(ownerId), `Công ty VietQR ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const entityRows = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
      [orgId],
    );
    defaultEntityId = entityRows[0]!.id;

    adminUserId = await upsertIdentity(db, {
      issuer: 'vietqr-test',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID()}@vietqr.test`,
      name: 'Quản trị viên',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'vietqr-test',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID()}@vietqr.test`,
      name: 'Nhân viên',
    });
    viewerId = await upsertIdentity(db, {
      issuer: 'vietqr-test',
      subject: `viewer-${randomUUID()}`,
      email: `viewer-${randomUUID()}@vietqr.test`,
      name: 'Người xem',
    });
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminUserId, memberId, viewerId],
    );

    for (const t of TEAM) {
      const added = await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: t.name,
        ...(t.account ? { accountNumber: t.account } : {}),
        ...(t.bank ? { bankCode: t.bank } : {}),
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: t.wage },
      });
      employeeIds[t.key] = added.employeeId as string;
    }

    const run = await approvedRun('2026-03');
    runId = run.runId;

    // Simulate an erased employee after run approval (key shredded in owner ctx + status ended + erased_at stamped)
    const shredClient = await pool.connect();
    try {
      await shredClient.query('BEGIN');
      await shredClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1,
          'org', $1::uuid,
          'actor', 'user',
          'user', $2::uuid,
          'role', 'owner',
          'le_scope', '["*"]'::jsonb,
          'flags', '[]'::jsonb
        ))`,
        [orgId, ownerId],
      );
      await shredClient.query(`SELECT ludy_kernel.subject_key_shred(ARRAY[$1]::text[])`, [
        `employee:${employeeIds.erased}`,
      ]);
      await shredClient.query('COMMIT');
    } catch (err) {
      await shredClient.query('ROLLBACK');
      throw err;
    } finally {
      shredClient.release();
    }
    await rows(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended',
              ended_on = '2015-01-01'::date,
              erased_at = now()
        WHERE org_id = $1 AND id = $2`,
      [orgId, employeeIds.erased],
    );
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns ready VietQR payload and exact status fallbacks for fresh MFA owner and admin, with clean audit row', async () => {
    const res = await rt.query<HrPayrollVietQrList>(
      'hr.payroll.vietqr.list',
      { runId },
      { actor: asMfa(ownerId), orgId },
    );

    expect(res.runId).toBe(runId);
    expect(res.month).toBe('2026-03');
    expect(res.memo).toBe('LUONG032026');
    expect(res.readyCount).toBe(1);
    expect(res.skippedCount).toBe(5);
    expect(res.items).toHaveLength(6);

    const ready = res.items.find((i) => i.employeeId === employeeIds.ready)!;
    expect(ready.status).toBe('ready');
    expect(ready.bankCode).toBe('VCB');
    expect(ready.bankShortName).toBe('Vietcombank');
    expect(ready.napasBin).toBe('970436');
    expect(ready.accountNumber).toBe('1020304050');
    expect(ready.maskedAccount).toBe('******4050');
    expect(ready.memo).toBe('LUONG032026');
    expect(ready.qrPayload).toContain('A000000727');
    expect(ready.qrPayload).toContain('QRIBFTTA');
    expect(ready.qrPayload).toContain('LUONG032026');
    const payload = ready.qrPayload as string;
    expect(payload.slice(-4)).toBe(crc16Ccitt(payload.slice(0, -4)));
    expect(res.readyTotal).toBe(ready.amount);

    const totalSum = res.items.reduce((acc, i) => acc.plus(i.amount), money(0));
    expect(res.total).toBe(totalSum.toFixed(0));

    const cake = res.items.find((i) => i.employeeId === employeeIds.cake)!;
    expect(cake.status).toBe('unsupported_bank_bin');
    expect(cake.napasBin).toBeNull();
    expect(cake.qrPayload).toBeNull();
    expect(cake.accountNumber).toBe('0901234567');

    const nobank = res.items.find((i) => i.employeeId === employeeIds.nobank)!;
    expect(nobank.status).toBe('missing_bank');
    expect(nobank.qrPayload).toBeNull();
    expect(nobank.accountNumber).toBe('8888999900');

    const noacct = res.items.find((i) => i.employeeId === employeeIds.noacct)!;
    expect(noacct.status).toBe('missing_account');
    expect(noacct.accountNumber).toBeNull();
    expect(noacct.maskedAccount).toBeNull();
    expect(noacct.qrPayload).toBeNull();

    const badacct = res.items.find((i) => i.employeeId === employeeIds.badacct)!;
    expect(badacct.status).toBe('invalid_account_format');
    expect(badacct.qrPayload).toBeNull();

    const erased = res.items.find((i) => i.employeeId === employeeIds.erased)!;
    expect(erased.status).toBe('missing_account');
    expect(erased.accountNumber).toBeNull();
    expect(erased.maskedAccount).toBeNull();
    expect(erased.qrPayload).toBeNull();

    // Admin with fresh MFA also succeeds
    const adminRes = await rt.query<HrPayrollVietQrList>(
      'hr.payroll.vietqr.list',
      { runId },
      { actor: asMfa(adminUserId), orgId },
    );
    expect(adminRes.readyCount).toBe(1);

    // Audit event exists with kind='payroll_vietqr' and ZERO plaintext account numbers or employee names
    const audits = await rows<{ command: string; detail: string; rowText: string }>(
      `SELECT command, detail::text AS detail, audit_event::text AS "rowText"
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.payroll.vietqr.list'`,
      [orgId],
    );
    expect(audits.length).toBe(2);
    for (const a of audits) {
      expect(JSON.parse(a.detail)).toMatchObject({
        read: 'sensitive',
        stage: 'before_read',
        kind: 'payroll_vietqr',
      });
      const blob = `${a.detail} ${a.rowText}`;
      for (const t of TEAM) {
        expect(blob).not.toContain(t.name);
        if (t.account) expect(blob).not.toContain(t.account);
      }
    }
  });

  it('folds adjustment lines accurately into employee VietQR amount and totals', async () => {
    const june = await approvedRun('2026-06', async (id) => {
      await exec('hr.payroll.line.adjust', {
        runId: id,
        adjustsRunId: runId,
        employeeId: employeeIds.ready,
        note: 'Thưởng thêm giờ tháng 3',
        gross: '500000',
        pit: '25000',
      });
    });

    const baseRes = await rt.query<HrPayrollVietQrList>(
      'hr.payroll.vietqr.list',
      { runId },
      { actor: asMfa(ownerId), orgId },
    );
    const juneRes = await rt.query<HrPayrollVietQrList>(
      'hr.payroll.vietqr.list',
      { runId: june.runId },
      { actor: asMfa(ownerId), orgId },
    );
    const marchReady = baseRes.items.find((i) => i.employeeId === employeeIds.ready)!;
    const juneReady = juneRes.items.find((i) => i.employeeId === employeeIds.ready)!;
    expect(money(juneReady.amount).minus(marchReady.amount).toFixed(0)).toBe('475000');
    expect(juneRes.memo).toBe('LUONG062026');
    expect(juneRes.total).toBe(money(june.net).toFixed(0));
  });

  it('enforces step-up MFA (with 0 audit rows on refusal), RBAC, cross-org, le_scope, run status, and negative net', async () => {
    const beforeAuditCount = (
      await rows<{ n: string }>(
        `SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.vietqr.list'`,
        [orgId],
      )
    )[0]!.n;

    // 1. No MFA / stale MFA -> STEP_UP_REQUIRED with 0 new audit rows
    await expect(
      rt.query('hr.payroll.vietqr.list', { runId }, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(
      rt.query('hr.payroll.vietqr.list', { runId }, { actor: asStaleMfa(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const afterStepUpRefusal = (
      await rows<{ n: string }>(
        `SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.vietqr.list'`,
        [orgId],
      )
    )[0]!.n;
    expect(afterStepUpRefusal).toBe(beforeAuditCount);

    // 2. Member & viewer -> FORBIDDEN
    for (const who of [memberId, viewerId]) {
      await expect(
        rt.query('hr.payroll.vietqr.list', { runId }, { actor: asMfa(who), orgId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // 3. Cross-org -> HR_RUN_NOT_FOUND
    const stranger = await upsertIdentity(createDb(pool), {
      issuer: 'vietqr-test',
      subject: `stranger-${randomUUID()}`,
      email: `stranger-${randomUUID()}@vietqr.test`,
      name: null,
    });
    const { orgId: otherOrgId } = await createOrg(rt, asUser(stranger), `Công ty khác ${randomUUID().slice(0, 6)}`);
    await expect(
      rt.query('hr.payroll.vietqr.list', { runId }, { actor: asMfa(stranger), orgId: otherOrgId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    // 4. Draft, paid, and closed runs -> HR_RUN_NOT_APPROVED
    const draft = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-07' });
    await expect(
      rt.query('hr.payroll.vietqr.list', { runId: draft.runId }, { actor: asMfa(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_APPROVED', status: 409 });

    const paidRun = await approvedRun('2026-08');
    await rows(`ALTER TABLE ludy_hr.payroll_run DISABLE TRIGGER frozen_row`);
    try {
      for (const st of ['paid', 'closed'] as const) {
        await rows(`UPDATE ludy_hr.payroll_run SET status = $1 WHERE org_id = $2 AND id = $3`, [st, orgId, paidRun.runId]);
        await expect(
          rt.query('hr.payroll.vietqr.list', { runId: paidRun.runId }, { actor: asMfa(ownerId), orgId }),
        ).rejects.toMatchObject({ code: 'HR_RUN_NOT_APPROVED', status: 409 });
      }
    } finally {
      await rows(`ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row`);
    }

    // 5. Negative net -> HR_BANK_FILE_NEGATIVE
    const negRun = await approvedRun('2026-09', async (id) => {
      await exec('hr.payroll.line.adjust', {
        runId: id,
        adjustsRunId: runId,
        employeeId: employeeIds.ready,
        note: 'Khấu trừ hoàn trả',
        gross: '-99000000',
        pit: '0',
      });
    });
    await expect(
      rt.query('hr.payroll.vietqr.list', { runId: negRun.runId }, { actor: asMfa(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'HR_BANK_FILE_NEGATIVE', status: 422 });

    // 6a. Narrow le_scope excluding run.legal_entity_id under ludy_tenant RLS -> HR_RUN_NOT_FOUND (no existence leak)
    const [branch] = await rows<{ id: string }>(
      `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh 2', 'branch', $2) RETURNING id`,
      [orgId, ownerId],
    );
    expect(branch?.id).not.toBe(defaultEntityId);
    const adminDb = createDb(adminPool);
    const makeCtx = (trx: Parameters<typeof payrollVietQrList.handler>[0]['trx']) => ({
      trx,
      orgId,
      actor: asMfa(adminUserId),
      role: 'admin' as const,
      query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [],
    });
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${adminUserId}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branch!.id}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      await expect(payrollVietQrList.handler(makeCtx(trx), { runId })).rejects.toMatchObject({
        code: 'HR_RUN_NOT_FOUND',
        status: 404,
      });
    });

    // 6b. Defense-in-depth ctx_le_scope() guard still refuses FORBIDDEN even if RLS does not filter the row
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${orgId}::uuid,
        'actor', 'user',
        'user', ${adminUserId}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branch!.id}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      await expect(payrollVietQrList.handler(makeCtx(trx), { runId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });

    expect(HR_PAYROLL_VIETQR_MAX_PEOPLE).toBe(100);
  });
});
