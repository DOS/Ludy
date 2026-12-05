// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for HR Stage 11B (#6514, S11-2):
// - Year-end annual leave carry-over preview & commit batch writing opening_balance into toYear-01
// - Q1 expiry trimming unconsumed carried days from opening_balance
// - Unused-leave payout settlement (year-end & Stage 8D offboarding) creating pending payroll_adjustment_item
// - hr.today Q1 expiry alert (<= 30 days, 0 LLM)
// - hr.absence_coverage_summary with carry-over & payout liability (pseudonymized E1..En, 0 raw names/salaries)
// - RBAC, RLS isolation, le_scope, trigger guards, PDPL employee erase, and org_purge cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday } from '@ludy/kernel-contract';
import type {
  HrAbsenceCoverageSnapshot,
  HrAdjustmentItemView,
  HrEmployeeErased,
  HrLeaveBalanceResult,
  HrLeaveCarryoverCommitResult,
  HrLeaveCarryoverExpireResult,
  HrLeaveCarryoverListResult,
  HrLeaveCarryoverPreviewResult,
  HrLeaveCarryoverSettleResult,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateAbsenceCoverageBrief,
  type AbsenceCoverageAi,
  type AbsenceCoveragePorts,
} from '../src/hr-absence-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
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

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('HR Stage 11B leave carry-over, Q1 expiry, and payout settlement on PostgreSQL 17 (#6514)', () => {
  const dbName = `ludy_test_hr11b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = makeMemoryBlobStore();

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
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
    const person = (name: string) =>
      upsertIdentity(db, {
        issuer: 'hr11b',
        subject: `${name}-${tag}`,
        email: `${name}-${tag}@hr11b.test`,
        name: null,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, asUser(owner), `HR11B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    return { orgId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  it('supports preview/commit carry-over into opening_balance, Q1 expiry trimming, payout settlement, Today alerts, Ly coverage, and org_purge', async () => {
    const o = await setupOrg();
    const other = await setupOrg();

    const dept = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      name: 'Kế toán',
      code: 'ACC',
    });

    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Thị Mai',
      departmentId: dept.departmentId,
      employment: { effectiveFrom: '2025-01-01', contractType: 'indefinite', region: 'I', baseWage: '26000000' },
    });
    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Văn Hùng',
      departmentId: dept.departmentId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '13000000' },
    });

    // emp1 took 4 days in 2026 -> 8 unused days in 2026
    await o.exec(o.admin, 'hr.payroll.leave.set', {
      employeeId: emp1.employeeId,
      month: '2026-06',
      kind: 'annual_leave',
      days: '4',
      approved: true,
    });
    // emp2 took 10 days in 2026 -> 2 unused days in 2026
    await o.exec(o.admin, 'hr.payroll.leave.set', {
      employeeId: emp2.employeeId,
      month: '2026-08',
      kind: 'annual_leave',
      days: '10',
      approved: true,
    });

    // Member & viewer cannot access carry-over queries/commands
    await expect(o.query(o.member, 'hr.payroll.leave.carryover.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.payroll.leave.carryover.preview', { fromYear: 2026, toYear: 2027 }),
    ).rejects.toMatchObject({ status: 403 });

    // Preview 2026 -> 2027 with default max 5 days, payoutMode='excess'
    const preview = await o.exec<HrLeaveCarryoverPreviewResult>(o.admin, 'hr.payroll.leave.carryover.preview', {
      fromYear: 2026,
      toYear: 2027,
      payoutMode: 'excess',
    });
    expect(preview.createdOrUpdatedCount).toBe(2);
    expect(preview.totalUnusedDays).toBe('10');
    expect(preview.totalCarriedDays).toBe('7');
    expect(preview.totalPayoutDays).toBe('3');
    // emp1 excess: 3 days * 1,000,000 = 3,000,000 VND
    expect(preview.totalPayoutAmount).toBe('3000000');

    // Commit batch into 2027-01 opening_balance
    const committed = await o.exec<HrLeaveCarryoverCommitResult>(o.admin, 'hr.payroll.leave.carryover.commit', {
      fromYear: 2026,
      toYear: 2027,
    });
    expect(committed.committedCount).toBe(2);
    expect(committed.openingBalanceUpdatedCount).toBe(2);

    const emp1Bal2027 = await o.query<HrLeaveBalanceResult>(o.admin, 'hr.payroll.leave.balance', {
      employeeId: emp1.employeeId,
      year: '2027',
    });
    expect(emp1Bal2027.balance.openingDays).toBe('5');
    expect(emp1Bal2027.balance.remainingAnnualDays).toBe('17');

    // emp1 takes 2 days in Feb 2027 (before 2027-03-31 Q1 expiry)
    await o.exec(o.admin, 'hr.payroll.leave.set', {
      employeeId: emp1.employeeId,
      month: '2027-02',
      kind: 'annual_leave',
      days: '2',
      approved: true,
    });

    // Live list reflects 2 used, 3 remaining carried days for emp1
    const listed = await o.query<HrLeaveCarryoverListResult>(o.admin, 'hr.payroll.leave.carryover.list', {
      fromYear: 2026,
      toYear: 2027,
    });
    const emp1Entry = listed.items.find((i) => i.employeeId === emp1.employeeId)!;
    expect(emp1Entry.usedCarriedDays).toBe('2');
    expect(emp1Entry.remainingCarriedDays).toBe('3');

    // hr.today Q1 expiry alert within 30 days before 2027-03-31 (e.g. 2027-03-10 ICT)
    const todayEarlyMarch = await o.query<TodayItem[]>(o.admin, 'hr.today', {
      now: '2027-03-10T03:00:00Z',
    });
    expect(todayEarlyMarch.find((i) => i.id === 'leave-carryover-expiring')).toMatchObject({
      count: 2,
      severity: 'warn',
      href: '/hr/attendance',
    });

    // Settle emp1's 3 excess payout days into 2027-03 payroll_adjustment_item (pending human approval)
    const settled = await o.exec<HrLeaveCarryoverSettleResult>(o.admin, 'hr.payroll.leave.carryover.settle', {
      entryId: emp1Entry.id,
      adjustmentMonth: '2027-03',
    });
    expect(settled.entry.status).toBe('settled');
    expect(settled.payoutDays).toBe('3');
    expect(settled.payoutAmount).toBe('3000000');

    const adjItems = await o.query<HrAdjustmentItemView[]>(o.admin, 'hr.payroll.adjustment.list', {
      employeeId: emp1.employeeId,
      month: '2027-03',
    });
    const createdAdj = adjItems.find((a) => a.id === settled.payrollAdjustmentId)!;
    expect(createdAdj).toMatchObject({
      kind: 'retro_pay',
      amount: '3000000',
      status: 'pending',
    });

    // Run Q1 expiry as of 2027-04-01 -> emp2 had 2 carried days, 0 used -> both expire and opening_balance trims
    const expired = await o.exec<HrLeaveCarryoverExpireResult>(o.admin, 'hr.payroll.leave.carryover.expire', {
      toYear: 2027,
      asOfDate: '2027-04-01',
    });
    expect(expired.expiredCount).toBe(1);
    expect(expired.totalForfeitedDays).toBe('2');
    expect(expired.entries[0]?.remainingCarriedDays).toBe('0');

    const emp2BalAfterExpiry = await o.query<HrLeaveBalanceResult>(o.admin, 'hr.payroll.leave.balance', {
      employeeId: emp2.employeeId,
      year: '2027',
    });
    expect(emp2BalAfterExpiry.balance.openingDays).toBe('0');
    expect(emp2BalAfterExpiry.balance.remainingAnnualDays).toBe('12');

    // Ly hr.absence_coverage_summary includes carryover liability with pseudonymized E1..En & 0 raw names/salaries
    let seenPrompt = '';
    const coveragePorts: AbsenceCoveragePorts = {
      read: (inp) => o.query<HrAbsenceCoverageSnapshot>(o.admin, 'hr.team.absence_coverage.read', inp),
      record: (leId, departmentId, startOn, endOn, aiReason, absenceCount) =>
        o.exec(o.admin, 'hr.team.absence_coverage.audit', {
          legalEntityId: leId,
          departmentId,
          startOn,
          endOn,
          aiReason,
          absenceCount,
        }),
    };
    const coverageAi: AbsenceCoverageAi = {
      reader: {
        absenceCoverageSummary: async (inp) => {
          const { summarizeAbsenceCoverage } = await import('@ludy/agent');
          return summarizeAbsenceCoverage(inp, {
            generate: async ({ prompt }) => {
              seenPrompt = prompt;
              const parsed = JSON.parse(prompt) as {
                carryoverSummary: { toYear: number; totalCarriedDays: string; totalPayoutDays: string };
              };
              return {
                output: {
                  summary: `Kỳ ${parsed.carryoverSummary.toYear} đã chuyển ${parsed.carryoverSummary.totalCarriedDays} ngày và thanh toán ${parsed.carryoverSummary.totalPayoutDays} ngày.`,
                  highlights: [],
                },
              };
            },
          });
        },
      },
      budget: new DraftBudget(),
    };
    const brief = await generateAbsenceCoverageBrief(coverageAi, coveragePorts, o.orgId, o.owner, {
      startOn: '2027-03-01',
      endOn: '2027-03-10',
      lang: 'vi',
    });
    expect(seenPrompt).not.toContain('Nguyễn Thị Mai');
    expect(seenPrompt).not.toContain('Trần Văn Hùng');
    expect(seenPrompt).not.toContain('Kế toán');
    expect(seenPrompt).not.toContain('26000000');
    expect(seenPrompt).not.toContain('3000000');
    expect(brief.ai.ok).toBe(true);
    expect(brief.carryoverSummary).toMatchObject({
      toYear: 2027,
      totalEntries: 2,
      totalPayoutAmount: '3000000',
    });

    // Cross-org isolation: other org cannot list or settle
    const otherList = await other.query<HrLeaveCarryoverListResult>(other.owner, 'hr.payroll.leave.carryover.list', {});
    expect(otherList.items).toHaveLength(0);
    await expect(
      other.exec(other.owner, 'hr.payroll.leave.carryover.cancel', { entryId: emp1Entry.id }),
    ).rejects.toMatchObject({ status: 404 });

    // Stage 8D offboarding unused-leave payout settlement for emp2 in 2027
    const todayVn = vietnamToday(new Date());
    const offMonth = todayVn.slice(0, 7);
    const offSettled = await o.exec<HrLeaveCarryoverSettleResult>(
      o.admin,
      'hr.payroll.leave.carryover.settle_offboarding',
      {
        employeeId: emp2.employeeId,
        endedOn: '2027-06-30',
        adjustmentMonth: offMonth,
      },
    );
    expect(offSettled.entry.fromYear).toBe(2027);
    expect(offSettled.entry.toYear).toBe(2027);
    expect(offSettled.entry.status).toBe('settled');
    expect(offSettled.payoutDays).toBe('6');
    expect(offSettled.payoutAmount).toBe('3000000');

    // Audit facts omit raw money/day counts
    const { rows: auditRows } = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'hr.payroll.leave.carryover.%'`,
      [o.orgId],
    );
    for (const a of auditRows) {
      expect(a.detail).not.toContain('3000000');
      expect(a.detail).not.toContain('Nguyễn Thị Mai');
    }

    // PDPL employee erasure + org_purge cleanup
    const past10y = addDaysIso(todayVn, -3660);
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = $2 WHERE org_id = $1 AND id = $3`,
      [o.orgId, past10y, emp2.employeeId],
    );
    const erased = await o.exec<HrEmployeeErased>(
      o.owner,
      'hr.payroll.employee.erase',
      { employeeId: emp2.employeeId },
      asMfa(o.owner),
    );
    expect(erased.employeeId).toBe(emp2.employeeId);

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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 11B purge check' });
    expect(purged.kind).toBe('purged');
    const { rows: [leftRow] } = await adminPool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_hr.leave_carryover_entry WHERE org_id = $1`,
      [o.orgId],
    );
    expect(leftRow?.cnt).toBe(0);
  });

  it('accumulates existing opening_balance on commit and closes prior committed carry-over on offboarding settlement', async () => {
    const o = await setupOrg();
    const emp = await o.exec<{ employeeId: string; legalEntityId: string }>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Hoàng Nam',
      baseWage: '26000000',
      payBasis: 'monthly',
      effectiveFrom: '2026-01-01',
    });

    // Seed an existing 2027-01 opening_balance before committing 2026 -> 2027 carry-over.
    await o.exec<HrWritten>(o.admin, 'hr.payroll.leave.set', {
      employeeId: emp.employeeId,
      month: '2027-01',
      kind: 'opening_balance',
      days: '2',
      approved: true,
    });

    const previewed = await o.exec<HrLeaveCarryoverPreviewResult>(o.admin, 'hr.payroll.leave.carryover.preview', {
      fromYear: 2026,
      toYear: 2027,
      payoutMode: 'none',
    });
    expect(previewed.createdOrUpdatedCount).toBe(1);
    const entryId = previewed.entries[0]!.id;

    const committed = await o.exec<HrLeaveCarryoverCommitResult>(o.admin, 'hr.payroll.leave.carryover.commit', {
      fromYear: 2026,
      toYear: 2027,
    });
    expect(committed.committedCount).toBe(1);

    // 2 (pre-existing) + 5 (committed) = 7 openingDays in 2027.
    const bal2027 = await o.query<HrLeaveBalanceResult>(o.admin, 'hr.payroll.leave.balance', {
      employeeId: emp.employeeId,
      year: '2027',
    });
    expect(bal2027.balance.openingDays).toBe('7');

    // Offboarding settlement closes the committed 2026->2027 carry-over row so it cannot be settled twice.
    const todayVn = vietnamToday(new Date());
    const offMonth = todayVn.slice(0, 7);
    const offSettled = await o.exec<HrLeaveCarryoverSettleResult>(
      o.admin,
      'hr.payroll.leave.carryover.settle_offboarding',
      {
        employeeId: emp.employeeId,
        endedOn: '2027-03-31',
        adjustmentMonth: offMonth,
      },
    );
    expect(offSettled.payoutDays).toBe('10');

    const listedAfter = await o.query<HrLeaveCarryoverListResult>(o.admin, 'hr.payroll.leave.carryover.list', {
      employeeId: emp.employeeId,
      fromYear: 2026,
      toYear: 2027,
    });
    expect(listedAfter.items[0]?.id).toBe(entryId);
    expect(listedAfter.items[0]?.status).toBe('expired');
    expect(listedAfter.items[0]?.remainingCarriedDays).toBe('0');

    await expect(
      o.exec(o.admin, 'hr.payroll.leave.carryover.settle', {
        entryId,
        adjustmentMonth: offMonth,
        settleRemainingCarried: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'HR_CARRYOVER_ZERO_PAYOUT' });
  });
});
