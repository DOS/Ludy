// SPDX-License-Identifier: AGPL-3.0-only
// The HR module's monthly pay run (#2531, payroll plan 6.2 and 6.3, ADR-0046) on a real PostgreSQL 17, through the runtime:
// - opening a month computes every person's line from the stored terms and the dated rules, to the figures of the calculator (#2529), and copies what recurs from last month;
// - approving is R3 (a fresh second factor), refuses while a rule a line used is `commentary` (listing the rows with their sources), a refused line, a changed sheet and an unaccepted flag;
// - an approved run and its lines never change: the commands refuse and so does the database, whoever writes;
// - a correction is an adjustment line in a later run; a payslip is a view of the stored line;
// - owners and admins only, in the commands and in the database; no audit row carries a name or an amount;
// - the owner's org export carries the payroll tables through the owner-run path (#2676), with no plain number, an audit row naming each table, the refusals, and the download route.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { OWNER_RUN_EXPORT_TABLE_NAMES, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HrDeclarationDocument, HrPayslip, HrRunSheet, HrRunSummary, HrRunWritten, HrWritten } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, SUBJECT_WRAP_INFO, SubjectVault, defineCommand, defineQuery, parseVaultKey, sha256Hex, type BlobStore, type CommandDef, type QueryDef } from '@ludy/kernel-runtime';
import { calculatePayroll, PAYROLL_RULES } from '@ludy/l10n-vn';
import { hrCommands, hrManifest, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// A blob store in memory, for the HTTP app of the org export tests.
class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

// One file of a zip (an xlsx) by name, from the central directory: enough to read a workbook back without a spreadsheet library.
function zipEntry(zip: Uint8Array, name: string): string | null {
  const buf = Buffer.from(zip);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n -= 1) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    if (buf.toString('utf8', at + 46, at + 46 + nameLen) === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

// Every rule of the shipped set is `commentary` until the accountant confirms it (#2535), so a real approval cannot pass yet. The tests that approve confirm the rows for the test: the
// array module code reads is the one mutated here, in place; a test that needs the gate puts the status back.
vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});
const setRuleStatus = (status: 'confirmed' | 'commentary') => {
  for (const row of PAYROLL_RULES) (row as { status: string }).status = status;
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const MONTH = '2026-11';
const PREVIOUS = '2026-10';
const NAMES = ['Nguyễn Thị Hằng Canary', 'Trần Văn Hai Canary', 'Lê Thu Cúc Canary'];
const WAGES = ['15000000', '9000000', '30000000'];

suite('HR monthly pay run on PostgreSQL (#2531)', () => {
  const dbName = `ludy_test_hrrun_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let appUrl = '';
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  // What a member would see in the two tables, and a write a member attempts, so the database's policies and guard are what answer (the module's access lists would refuse first).
  const PEEK = defineQuery({
    name: 't2531.peek',
    input: z.object({}),
    access: ['owner', 'admin', 'member', 'viewer'],
    handler: async (ctx) => {
      const runs = await ctx.trx.selectFrom('ludy_hr.payroll_run').select('id').where('org_id', '=', ctx.orgId).execute();
      const lines = await ctx.trx.selectFrom('ludy_hr.payroll_line').select('id').where('org_id', '=', ctx.orgId).execute();
      return { runs: runs.length, lines: lines.length };
    },
  }) as QueryDef<unknown, unknown>;
  // A change of a line by a statement that skips the commands, by whoever the caller is: the guard of the database answers.
  const TOUCH_LINE = defineCommand({
    name: 't2531.touch_line',
    input: z.object({ lineId: z.string() }),
    risk: 'R1',
    sideEffect: 'internal',
    access: ['owner', 'admin', 'member', 'viewer'],
    writes: [],
    handler: async (ctx, input) => {
      await ctx.trx.updateTable('ludy_hr.payroll_line').set({ updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', input.lineId).execute();
      return {};
    },
  }) as CommandDef<unknown, unknown>;

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function org() {
    const tag = randomUUID().slice(0, 8);
    const person = (name: string) => upsertIdentity(createDb(pool), { issuer: 'hrrun', subject: `${name}-${tag}`, email: `${name}-${tag}@hr.test`, name: null });
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Lương ${tag}`);
    await withAdmin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgId, admin, member, viewer]));
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId)) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) => rt.query<O>(name, input, { actor: asUser(userId), orgId });
    const hire = (extra: Record<string, unknown> = {}, wage = WAGES[0], name = NAMES[0]) =>
      exec<HrWritten>(owner, 'hr.payroll.employee.add', { displayName: name, employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: wage }, ...extra });
    const team = async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await hire({}, WAGES[i], NAMES[i])).employeeId as string);
      return ids;
    };
    const open = (month = MONTH, extra: Record<string, unknown> = {}) => exec<HrRunWritten>(owner, 'hr.payroll.run.open', { month, ...extra });
    const sheet = (runId: string, who = owner) => query<HrRunSheet>(who, 'hr.payroll.run.sheet', { runId });
    const approve = (runId: string, fingerprint: string, extra: Record<string, unknown> = {}) => exec<HrRunWritten>(owner, 'hr.payroll.run.approve', { runId, fingerprint, ...extra }, asMfa(owner));
    const audits = (command: string) => withAdmin(async (c) => (await c.query<{ outcome: string; detail: unknown }>('SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 ORDER BY id', [orgId, command])).rows);
    return { orgId, slug, owner, admin, member, viewer, exec, query, hire, team, open, sheet, approve, audits };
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
    const login = new URL(url.toString());
    login.username = 'ludy_worker';
    login.password = 'test-worker-pw';
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    pool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: login.toString(), max: 2 });
    const register = (target: pg.Pool) =>
      new Runtime(createDb(target), {
        manifests: TEST_MANIFESTS,
        subjectVault,
        readAuditKey: randomBytes(32),
      }).register({ commands: [...kernelCommands, ...hrCommands, TOUCH_LINE], queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, PEEK] });
    rt = register(pool);
    workerRt = register(workerPool).register({ commands: [orgPurgeCommand({ store: new MemoryStore() })] });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  it('opens a month of three employees with the figures of the calculator, and the sheet shows each breakdown and the totals', async () => {
    setRuleStatus('commentary');
    const o = await org();
    await o.team();
    const written = await o.open();
    expect(written.lines).toBe(3);
    const s = await o.sheet(written.runId);
    expect(s.run).toMatchObject({ month: MONTH, status: 'draft', workingDays: '26.0' });
    expect(s.lines).toHaveLength(3);
    for (const line of s.lines) {
      const wage = WAGES[NAMES.indexOf(line.employeeName)] as string;
      const expected = calculatePayroll(
        { region: 'I', contract: 'indefinite', contractTermMonths: null, resident: true, insured: true, baseWage: wage, allowances: [] },
        { month: MONTH, standardWorkingDays: '26' },
        PAYROLL_RULES,
      );
      expect(line.status).toBe('calculated');
      // Stored as numeric(20,2): the same amounts, with the two decimals the column keeps.
      const stored = Object.fromEntries(Object.entries(line.figures ?? {}).map(([k, v]) => [k, Number(v)]));
      expect(stored).toMatchObject({
        gross: Number(wage),
        employeeInsurance: Number(expected.employeeInsurance),
        employerInsurance: Number(expected.employerInsurance),
        unionFee: Number(expected.unionFee),
        pit: Number(expected.pit),
        net: Number(expected.net),
        employerCost: Number(expected.employerCost),
      });
      expect(line.breakdown).toMatchObject({ pay: { baseWage: wage }, insurance: { funds: expect.any(Array) }, tax: { mode: 'progressive' } });
    }
    // The totals are the lines' sums, in decimals.
    const sum = (key: 'gross' | 'net' | 'pit') => s.lines.reduce((acc, l) => acc + Number(l.figures?.[key]), 0);
    expect(Number(s.totals.gross)).toBe(sum('gross'));
    expect(Number(s.totals.net)).toBe(sum('net'));
    expect(Number(s.totals.gross)).toBe(54_000_000);
    // A second run of the same month is refused; the list shows the run with its totals.
    await expect(o.open()).rejects.toMatchObject({ code: 'HR_RUN_EXISTS' });
    const list = await o.query<HrRunSummary[]>(o.admin, 'hr.payroll.run.list', {});
    expect(list).toEqual([expect.objectContaining({ id: written.runId, month: MONTH, lines: 3, refused: 0, status: 'draft' })]);
  });

  it('copies what recurs from last month and starts the rest empty, and recalculates when the inputs, the working days or the terms change', async () => {
    setRuleStatus('commentary');
    const o = await org();
    const [first] = await o.team();
    const previous = await o.open(PREVIOUS);
    const before = await o.sheet(previous.runId);
    const line = before.lines.find((l) => l.employeeId === first) as HrRunSheet['lines'][number];
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: line.id,
      inputs: {
        allowances: [{ label: 'Ăn trưa', amount: '1000000', type: 'meal_cash', namedInContract: false }],
        bonus: '2000000',
        overtime: [{ dayKind: 'normal_day', night: false, hours: '10' }],
        unpaidLeaveDays: '2',
      },
    });
    const edited = (await o.sheet(previous.runId)).lines.find((l) => l.id === line.id) as HrRunSheet['lines'][number];
    expect(Number(edited.figures?.gross)).toBeGreaterThan(15_000_000);
    expect(edited.breakdown).toMatchObject({ pay: { overtime: [expect.objectContaining({ hours: '10' })] } });
    const next = await o.open(MONTH);
    const copied = (await o.sheet(next.runId)).lines.find((l) => l.employeeId === first) as HrRunSheet['lines'][number];
    expect(copied.inputs).toMatchObject({ allowances: [expect.objectContaining({ label: 'Ăn trưa' })], bonus: '0', unpaidLeaveDays: '0', overtime: [] });
    // Other working days change the proration; a raise since the month was opened enters a recalculation.
    const unpaid = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.line.inputs.set', { lineId: copied.id, inputs: { ...copied.inputs, unpaidLeaveDays: '1' } });
    expect(unpaid.runId).toBe(next.runId);
    const days = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.recalculate', { runId: next.runId, workingDays: '22' });
    expect(days.lines).toBe(3);
    await o.exec(o.owner, 'hr.payroll.employment.add', { employeeId: first, effectiveFrom: '2026-11-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' });
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: next.runId });
    const raised = (await o.sheet(next.runId)).lines.find((l) => l.employeeId === first) as HrRunSheet['lines'][number];
    expect((await o.sheet(next.runId)).run.workingDays).toBe('22.0');
    expect(raised.breakdown).toMatchObject({ pay: { baseWage: expect.stringMatching(/^19\d{6}/) } });
  });

  it('flags a new hire, a person leaving, a failed check and a net pay under the minimum wage, and refuses a month the calculator cannot compute', async () => {
    setRuleStatus('commentary');
    const o = await org();
    const ids = await o.team();
    const hired = await o.hire({ displayName: 'Phạm Mới Canary', employment: { effectiveFrom: '2026-11-10', contractType: 'indefinite', region: 'I', baseWage: '4000000' } });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: ids[1], endedOn: '2026-11-20' });
    const term = await o.hire({ displayName: 'Vũ Hợp Đồng Canary', employment: { effectiveFrom: '2026-01-01', contractType: 'fixed_term', region: 'I', baseWage: '8000000' } });
    const run = await o.open();
    const s = await o.sheet(run.runId);
    const of = (id: string) => s.lines.find((l) => l.employeeId === id) as HrRunSheet['lines'][number];
    expect(of(hired.employeeId as string).flags).toEqual(expect.arrayContaining(['new_hire', 'check_minimum_wage', 'net_below_minimum']));
    expect(of(ids[1] as string).flags).toContain('ends_this_month');
    // A fixed-term contract with no term typed is refused for that person, not guessed: no figure, a reason, and the run cannot be approved.
    const refused = of(term.employeeId as string);
    expect(refused).toMatchObject({ status: 'refused', figures: null });
    expect(refused.refusal).toBeTruthy();
    expect(refused.flags).toEqual(expect.arrayContaining(['refused', 'fixed_term_months_missing']));
    expect(s.obstacles).toContain('refused_lines');
    expect(s.approvable).toBe(false);
    // Typing the term computes it.
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: refused.id, inputs: { ...refused.inputs, contractTermMonths: 12 } });
    expect((await o.sheet(run.runId)).lines.find((l) => l.employeeId === term.employeeId)).toMatchObject({ status: 'calculated' });
  });

  it('refuses the approval while a rule a line used is commentary, listing the rows with their sources, and accepts it once they are confirmed', async () => {
    const o = await org();
    await o.team();
    const run = await o.open();
    setRuleStatus('commentary');
    const s = await o.sheet(run.runId);
    expect(s.blocking.length).toBeGreaterThan(0);
    expect(s.obstacles).toContain('rules_commentary');
    expect(s.approvable).toBe(false);
    expect(s.blocking[0]).toMatchObject({ status: 'commentary', cite: expect.any(String), confidence: expect.any(String) });
    const refusal = await o.approve(run.runId, s.fingerprint).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: 'HR_RULES_COMMENTARY', details: { rules: expect.arrayContaining([expect.objectContaining({ id: s.blocking[0]?.id, cite: s.blocking[0]?.cite })]) } });
    expect((await o.sheet(run.runId)).run.status).toBe('draft');
    // The accountant has confirmed the rows (here, for the test): the same sheet is approvable.
    setRuleStatus('confirmed');
    const confirmed = await o.sheet(run.runId);
    expect(confirmed.blocking).toEqual([]);
    expect(confirmed.approvable).toBe(true);
    expect(confirmed.fingerprint).toBe(s.fingerprint);
    setRuleStatus('commentary');
  });

  it('approves with a fresh second factor only, by an owner or admin, never an agent; the figures must be the ones shown; a flag needs an acceptance', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    const ids = await o.team();
    await o.hire({ displayName: 'Phạm Thấp Canary', employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '4000000' } });
    const run = await o.open();
    const s = await o.sheet(run.runId);
    // No fresh second factor (aal1), a member, a viewer and an agent are refused.
    await expect(o.exec(o.owner, 'hr.payroll.run.approve', { runId: run.runId, fingerprint: s.fingerprint, acceptFlags: true })).rejects.toMatchObject({ code: expect.stringMatching(/STEP_UP|MFA/) });
    for (const who of [o.member, o.viewer]) await expect(o.exec(who, 'hr.payroll.run.approve', { runId: run.runId, fingerprint: s.fingerprint }, asMfa(who))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rt.execute('hr.payroll.run.approve', { runId: run.runId, fingerprint: s.fingerprint }, { actor: { type: 'agent', agentId: randomUUID(), onBehalfOf: o.owner } as never, orgId: o.orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The sheet changed after it was shown: the old fingerprint is refused.
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: (s.lines.find((l) => l.employeeId === ids[0]) as HrRunSheet['lines'][number]).id, inputs: { bonus: '1000000' } });
    await expect(o.approve(run.runId, s.fingerprint, { acceptFlags: true })).rejects.toMatchObject({ code: 'HR_RUN_CHANGED' });
    const fresh = await o.sheet(run.runId);
    // The line under the minimum wage is a flag, not a refusal: it needs the person's word that they have seen it.
    await expect(o.approve(run.runId, fresh.fingerprint)).rejects.toMatchObject({ code: 'HR_FLAGS_NOT_ACCEPTED' });
    const approved = await o.approve(run.runId, fresh.fingerprint, { acceptFlags: true });
    expect(approved.runId).toBe(run.runId);
    const after = await o.sheet(run.runId);
    expect(after.run).toMatchObject({ status: 'approved' });
    expect(after.run.approvedAt).toBeTruthy();
    expect(after.totals).toEqual(fresh.totals);
    expect(after.rules.length).toBeGreaterThan(0);
    // The record of the approval: who, when, the fingerprint and the rules as they were.
    const row = await withAdmin(async (c) => (await c.query<{ approved_by: string; approval: { fingerprint: string; flagsAccepted: boolean; rules: { id: string }[] } }>('SELECT approved_by, approval FROM ludy_hr.payroll_run WHERE id = $1', [run.runId])).rows[0]);
    expect(row?.approved_by).toBe(o.owner);
    expect(row?.approval).toMatchObject({ fingerprint: fresh.fingerprint, flagsAccepted: true });
    expect(row?.approval.rules.length).toBe(after.rules.length);
    await expect(o.approve(run.runId, fresh.fingerprint, { acceptFlags: true })).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
    setRuleStatus('commentary');
  });

  it('refuses to approve lines that no longer match the people, their terms and the rules, until the sheet is recalculated', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    const ids = await o.team();
    const run = await o.open();
    // A raise and a new hire after the month was opened: the shown figures are out of date, so the approval is refused even with the sheet's own fingerprint.
    await o.exec(o.owner, 'hr.payroll.employment.add', { employeeId: ids[0], effectiveFrom: '2026-11-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' });
    const before = await o.sheet(run.runId);
    await expect(o.approve(run.runId, before.fingerprint)).rejects.toMatchObject({ code: 'HR_RUN_STALE' });
    await o.hire({}, '12000000', 'Đỗ Mới Canary');
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId });
    const after = await o.sheet(run.runId);
    expect(after.lines).toHaveLength(4);
    await o.approve(run.runId, after.fingerprint);
    expect((await o.sheet(run.runId)).run.status).toBe('approved');
    setRuleStatus('commentary');
  });

  it('takes a person no longer paid out of the sheet on recalculation, and refuses to approve while their line is still there', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    const ids = await o.team();
    const run = await o.open();
    expect((await o.sheet(run.runId)).lines).toHaveLength(3);
    // The second employee is ended on the last day of the month before: they are not paid in November, but their line was opened with the sheet.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: ids[1], endedOn: '2026-10-31' });
    const before = await o.sheet(run.runId);
    await expect(o.approve(run.runId, before.fingerprint)).rejects.toMatchObject({ code: 'HR_RUN_STALE' });
    await o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId });
    const after = await o.sheet(run.runId);
    expect(after.lines.map((l) => l.employeeId).sort()).toEqual([ids[0], ids[2]].sort());
    expect(Number(after.totals.gross)).toBe(45_000_000);
    await o.approve(run.runId, after.fingerprint);
    const [recalc] = (await o.audits('hr.payroll.run.recalculate')).slice(-1);
    expect(recalc?.detail).toMatchObject({ removed: 1 });
    // An approved month never loses a line, not even to a recalculation or a direct delete.
    await expect(o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId })).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
    await expect(withAdmin((c) => c.query('DELETE FROM ludy_hr.payroll_line WHERE id = $1', [after.lines[0]?.id]))).rejects.toThrow(/frozen/);
    setRuleStatus('commentary');
  });

  it('refuses TRUNCATE of the pay run tables to every role, the table owner included', async () => {
    await org();
    for (const table of ['ludy_hr.payroll_line', 'ludy_hr.payroll_run']) {
      await expect(withAdmin((c) => c.query(`TRUNCATE ${table} CASCADE`)), table).rejects.toThrow(/is append-only/);
    }
  });

  it('never changes an approved run or its lines: the commands refuse, and so does the database for anyone', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    await o.team();
    const run = await o.open();
    const s = await o.sheet(run.runId);
    await o.approve(run.runId, s.fingerprint);
    const line = s.lines[0] as HrRunSheet['lines'][number];
    await expect(o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: line.id, inputs: { bonus: '1' } })).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
    await expect(o.exec(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId })).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
    // The database's guard answers (its error is a permission error, whatever the caller).
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(o.exec(o.owner, 't2531.touch_line', { lineId: line.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    } finally {
      logged.mockRestore();
    }
    // Even the table's owner with the role that bypasses row security meets the guard (it fires in replica mode as well).
    await expect(withAdmin((c) => c.query('UPDATE ludy_hr.payroll_line SET net = 1 WHERE id = $1', [line.id]))).rejects.toThrow(/frozen/);
    await expect(withAdmin((c) => c.query("UPDATE ludy_hr.payroll_run SET status = 'draft', approved_at = NULL, approved_by = NULL, approval = NULL WHERE id = $1", [run.runId]))).rejects.toThrow(/frozen/);
    await expect(withAdmin((c) => c.query('DELETE FROM ludy_hr.payroll_line WHERE id = $1', [line.id]))).rejects.toThrow(/frozen/);
    await expect(
      withAdmin(async (c) => {
        await c.query("SET session_replication_role = 'replica'");
        await c.query('UPDATE ludy_hr.payroll_line SET net = 1 WHERE id = $1', [line.id]);
      }),
    ).rejects.toThrow(/frozen/);
    // The run is unchanged.
    expect((await o.sheet(run.runId)).totals).toEqual(s.totals);
    setRuleStatus('commentary');
  });

  it('corrects an approved month by an adjustment line in a later run, and shows a payslip as the stored facts of a person-month', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    const ids = await o.team();
    const october = await o.open(PREVIOUS);
    const octoberSheet = await o.sheet(october.runId);
    await o.approve(october.runId, octoberSheet.fingerprint);
    const november = await o.open(MONTH);
    // A correction in the same month or in an unapproved one is refused; in a later run it is a signed line that changes the totals.
    await expect(o.exec(o.owner, 'hr.payroll.line.adjust', { runId: october.runId, adjustsRunId: october.runId, employeeId: ids[0], note: 'x', gross: '1' })).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT' });
    await expect(o.exec(o.owner, 'hr.payroll.line.adjust', { runId: november.runId, adjustsRunId: november.runId, employeeId: ids[0], note: 'x', gross: '1' })).rejects.toMatchObject({ code: 'HR_ADJUST_NOT_APPROVED' });
    // A person with no pay line in the corrected month cannot be corrected there.
    const late = await o.hire({ displayName: 'Hồ Muộn Canary', employment: { effectiveFrom: '2026-11-15', contractType: 'indefinite', region: 'I', baseWage: '9000000' } });
    await expect(o.exec(o.owner, 'hr.payroll.line.adjust', { runId: november.runId, adjustsRunId: october.runId, employeeId: late.employeeId, note: 'x', gross: '1' })).rejects.toMatchObject({ code: 'HR_ADJUST_NOT_PAID' });
    const adjusted = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.line.adjust', { runId: november.runId, adjustsRunId: october.runId, employeeId: ids[0], note: 'Tính thiếu tiền làm thêm giờ tháng 10', gross: '500000', pit: '25000' });
    const s = await o.sheet(november.runId);
    const adjustment = s.lines.find((l) => l.id === adjusted.lineId) as HrRunSheet['lines'][number];
    expect(adjustment).toMatchObject({ kind: 'adjustment', adjustsMonth: PREVIOUS, note: 'Tính thiếu tiền làm thêm giờ tháng 10', figures: expect.objectContaining({ gross: '500000.00', net: '475000.00', employerCost: '500000.00', pit: '25000.00' }) });
    expect(Number(s.totals.gross)).toBe(54_500_000);
    // The October lines are as they were.
    expect((await o.sheet(october.runId)).totals).toEqual(octoberSheet.totals);
    // A payslip is the stored line: the same figures and breakdown, the period, the employer and the person; an adjustment has none.
    const payLine = octoberSheet.lines[0] as HrRunSheet['lines'][number];
    const slip = await o.query<HrPayslip>(o.admin, 'hr.payroll.line.payslip', { lineId: payLine.id });
    expect(slip).toMatchObject({ month: PREVIOUS, status: 'approved', employeeName: payLine.employeeName, figures: payLine.figures, breakdown: payLine.breakdown });
    expect(slip.employerName.length).toBeGreaterThan(0);
    await expect(o.query(o.owner, 'hr.payroll.line.payslip', { lineId: adjustment.id })).rejects.toMatchObject({ code: 'HR_NO_PAYSLIP' });
    setRuleStatus('commentary');
  });

  it('keeps a member, a viewer and the system out of the runs, the lines and the database rows', async () => {
    setRuleStatus('commentary');
    const o = await org();
    await o.team();
    const run = await o.open();
    const s = await o.sheet(run.runId);
    for (const who of [o.member, o.viewer]) {
      await expect(o.query(who, 'hr.payroll.run.list', {}), 'list').rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(o.sheet(run.runId, who), 'sheet').rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(o.query(who, 'hr.payroll.line.payslip', { lineId: (s.lines[0] as HrRunSheet['lines'][number]).id }), 'payslip').rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(o.exec(who, 'hr.payroll.run.open', { month: '2026-12' }), 'open').rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await o.query(who, 't2531.peek')).toEqual({ runs: 0, lines: 0 });
    }
    expect(await o.query(o.admin, 't2531.peek')).toEqual({ runs: 1, lines: 3 });
    // A refused read leaves no audit row of a read; an allowed one leaves one before it.
    expect((await o.audits('hr.payroll.run.list')).length).toBe(0);
    await o.query(o.admin, 'hr.payroll.run.list', {});
    expect((await o.audits('hr.payroll.run.list')).map((a) => a.outcome)).toEqual(['ok']);
  });

  it('leaves no name and no amount in any audit row', async () => {
    setRuleStatus('confirmed');
    const o = await org();
    await o.team();
    const run = await o.open();
    const s = await o.sheet(run.runId);
    await o.approve(run.runId, s.fingerprint);
    const all = await withAdmin(async (c) => (await c.query<{ row: string }>('SELECT audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1', [o.orgId])).rows.map((r) => r.row).join('\n'));
    for (const needle of [...NAMES, '15000000', '9000000', '30000000', '54000000']) expect(all, needle).not.toContain(needle);
    const [approval] = await o.audits('hr.payroll.run.approve');
    expect(approval?.detail).toMatchObject({ runId: run.runId, month: MONTH, lines: 3, approval: { redacted: 'sensitive' } });
    // The fingerprint is a plain hash over inputs and figures: audit rows reach the WORM archive, so it stays in the run's own approval record and out of every audit row.
    expect(approval?.detail).not.toHaveProperty('fingerprint');
    expect(all, 'the approval fingerprint').not.toContain(s.fingerprint);
    setRuleStatus('commentary');
  });

  // ---- The owner's org export carries the payroll people through the owner-run path (#2676). Folded into this file, which already has a migrated database, so CI creates and
  // migrates no database of its own for it (the database shards are near their 20 minute limit, #2736).
  const EXPORT_IDENTITY = '079 123 456 789';
  const EXPORT_IDENTITY_DIGITS = '079123456789';
  const EXPORT_ACCOUNT = '1903 4455 6677 88';
  const EXPORT_ACCOUNT_DIGITS = '19034455667788';
  const EXPORT_TAX = '3498120657';
  const EXPORT_INSURANCE = '9071263845';
  const EXPORT_NAME = 'Nguyễn Thị Hằng Export';
  const EXPORT_DEPENDENT = 'Nguyễn Văn Con Export';
  const system = { type: 'system' as const, component: 'org-export' };

  // An org with one employee (the identity and account numbers sealed), a dependent and a draft pay run; `closing` moves it to offboarding (R3, a fresh second factor), as an owner closing it does.
  async function exportOrg(closing = false) {
    const o = await org();
    const employee = await o.hire({ address: '12 Đường Canary, Quận 1', identityNumber: EXPORT_IDENTITY, accountNumber: EXPORT_ACCOUNT, birthDate: '1990-05-17', taxCode: EXPORT_TAX, insuranceNumber: EXPORT_INSURANCE }, WAGES[0], EXPORT_NAME);
    await o.exec(o.owner, 'hr.payroll.dependent.add', { employeeId: employee.employeeId, displayName: EXPORT_DEPENDENT, relation: 'child', registeredOn: '2026-02-01' });
    await o.exec(o.owner, 'hr.payroll.leave.set', { employeeId: employee.employeeId, month: '2026-06', kind: 'annual_leave', days: '1', approved: true });
    await o.open('2026-06');
    if (closing) await rt.execute('kernel.org.offboard', { confirmSlug: o.slug }, { actor: asMfa(o.owner), orgId: o.orgId });
    return o;
  }

  const read = async (runtime: Runtime, table: string, actor: Parameters<Runtime['stream']>[2]['actor'], orgId: string) => {
    const lines: string[] = [];
    await runtime.stream('kernel.org.export.people', { table }, { actor, orgId }, async (raw) => {
      lines.push(...(raw as { lines: string[] }).lines);
    });
    return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  };

  // The payroll declaration exports (#2533): figures from approved runs only, sealed identifiers opened in the audited sensitive path only, owners and admins only, no caching.
  const DECL_IDENTITY = '079 321 654 987';
  const DECL_IDENTITY_DIGITS = '079321654987';
  const DECL_TAX = '8765432101';
  const DECL_INSURANCE = '7305186294';
  async function declarationOrg() {
    setRuleStatus('confirmed');
    const o = await org();
    const an = await o.hire({ identityNumber: DECL_IDENTITY, taxCode: DECL_TAX, insuranceNumber: DECL_INSURANCE, birthDate: '1990-05-17' }, '35000000', NAMES[0]);
    const binh = await o.hire({ identityNumber: '079 111 222 333' }, WAGES[1], NAMES[1]);
    const chi = await o.hire({ taxCode: '1234567890' }, WAGES[2], NAMES[2]);
    const formula = await o.hire({}, '12000000', '=HYPERLINK("http://example.test","click")');
    for (const id of [chi.employeeId, formula.employeeId]) await o.exec(o.owner, 'hr.payroll.employee.finalization.set', { employeeId: id, year: 2026, authorized: true });
    const months = ['2026-07', '2026-08'];
    for (const month of months) {
      const run = await o.open(month);
      await o.approve(run.runId, (await o.sheet(run.runId)).fingerprint, { acceptFlags: true });
    }
    // The third month stays a draft: it is in no declaration.
    await o.open('2026-09');
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: binh.employeeId, endedOn: '2026-08-15' });
    setRuleStatus('commentary');
    // A declaration read needs a second factor used in the last 5 minutes: the default here; `fresh = false` is a session without one.
    const get = (who: string, kind: string, period: string, fresh = true) => rt.query<HrDeclarationDocument>('hr.payroll.declaration.get', { kind, period }, { actor: fresh ? asMfa(who) : asUser(who), orgId: o.orgId });
    return { o, an, binh, chi, formula, get };
  }

  it('(declarations, #2533) ties a quarter to the approved runs: a draft month is left out, a leaver stays for the months paid, the sealed identifiers are opened for the people in it', async () => {
    const { o, get } = await declarationOrg();
    const doc = await get(o.owner, 'kk', '2026-Q3');
    expect(doc.title.toLowerCase()).toContain('bảng kê để khai báo');
    expect(doc.layout.version).toBe('ludy-hr-05kk/1');
    expect(doc.draft).toContain('dòng 14');
    expect(doc.header.find((h) => h.label.startsWith('Tháng chưa'))?.value).toBe('2026-09');
    // The list says which approved months it used.
    expect(doc.used).toEqual({ months: ['2026-07', '2026-08'] });
    expect(doc.header.find((h) => h.label.startsWith('Bảng lương đã duyệt'))?.value).toBe('2026-07, 2026-08');
    const [summary, progressive] = doc.sheets;
    const stored = await withAdmin(async (c) => (await c.query<{ pit: string; n: string }>(`SELECT COALESCE(sum(l.pit), 0)::text AS pit, count(DISTINCT l.employee_id)::text AS n FROM ludy_hr.payroll_line l JOIN ludy_hr.payroll_run r ON r.org_id = l.org_id AND r.id = l.run_id WHERE l.org_id = $1 AND r.status = 'approved'`, [o.orgId])).rows[0]);
    const value = (item: string) => summary?.rows.find((r) => r.item?.startsWith(item))?.value;
    expect(Number(value('Tổng số thuế'))).toBe(Number(stored?.pit));
    expect(value('Tổng số người lao động')).toBe(stored?.n);
    const binhRow = progressive?.rows.find((r) => r.name === NAMES[1]);
    expect(binhRow).toMatchObject({ months: '2026-07, 2026-08', note: 'Nghỉ việc ngày 2026-08-15', identityNumber: '079 111 222 333' });
    // The tax code is the one on file, or the identity number when none is: the document says so.
    const anRow = progressive?.rows.find((r) => r.name === NAMES[0]);
    expect(anRow).toMatchObject({ identityNumber: DECL_IDENTITY, taxCode: DECL_TAX, birthDate: '1990-05-17' });
    expect(binhRow?.taxCode).toBe('079111222333');
    expect(doc.notes.join(' ')).toContain('chưa có mã số thuế riêng');
  });

  it('(declarations, #2533) reads a quarter that holds a correction made with the split of its insurance across the funds, and says its assessable income is not complete', async () => {
    const { o, an, get } = await declarationOrg();
    setRuleStatus('confirmed');
    // A correction of July carried by an October run that is then approved: the correction keeps the split of its insurance for the posting, but no tax detail, and the declaration reads it as one with none.
    const july = await withAdmin(async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_hr.payroll_run WHERE org_id = $1 AND month = '2026-07'`, [o.orgId])).rows[0]?.id as string);
    const october = await o.open('2026-10');
    await o.exec(o.owner, 'hr.payroll.line.adjust', {
      runId: october.runId, adjustsRunId: july, employeeId: an.employeeId, note: 'Tính thiếu tiền làm thêm giờ', gross: '500000', pit: '25000',
      employeeInsurance: '52500', employerInsurance: '0', funds: [{ fund: 'retirement_death', employee: '40000', employer: '0' }, { fund: 'health', employee: '7500', employer: '0' }, { fund: 'unemployment', employee: '5000', employer: '0' }],
    });
    await o.approve(october.runId, (await o.sheet(october.runId)).fingerprint, { acceptFlags: true });
    setRuleStatus('commentary');
    const doc = await get(o.owner, 'kk', '2026-Q4');
    expect(doc.used.months).toContain('2026-10');
    expect(doc.notes.join(' ')).toMatch(/điều chỉnh|chưa đầy đủ|không đầy đủ/i);
  });

  it('(declarations, #2533) lists the month of the D02-LT, the annual data of an authorizer and the certificates by the rules', async () => {
    const { o, get } = await declarationOrg();
    const d02 = await get(o.owner, 'd02lt', '2026-08');
    expect(d02.sheets[0]?.rows.map((r) => [r.name, r.movement, r.effectiveOn])).toEqual([[NAMES[1], 'Giảm lao động', '2026-08-15']]);
    expect(d02.layout.version).toBe('ludy-hr-d02lt/2');
    const july = await get(o.owner, 'd02lt', '2026-07');
    expect(july.sheets[0]?.rows).toEqual([]);
    const annual = await get(o.owner, 'qtt', '2026');
    // The annual lists name the authorization list used: the year and the two people (Chi and the formula-named one) who authorized.
    expect(annual.used).toEqual({ months: ['2026-07', '2026-08'], authorizedYear: 2026, authorizedPeople: 2 });
    expect(annual.sheets[1]?.rows.map((r) => r.name).sort()).toEqual([NAMES[2], '=HYPERLINK("http://example.test","click")'].sort());
    expect(annual.sheets[2]?.rows.map((r) => r.name).sort()).toEqual([NAMES[0], NAMES[1]].sort());
    expect(annual.notes[0]).toContain('Chưa có bảng lương đã duyệt');
    const certificates = await get(o.owner, 'certificate', '2026');
    // Only An (35M) and Chi (30M) are withheld; Chi authorized the payer to finalize, so An alone gets a certificate and Chi is listed as not given one. Bình (9M) and the 12M person owe no tax.
    expect(certificates.sheets[0]?.rows.map((r) => r.name)).toEqual([NAMES[0]]);
    expect(certificates.sheets[1]?.rows.map((r) => r.name)).toEqual([NAMES[2]]);
  });

  it('(declarations, #2748) sets org address only for default entity, warns on D02-LT/03-TNCN missing months, and validates nationalId fallback against PG17', async () => {
    setRuleStatus('confirmed');
    try {
      const o = await org();
      await o.exec(o.owner, 'kernel.org.set_address', { address: '123 Lê Lợi, Quận 1, TP. Hồ Chí Minh' });
      const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
        name: 'Chi nhánh Miền Bắc',
        kind: 'branch',
        taxCode: '0312345670-001',
        parentId: null,
      });
      await o.hire({ identityNumber: '079 111 222 333' }, '35000000', 'Nguyễn CCCD Canary');
      await o.hire({ identityNumber: 'B1234567' }, '35000000', 'Trần Hộ Chiếu Canary');
      const jul = await o.open('2026-07');
      await o.approve(jul.runId, (await o.sheet(jul.runId)).fingerprint, { acceptFlags: true });
      // Leave August as a draft run so D02-LT 2026-08 and 03/TNCN 2026 both carry missing-month warnings.
      await o.open('2026-08');

      const d02Default = await rt.query<HrDeclarationDocument>('hr.payroll.declaration.get', { kind: 'd02lt', period: '2026-08' }, { actor: asMfa(o.owner), orgId: o.orgId });
      expect(d02Default.header.find((h) => h.label === 'Địa chỉ')?.value).toBe('123 Lê Lợi, Quận 1, TP. Hồ Chí Minh');
      expect(d02Default.notes[0]).toContain('Chưa có bảng lương đã duyệt của tháng 2026-08');

      const d02Branch = await rt.query<HrDeclarationDocument>('hr.payroll.declaration.get', { kind: 'd02lt', period: '2026-08', legalEntityId: branch.id }, { actor: asMfa(o.owner), orgId: o.orgId });
      expect(d02Branch.header.find((h) => h.label === 'Địa chỉ')?.value).toBe('');

      const cert = await rt.query<HrDeclarationDocument>('hr.payroll.declaration.get', { kind: 'certificate', period: '2026' }, { actor: asMfa(o.owner), orgId: o.orgId });
      expect(cert.header.find((h) => h.label === 'Địa chỉ')?.value).toBe('123 Lê Lợi, Quận 1, TP. Hồ Chí Minh');
      expect(cert.notes[0]).toContain('Chưa có bảng lương đã duyệt của tháng');
      const certRows = cert.sheets[0]?.rows ?? [];
      expect(certRows.find((r) => r.name === 'Nguyễn CCCD Canary')?.taxCode).toBe('079111222333');
      expect(certRows.find((r) => r.name === 'Trần Hộ Chiếu Canary')).toMatchObject({ taxCode: '', identityNumber: 'B1234567', note: 'Thiếu mã số thuế' });
      expect(cert.notes.join(' ')).toContain('1 người chưa có mã số thuế riêng');
    } finally {
      setRuleStatus('commentary');
    }
  });

  it('(declarations, #3437) populates D02-LT position, workplace, and effective-dated contractType from PostgreSQL and masks erased staff', async () => {
    setRuleStatus('confirmed');
    try {
      const o = await org();
      const salesDept = (await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', { name: 'Kinh doanh Canary', code: 'KD', payFunction: 'sales' })).departmentId;
      const secretDept = (await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', { name: 'Phòng Bí Mật Erasure', code: 'BM', payFunction: 'admin' })).departmentId;

      // 1) Existing employee starting fixed_term in 2026-01-01, converted to indefinite on 2026-08-01 with raise -> D02-LT 2026-08 adjust uses indefinite.
      const raised = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: 'Nguyễn Điều Chỉnh Canary',
        birthDate: '1991-04-12',
        identityNumber: '000000000211',
        insuranceNumber: '7309111222',
        departmentId: salesDept,
        jobTitle: 'Trưởng nhóm Kinh doanh',
        employment: { effectiveFrom: '2026-01-01', contractType: 'fixed_term', region: 'I', baseWage: '10000000' },
      });
      await o.exec(o.owner, 'hr.payroll.employment.add', {
        employeeId: raised.employeeId,
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '14000000',
      });

      // 2) Employee without department or jobTitle who increases in 2026-08 -> position/workplace are '' cleanly.
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: 'Trần Mới Không Phòng Ban Canary',
        birthDate: '1994-06-20',
        identityNumber: '000000000212',
        insuranceNumber: '7309433444',
        employment: { effectiveFrom: '2026-08-05', contractType: 'fixed_term', region: 'I', baseWage: '12000000' },
      });

      // 3) Employee assigned to secretDept + jobTitle who adjusts in 2026-08, then is ended and erased after retention -> D02-LT must mask position, workplace, and contractType.
      const erasedEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: 'Phạm Bị Xóa D02 Canary',
        birthDate: '1987-01-05',
        identityNumber: '000000000213',
        insuranceNumber: '7308755666',
        departmentId: secretDept,
        jobTitle: 'Chức Danh Bí Mật',
        employment: { effectiveFrom: '2026-01-01', contractType: 'fixed_term', region: 'I', baseWage: '11000000' },
      });

      const julRun = await o.open('2026-07');
      const julSheetBefore = await o.sheet(julRun.runId);
      for (const l of julSheetBefore.lines) {
        await o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: l.id, inputs: { ...l.inputs, contractTermMonths: 12 } });
      }
      await o.approve(julRun.runId, (await o.sheet(julRun.runId)).fingerprint, { acceptFlags: true });

      // Give erasedEmp an August wage raise so they appear as an adjustment in 2026-08 before erasure.
      await o.exec(o.owner, 'hr.payroll.employment.add', {
        employeeId: erasedEmp.employeeId,
        effectiveFrom: '2026-08-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      });

      const augRun = await o.open('2026-08');
      const augSheetBefore = await o.sheet(augRun.runId);
      const bareLine = augSheetBefore.lines.find((l) => l.employeeName === 'Trần Mới Không Phòng Ban Canary')!;
      await o.exec(o.owner, 'hr.payroll.line.inputs.set', { lineId: bareLine.id, inputs: { ...bareLine.inputs, contractTermMonths: 12 } });
      await o.approve(augRun.runId, (await o.sheet(augRun.runId)).fingerprint, { acceptFlags: true });

      // End and erase erasedEmp after backdating retention (> 10 years ago).
      await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: erasedEmp.employeeId, endedOn: '2026-08-20' });
      await withAdmin((c) =>
        c.query(`UPDATE ludy_hr.payroll_employee SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date WHERE id = $1`, [erasedEmp.employeeId]),
      );
      await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: erasedEmp.employeeId }, asMfa(o.owner));

      const d02 = await rt.query<HrDeclarationDocument>('hr.payroll.declaration.get', { kind: 'd02lt', period: '2026-08' }, { actor: asMfa(o.owner), orgId: o.orgId });
      expect(d02.layout.version).toBe('ludy-hr-d02lt/2');
      expect(d02.notes[0]).toBe('Nơi đăng ký khám chữa bệnh ban đầu chưa được lưu trong Ludy: nhập tay khi khai.');
      const colKeys = d02.sheets[0]?.columns.map((c) => c.key) ?? [];
      expect(colKeys.slice(colKeys.indexOf('insuranceNumber') + 1, colKeys.indexOf('effectiveOn'))).toEqual(['position', 'workplace', 'contractType']);

      const rows = d02.sheets[0]?.rows ?? [];
      expect(rows.find((r) => r.name === 'Nguyễn Điều Chỉnh Canary')).toMatchObject({
        movement: 'Điều chỉnh mức đóng',
        position: 'Trưởng nhóm Kinh doanh',
        workplace: 'Kinh doanh Canary',
        contractType: 'Không xác định thời hạn',
        effectiveOn: '2026-08-01',
      });
      expect(rows.find((r) => r.name === 'Trần Mới Không Phòng Ban Canary')).toMatchObject({
        movement: 'Tăng lao động',
        position: '',
        workplace: '',
        contractType: 'Xác định thời hạn',
        effectiveOn: '2026-08-05',
      });
      const erasedRow = rows.find((r) => r.name === 'Đã xóa theo yêu cầu');
      expect(erasedRow).toMatchObject({
        movement: 'Điều chỉnh mức đóng',
        position: '',
        workplace: '',
        contractType: '',
      });
      const body = JSON.stringify(d02);
      expect(body).not.toContain('Phòng Bí Mật Erasure');
      expect(body).not.toContain('Chức Danh Bí Mật');
      expect(body).not.toContain('Phạm Bị Xóa D02 Canary');
    } finally {
      setRuleStatus('commentary');
    }
  });

  it('(declarations, #2533) is a sensitive query owners and admins only: audited before the read, with no identifier in any audit row', async () => {
    const { o, get } = await declarationOrg();
    await get(o.owner, 'kk', '2026-Q3');
    await get(o.admin, 'd02lt', '2026-08');
    // Without a second factor used in the last 5 minutes (aal1, or an aal2 whose factor is old) nothing is read or opened.
    await expect(get(o.owner, 'kk', '2026-Q3', false)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(rt.query('hr.payroll.declaration.get', { kind: 'kk', period: '2026-Q3' }, { actor: { ...asMfa(o.owner), mfaAt: Math.floor(Date.now() / 1000) - 3600 }, orgId: o.orgId })).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    for (const who of [o.member, o.viewer]) await expect(get(who, 'kk', '2026-Q3')).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('hr.payroll.declaration.get', { kind: 'kk', period: '2026-Q3' }, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() } as never, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(get(o.owner, 'kk', '2026-13')).rejects.toBeDefined();
    const rows = await withAdmin(async (c) => (await c.query<{ detail: string; row: string }>(`SELECT detail::text AS detail, audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.declaration.get' ORDER BY id`, [o.orgId])).rows);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(rows[0]?.detail ?? '{}')).toMatchObject({ read: 'sensitive', stage: 'before_read', kind: 'kk' });
    expect(JSON.parse(rows[1]?.detail ?? '{}')).toMatchObject({ kind: 'd02lt' });
    for (const r of rows) for (const needle of [DECL_IDENTITY_DIGITS, DECL_TAX, DECL_INSURANCE, '079111222333', NAMES[0]]) expect(r.row, needle).not.toContain(needle);
    // Erased people read as none: shredding the key leaves the document with the placeholder and no identifier.
  });

  it('(declarations, #2533) serves the xlsx on an authenticated, audited, uncached route for owners and admins only', async () => {
    const { o } = await declarationOrg();
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>([o.owner, o.admin, o.member, o.viewer].map((id) => [id, { userId: id, email: '', name: null, aal: 'aal2', sessionId: randomUUID(), mfaAt: nowS }]));
    // The owner again, signed in without a second factor used lately; and the owner of another org.
    users.set('stale-owner', { userId: o.owner, email: '', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null });
    const elsewhere = await declarationOrg();
    users.set('other-owner', { userId: elsewhere.o.owner, email: '', name: null, aal: 'aal2', sessionId: randomUUID(), mfaAt: nowS });
    const exports = new ConcurrencyLimiter({ total: 1, perKey: 1 });
    const app = createHttpApp({
      exports,
      config: loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: 'test-only-jwt-secret-for-export-0123456789', AUTH_ISSUER: 'test-auth', WEB_DIST: '/nonexistent', EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64') }),
      runtime: rt,
      store: new MemoryStore(),
      authenticate: async (header) => {
        const user = users.get(String(header).replace('Bearer ', ''));
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'no');
        return user;
      },
      pool,
      aiEnabled: false,
    });
    const get = (file: string, query: string, userId: string) => app.request(`/api/payroll-export/${file}?${query}`, { headers: { authorization: `Bearer ${userId}`, 'x-ludy-org': o.slug } });
    expect((await app.request('/api/payroll-export/kk.xlsx?period=2026-Q3')).status).toBe(401);
    for (const who of [o.member, o.viewer]) expect((await get('kk.xlsx', 'period=2026-Q3', who)).status).toBe(403);
    expect((await get('nothing.xlsx', 'period=2026-Q3', o.owner)).status).toBe(404);
    expect((await get('kk.csv', 'period=2026-Q3', o.owner)).status).toBe(404);
    expect((await get('kk.xlsx', 'period=2026-13', o.owner)).status).toBe(422);
    for (const [file, period] of [['d02lt.xlsx', '2026-08'], ['kk.xlsx', '2026-Q3'], ['qtt.xlsx', '2026'], ['certificate.xlsx', '2026']] as const) {
      for (const who of [o.owner, o.admin]) {
        const res = await get(file, `period=${period}`, who);
        expect(res.status, `${file} ${who}`).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(res.headers.get('content-disposition')).toContain('attachment');
        const bytes = new Uint8Array(await res.arrayBuffer());
        expect(String.fromCharCode(bytes[0] as number, bytes[1] as number)).toBe('PK');
      }
    }
    // A download leaves an audit row with counts only.
    const exported = await withAdmin(async (c) => (await c.query<{ detail: string; row: string }>(`SELECT detail::text AS detail, audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.declaration.export' ORDER BY id`, [o.orgId])).rows);
    expect(exported.length).toBe(8);
    const details = exported.map((r) => JSON.parse(r.detail) as { kind: string; period: string; months: string[]; authorizedYear?: number; authorizedPeople?: number });
    expect(details.find((d) => d.kind === 'kk')).toMatchObject({ period: '2026-Q3', months: ['2026-07', '2026-08'] });
    expect(details.find((d) => d.kind === 'qtt')).toMatchObject({ period: '2026', months: ['2026-07', '2026-08'], authorizedYear: 2026, authorizedPeople: 2 });
    expect(details.find((d) => d.kind === 'd02lt')).not.toHaveProperty('authorizedYear');
    for (const r of exported) for (const needle of [DECL_IDENTITY_DIGITS, DECL_TAX, NAMES[0], NAMES[1]]) expect(r.row, needle).not.toContain(needle);
    // Every download took and gave back the one slot: held until the bytes were taken, never left behind.
    expect(exports.inUse).toBe(0);
    // A read that fails after the slot was taken gives it back.
    expect((await get('kk.xlsx', 'period=2026-13', o.owner)).status).toBe(422);
    expect(exports.inUse).toBe(0);
    // No second factor used lately: refused before a slot, a row or a read. The owner of another org, and an entity of another org, read nothing.
    const stale = await get('kk.xlsx', 'period=2026-Q3', 'stale-owner');
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await get('kk.xlsx', 'period=2026-Q3', 'other-owner')).status).toBe(403);
    const foreignEntity = await withAdmin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [elsewhere.o.orgId])).rows[0]?.id as string);
    expect((await get('kk.xlsx', `period=2026-Q3&legalEntityId=${foreignEntity}`, o.owner)).status).toBe(422);
    expect(exports.inUse).toBe(0);
    // HEAD is refused before any read, so it leaves no row for a download that never happened.
    expect((await app.request('/api/payroll-export/kk.xlsx?period=2026-Q3', { method: 'HEAD', headers: { authorization: `Bearer ${o.owner}`, 'x-ludy-org': o.slug } })).status).toBe(405);
    expect(exports.inUse).toBe(0);
    // The screen's view and print come from the same audited read, recorded by the same row.
    const view = await get('kk.json', 'period=2026-Q3', o.owner);
    expect(view.status).toBe(200);
    expect(view.headers.get('cache-control')).toBe('private, no-store');
    expect(((await view.json()) as HrDeclarationDocument).layout.version).toBe('ludy-hr-05kk/1');
    const after = await withAdmin(async (c) => (await c.query<{ detail: string }>(`SELECT detail::text AS detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.declaration.export' ORDER BY id`, [o.orgId])).rows);
    expect(after.map((r) => (JSON.parse(r.detail) as { via: string }).via).slice(-2)).toEqual(['xlsx', 'view']);
    expect(after.length, 'only successful reads leave a download row').toBe(9);
    // A name that starts with "=" is a string cell in the file, never a formula.
    const annual = new Uint8Array(await (await get('qtt.xlsx', 'period=2026', o.owner)).arrayBuffer());
    const sheets = [1, 2, 3].map((i) => zipEntry(annual, `xl/worksheets/sheet${i}.xml`)).filter((x): x is string => x !== null);
    expect(sheets.length).toBeGreaterThan(0);
    for (const xml of sheets) expect(xml).not.toContain('<f>');
    const strings = `${zipEntry(annual, 'xl/sharedStrings.xml') ?? ''}${sheets.join('')}`;
    expect(strings).toContain('=HYPERLINK(');
  });

  it('(declarations, #2533) opens only what each form prints: a D02-LT the identity and insurance numbers of the people it lists, the tax forms the identity number and tax code', async () => {
    const { o } = await declarationOrg();
    // Every sealed value opened goes through the vault: what a read opens is counted by place.
    const opened: string[] = [];
    const real = subjectVault.open.bind(subjectVault);
    const spy = vi.spyOn(subjectVault, 'open').mockImplementation((dataKey, orgId, subjectId, place, packed) => {
      opened.push(place);
      return real(dataKey, orgId, subjectId, place, packed);
    });
    const IDENTITY = 'crove_hr.payroll_employee.national_id_sealed';
    const TAX = 'crove_hr.payroll_employee.tax_code_sealed';
    try {
      const read = (kind: string, period: string) => rt.query('hr.payroll.declaration.get', { kind, period }, { actor: asMfa(o.owner), orgId: o.orgId });
      // August: only Bình has a change (leaves on the 15th) and has an identity number but no insurance number, so exactly one value is opened: no one else's, and never a tax code.
      await read('d02lt', '2026-08');
      expect(opened).toEqual([IDENTITY]);
      // July: nobody is listed (there is no month before the first), so nothing is opened.
      opened.length = 0;
      await read('d02lt', '2026-07');
      expect(opened).toEqual([]);
      // The tax forms: identity numbers and tax codes of the people in it, no insurance number.
      // 05/QTT prints only the authorizers who qualify (Chi, who has a tax code and no identity number, and a person with neither): so exactly one value, Chi's tax code.
      opened.length = 0;
      await read('qtt', '2026');
      expect(opened).toEqual([TAX]);
      // 05/KK prints the people on its schedules (An, Bình and Chi; the 12M person is in the headcount only): the tax codes of An and Chi (Bình has none, so is printed under the identity number) and
      // the identity numbers of An and Bình (Chi has none). 03/TNCN certifies An alone and lists Chi, who authorized the payer, by name and tax code: An's two numbers and Chi's tax code.
      for (const [kind, period, expected] of [
        ['kk', '2026-Q3', [IDENTITY, IDENTITY, TAX, TAX]],
        ['certificate', '2026', [IDENTITY, TAX, TAX]],
      ] as const) {
        opened.length = 0;
        await read(kind, period);
        expect([...opened].sort(), kind).toEqual([...expected].sort());
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('(declarations, #2533) refuses a list of more than 5,000 people with a message, before anything is opened', async () => {
    const { o, get } = await declarationOrg();
    await withAdmin(async (c) => {
      // The freeze trigger of the lines is off for these inserts only (a disposable database): the rows are copies of the first person and of their July line, 5,000 times over.
      await c.query('ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row');
      try {
        await c.query('CREATE TEMP TABLE copies AS SELECT gen_random_uuid() AS new_id FROM generate_series(1, 5000)');
        await c.query(
          `INSERT INTO ludy_hr.payroll_employee SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_employee, to_jsonb(e) || jsonb_build_object('id', m.new_id))).* FROM (SELECT * FROM ludy_hr.payroll_employee WHERE org_id = $1 LIMIT 1) e, copies m`,
          [o.orgId],
        );
        await c.query(
          `INSERT INTO ludy_hr.payroll_line SELECT (jsonb_populate_record(NULL::ludy_hr.payroll_line, to_jsonb(l) || jsonb_build_object('id', gen_random_uuid(), 'employee_id', m.new_id, 'employment_id', NULL))).* FROM (SELECT l.* FROM ludy_hr.payroll_line l JOIN ludy_hr.payroll_run r ON r.org_id = l.org_id AND r.id = l.run_id WHERE l.org_id = $1 AND r.month = '2026-07' LIMIT 1) l, copies m`,
          [o.orgId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_hr.payroll_line ENABLE TRIGGER frozen_row');
      }
    });
    await expect(get(o.owner, 'kk', '2026-Q3')).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE', status: 422 });
  });

  it('(org export, #2676) streams the payroll tables to the owner with no plain number and no sealed text, and audits each read before it', async () => {
    const o = await exportOrg(true);
    expect(OWNER_RUN_EXPORT_TABLE_NAMES).toEqual(['hr.department', 'hr.approval_delegation', 'hr.payroll_employee', 'hr.payroll_employment', 'hr.payroll_dependent', 'hr.dependent_request', 'hr.payroll_run', 'hr.payroll_line', 'hr.payroll_bank_template', 'hr.payroll_leave_entry', 'hr.leave_carryover_entry', 'hr.leave_request', 'hr.attendance_log', 'hr.attendance_import_batch', 'hr.bhxh_c12_reconcile', 'hr.attendance_correction_request', 'hr.comp_off_entry', 'hr.onboarding_submission', 'hr.overtime_request', 'hr.probation_review', 'hr.salary_advance_installment', 'hr.salary_advance_request', 'hr.payroll_adjustment_item', 'hr.business_trip_request', 'hr.business_trip_expense', 'hr.staff_expense_policy', 'hr.staff_expense_claim', 'hr.commission_plan', 'hr.commission_statement_line', 'hr.payroll_budget_plan', 'hr.headcount_budget_line', 'hr.global_deduction_rule', 'hr.contract_addendum', 'hr.employee_asset_handover', 'hr.employee_certificate', 'hr.employee_document', 'hr.employee_lifecycle_change', 'hr.employee_profile_change_request', 'hr.employee_recognition_discipline', 'hr.employment_letter_request', 'hr.okr_objective', 'hr.okr_key_result', 'hr.shift_template', 'hr.shift_assignment', 'hr.shift_open_slot', 'hr.shift_open_claim', 'hr.shift_staffing_target', 'hr.shift_swap_request', 'hr.timesheet_period', 'hr.timesheet_confirmation', 'hr.payslip_email_delivery', 'hr.payslip_receipt', 'hr.pit_finalization_item', 'hr.policy_acknowledgement', 'hr.work_location', 'hr.kiosk_device', 'hr.kiosk_offline_punch', 'hr.workplace_geofence', 'hr.org_holiday_override', 'hr.recurring_allowance', 'hr.attendance_bonus_policy', 'hr.payroll_branch_allocation', 'hr.kpi_commission_entry', 'hr.offboarding_task', 'hr.employee_journey_item', 'hr.one_on_one_note', 'hr.pulse_survey', 'hr.review_cycle', 'hr.review_participant', 'hr.job_opening', 'hr.candidate', 'hr.candidate_email_delivery', 'hr.candidate_stage_transition', 'hr.interview_scorecard', 'hr.job_offer', 'hr.record_minutes', 'hr.chat_channel', 'hr.chat_delivery', 'hr.contractor', 'hr.contractor_commitment', 'hr.contractor_payout', 'meetings.glossary_term', 'email.campaign_approval']);
    // No department, bank template, leave request, dependent request, record minutes, Stage 5B/5C/6B/6C/6D/8A/8B/8C/8D data, or recruiting data was saved in this org: those tables are served, and empty.
    const departments = await read(rt, 'hr.department', asUser(o.owner), o.orgId);
    const approvalDelegations = await read(rt, 'hr.approval_delegation', asUser(o.owner), o.orgId);
    const employees = await read(rt, 'hr.payroll_employee', asUser(o.owner), o.orgId);
    const employments = await read(rt, 'hr.payroll_employment', asUser(o.owner), o.orgId);
    const dependents = await read(rt, 'hr.payroll_dependent', asUser(o.owner), o.orgId);
    const dependentRequests = await read(rt, 'hr.dependent_request', asUser(o.owner), o.orgId);
    const runs = await read(rt, 'hr.payroll_run', asUser(o.owner), o.orgId);
    const lines = await read(rt, 'hr.payroll_line', asUser(o.owner), o.orgId);
    const templates = await read(rt, 'hr.payroll_bank_template', asUser(o.owner), o.orgId);
    const leaveEntries = await read(rt, 'hr.payroll_leave_entry', asUser(o.owner), o.orgId);
    const leaveCarryovers = await read(rt, 'hr.leave_carryover_entry', asUser(o.owner), o.orgId);
    const leaveRequests = await read(rt, 'hr.leave_request', asUser(o.owner), o.orgId);
    const attendanceLogs = await read(rt, 'hr.attendance_log', asUser(o.owner), o.orgId);
    const attendanceImportBatches = await read(rt, 'hr.attendance_import_batch', asUser(o.owner), o.orgId);
    const bhxhC12Reconciles = await read(rt, 'hr.bhxh_c12_reconcile', asUser(o.owner), o.orgId);
    const attendanceCorrectionRequests = await read(rt, 'hr.attendance_correction_request', asUser(o.owner), o.orgId);
    const compOffEntries = await read(rt, 'hr.comp_off_entry', asUser(o.owner), o.orgId);
    const onboardingSubmissions = await read(rt, 'hr.onboarding_submission', asUser(o.owner), o.orgId);
    const overtimeRequests = await read(rt, 'hr.overtime_request', asUser(o.owner), o.orgId);
    const probationReviews = await read(rt, 'hr.probation_review', asUser(o.owner), o.orgId);
    const salaryAdvanceInstallments = await read(rt, 'hr.salary_advance_installment', asUser(o.owner), o.orgId);
    const salaryAdvanceRequests = await read(rt, 'hr.salary_advance_request', asUser(o.owner), o.orgId);
    const payrollAdjustmentItems = await read(rt, 'hr.payroll_adjustment_item', asUser(o.owner), o.orgId);
    const businessTripRequests = await read(rt, 'hr.business_trip_request', asUser(o.owner), o.orgId);
    const businessTripExpenses = await read(rt, 'hr.business_trip_expense', asUser(o.owner), o.orgId);
    const staffExpensePolicies = await read(rt, 'hr.staff_expense_policy', asUser(o.owner), o.orgId);
    const staffExpenseClaims = await read(rt, 'hr.staff_expense_claim', asUser(o.owner), o.orgId);
    const commissionPlans = await read(rt, 'hr.commission_plan', asUser(o.owner), o.orgId);
    const commissionStatementLines = await read(rt, 'hr.commission_statement_line', asUser(o.owner), o.orgId);
    const payrollBudgetPlans = await read(rt, 'hr.payroll_budget_plan', asUser(o.owner), o.orgId);
    const headcountBudgetLines = await read(rt, 'hr.headcount_budget_line', asUser(o.owner), o.orgId);
    const globalDeductionRules = await read(rt, 'hr.global_deduction_rule', asUser(o.owner), o.orgId);
    const contractAddendums = await read(rt, 'hr.contract_addendum', asUser(o.owner), o.orgId);
    const assetHandovers = await read(rt, 'hr.employee_asset_handover', asUser(o.owner), o.orgId);
    const employeeCertificates = await read(rt, 'hr.employee_certificate', asUser(o.owner), o.orgId);
    const employeeDocuments = await read(rt, 'hr.employee_document', asUser(o.owner), o.orgId);
    const employeeLifecycleChanges = await read(rt, 'hr.employee_lifecycle_change', asUser(o.owner), o.orgId);
    const employeeProfileChangeRequests = await read(rt, 'hr.employee_profile_change_request', asUser(o.owner), o.orgId);
    const employeeRecognitionDisciplines = await read(rt, 'hr.employee_recognition_discipline', asUser(o.owner), o.orgId);
    const employmentLetterRequests = await read(rt, 'hr.employment_letter_request', asUser(o.owner), o.orgId);
    const okrObjectives = await read(rt, 'hr.okr_objective', asUser(o.owner), o.orgId);
    const okrKeyResults = await read(rt, 'hr.okr_key_result', asUser(o.owner), o.orgId);
    const shiftTemplates = await read(rt, 'hr.shift_template', asUser(o.owner), o.orgId);
    const shiftAssignments = await read(rt, 'hr.shift_assignment', asUser(o.owner), o.orgId);
    const shiftOpenSlots = await read(rt, 'hr.shift_open_slot', asUser(o.owner), o.orgId);
    const shiftOpenClaims = await read(rt, 'hr.shift_open_claim', asUser(o.owner), o.orgId);
    const shiftStaffingTargets = await read(rt, 'hr.shift_staffing_target', asUser(o.owner), o.orgId);
    const shiftSwapRequests = await read(rt, 'hr.shift_swap_request', asUser(o.owner), o.orgId);
    const timesheetPeriods = await read(rt, 'hr.timesheet_period', asUser(o.owner), o.orgId);
    const timesheetConfirmations = await read(rt, 'hr.timesheet_confirmation', asUser(o.owner), o.orgId);
    const payslipEmailDeliveries = await read(rt, 'hr.payslip_email_delivery', asUser(o.owner), o.orgId);
    const payslipReceipts = await read(rt, 'hr.payslip_receipt', asUser(o.owner), o.orgId);
    const pitFinalizationItems = await read(rt, 'hr.pit_finalization_item', asUser(o.owner), o.orgId);
    const policyAcknowledgements = await read(rt, 'hr.policy_acknowledgement', asUser(o.owner), o.orgId);
    const workLocations = await read(rt, 'hr.work_location', asUser(o.owner), o.orgId);
    const kioskDevices = await read(rt, 'hr.kiosk_device', asUser(o.owner), o.orgId);
    const kioskOfflinePunches = await read(rt, 'hr.kiosk_offline_punch', asUser(o.owner), o.orgId);
    const workplaceGeofences = await read(rt, 'hr.workplace_geofence', asUser(o.owner), o.orgId);
    const orgHolidayOverrides = await read(rt, 'hr.org_holiday_override', asUser(o.owner), o.orgId);
    const recurringAllowances = await read(rt, 'hr.recurring_allowance', asUser(o.owner), o.orgId);
    const attendanceBonusPolicies = await read(rt, 'hr.attendance_bonus_policy', asUser(o.owner), o.orgId);
    const payrollBranchAllocations = await read(rt, 'hr.payroll_branch_allocation', asUser(o.owner), o.orgId);
    const kpiCommissionEntries = await read(rt, 'hr.kpi_commission_entry', asUser(o.owner), o.orgId);
    const offboardingTasks = await read(rt, 'hr.offboarding_task', asUser(o.owner), o.orgId);
    const employeeJourneyItems = await read(rt, 'hr.employee_journey_item', asUser(o.owner), o.orgId);
    const oneOnOneNotes = await read(rt, 'hr.one_on_one_note', asUser(o.owner), o.orgId);
    const pulseSurveys = await read(rt, 'hr.pulse_survey', asUser(o.owner), o.orgId);
    const reviewCycles = await read(rt, 'hr.review_cycle', asUser(o.owner), o.orgId);
    const reviewParticipants = await read(rt, 'hr.review_participant', asUser(o.owner), o.orgId);
    const openings = await read(rt, 'hr.job_opening', asUser(o.owner), o.orgId);
    const candidates = await read(rt, 'hr.candidate', asUser(o.owner), o.orgId);
    const candidateEmailDeliveries = await read(rt, 'hr.candidate_email_delivery', asUser(o.owner), o.orgId);
    const candidateTransitions = await read(rt, 'hr.candidate_stage_transition', asUser(o.owner), o.orgId);
    const scorecards = await read(rt, 'hr.interview_scorecard', asUser(o.owner), o.orgId);
    const jobOffers = await read(rt, 'hr.job_offer', asUser(o.owner), o.orgId);
    const recordMinutes = await read(rt, 'hr.record_minutes', asUser(o.owner), o.orgId);
    const chatChannels = await read(rt, 'hr.chat_channel', asUser(o.owner), o.orgId);
    const chatDeliveries = await read(rt, 'hr.chat_delivery', asUser(o.owner), o.orgId);
    const contractors = await read(rt, 'hr.contractor', asUser(o.owner), o.orgId);
    const contractorCommitments = await read(rt, 'hr.contractor_commitment', asUser(o.owner), o.orgId);
    const contractorPayouts = await read(rt, 'hr.contractor_payout', asUser(o.owner), o.orgId);
    const glossary = await read(rt, 'meetings.glossary_term', asUser(o.owner), o.orgId);
    const campaignApprovals = await read(rt, 'email.campaign_approval', asUser(o.owner), o.orgId);
    expect([departments.length, approvalDelegations.length, employees.length, employments.length, dependents.length, dependentRequests.length, runs.length, lines.length, templates.length, leaveEntries.length, leaveCarryovers.length, leaveRequests.length, attendanceLogs.length, attendanceImportBatches.length, bhxhC12Reconciles.length, attendanceCorrectionRequests.length, compOffEntries.length, onboardingSubmissions.length, overtimeRequests.length, probationReviews.length, salaryAdvanceInstallments.length, salaryAdvanceRequests.length, payrollAdjustmentItems.length, businessTripRequests.length, businessTripExpenses.length, staffExpensePolicies.length, staffExpenseClaims.length, commissionPlans.length, commissionStatementLines.length, payrollBudgetPlans.length, headcountBudgetLines.length, globalDeductionRules.length, contractAddendums.length, assetHandovers.length, employeeCertificates.length, employeeDocuments.length, employeeLifecycleChanges.length, employeeProfileChangeRequests.length, employeeRecognitionDisciplines.length, employmentLetterRequests.length, okrObjectives.length, okrKeyResults.length, shiftTemplates.length, shiftAssignments.length, shiftOpenSlots.length, shiftOpenClaims.length, shiftStaffingTargets.length, shiftSwapRequests.length, timesheetPeriods.length, timesheetConfirmations.length, payslipEmailDeliveries.length, payslipReceipts.length, pitFinalizationItems.length, policyAcknowledgements.length, workLocations.length, kioskDevices.length, kioskOfflinePunches.length, workplaceGeofences.length, orgHolidayOverrides.length, recurringAllowances.length, attendanceBonusPolicies.length, payrollBranchAllocations.length, kpiCommissionEntries.length, offboardingTasks.length, employeeJourneyItems.length, oneOnOneNotes.length, pulseSurveys.length, reviewCycles.length, reviewParticipants.length, openings.length, candidates.length, candidateEmailDeliveries.length, candidateTransitions.length, scorecards.length, jobOffers.length, recordMinutes.length, chatChannels.length, chatDeliveries.length, contractors.length, contractorCommitments.length, contractorPayouts.length, glossary.length, campaignApprovals.length]).toEqual([0, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(runs[0]).toMatchObject({ month: '2026-06', status: 'draft' });
    expect(lines[0]).toMatchObject({ kind: 'pay', employee_id: employees[0]?.id });
    expect(employees[0]).toMatchObject({ display_name: EXPORT_NAME });
    expect(employees[0]).not.toHaveProperty('national_id_sealed');
    expect(employees[0]).not.toHaveProperty('bank_account_sealed');
    expect(employees[0]).not.toHaveProperty('tax_code_sealed');
    expect(employees[0]).not.toHaveProperty('insurance_number_sealed');
    expect(employments[0]).toMatchObject({ contract_type: 'indefinite' });
    expect(dependents[0]).toMatchObject({ display_name: EXPORT_DEPENDENT });
    expect(leaveEntries[0]).toMatchObject({ employee_id: employees[0]?.id, month: '2026-06', kind: 'annual_leave' });
    const text = JSON.stringify([employees, employments, dependents, runs, lines, leaveEntries]);
    for (const needle of [EXPORT_IDENTITY, EXPORT_IDENTITY_DIGITS, EXPORT_ACCOUNT, EXPORT_ACCOUNT_DIGITS, EXPORT_TAX, EXPORT_INSURANCE, 'ludy:s1:', 'crove:s1:']) expect(text, needle).not.toContain(needle);
    const audits = await withAdmin(
      async (c) => (await c.query<{ outcome: string; detail: string; row: string }>(`SELECT outcome, detail::text AS detail, audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.org.export.people' ORDER BY id`, [o.orgId])).rows,
    );
    expect(audits.map((a) => a.outcome)).toEqual(OWNER_RUN_EXPORT_TABLE_NAMES.map(() => 'ok'));
    // Each row names the table read (not personal data) and says the read was started.
    expect(audits.map((a) => (JSON.parse(a.detail) as { table: string }).table)).toEqual([...OWNER_RUN_EXPORT_TABLE_NAMES]);
    expect(JSON.parse(audits[0]?.detail ?? '{}')).toMatchObject({ read: 'sensitive', stage: 'before_read' });
    for (const a of audits) for (const needle of [EXPORT_IDENTITY_DIGITS, EXPORT_ACCOUNT_DIGITS, EXPORT_TAX, EXPORT_INSURANCE, EXPORT_NAME, EXPORT_DEPENDENT]) expect(a.row, needle).not.toContain(needle);
  });

  it('(org export, #2676) refuses a member, an admin, an admin of another org, the system and the worker; the snapshot cannot be asked for the tables', async () => {
    const o = await exportOrg();
    const other = await exportOrg();
    for (const who of [o.member, o.admin, other.owner]) {
      for (const table of OWNER_RUN_EXPORT_TABLE_NAMES) await expect(read(rt, table, asUser(who), o.orgId), `${who} ${table}`).rejects.toMatchObject({ status: 403 });
    }
    for (const table of OWNER_RUN_EXPORT_TABLE_NAMES) {
      await expect(read(rt, table, system, o.orgId), 'system (app)').rejects.toMatchObject({ status: 403 });
      await expect(read(workerRt, table, system, o.orgId), 'system (worker)').rejects.toMatchObject({ status: 403 });
      await expect(workerRt.stream('kernel.org.export.snapshot', { table }, { actor: system, orgId: o.orgId }, async () => {}), 'snapshot').rejects.toMatchObject({ code: 'VALIDATION' });
    }
    // An agent is refused too, and the owner of an org that is not closing reads nothing: the download is part of closing the org.
    await expect(read(rt, 'hr.payroll_line', { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, o.orgId), 'agent').rejects.toMatchObject({ status: 403 });
    await expect(read(rt, 'hr.payroll_line', asUser(o.owner), o.orgId), 'active org').rejects.toMatchObject({ code: 'ORG_NOT_OFFBOARDING' });
    // The export job's snapshot reads no payroll row: no hr table is among the tables it streams.
    const tables = new Set<string>();
    await workerRt.stream('kernel.org.export.snapshot', {}, { actor: system, orgId: o.orgId }, async (raw) => {
      tables.add((raw as { table: string }).table);
    });
    expect([...tables].filter((t) => t.startsWith('hr.'))).toEqual([]);
    // Refused reads leave no audit row of a read: only the owner's attempt on the active org, which passed access and was refused after its row, has one.
    const rows = await withAdmin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.org.export.people'`, [o.orgId])).rowCount);
    expect(rows).toBe(1);
  });

  it('(org export, #2676) serves the tables on the owner download route and nobody else', async () => {
    const o = await exportOrg();
    const closing = await exportOrg(true);
    const other = await exportOrg(true);
    const users = new Map<string, AuthUser>(
      [o.owner, o.admin, o.member, other.owner, closing.owner].map((id) => [id, { userId: id, email: '', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null }]),
    );
    const app = createHttpApp({
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-export-0123456789',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store: new MemoryStore(),
      authenticate: async (header) => users.get(String(header).replace('Bearer ', ''))!,
      pool,
      aiEnabled: false,
    });
    const get = (table: string, userId: string, slug: string) => app.request(`/api/org-export/${table}`, { headers: { authorization: `Bearer ${userId}`, 'x-ludy-org': slug } });
    // The org is not closing: the owner is refused with a clear code, a member and an admin and another org's owner are refused too.
    const active = await get('hr.payroll_employee', o.owner, o.slug);
    expect(active.status).toBe(409);
    expect(await active.json()).toMatchObject({ code: 'ORG_NOT_OFFBOARDING' });
    for (const who of [o.admin, o.member]) expect((await get('hr.payroll_employee', who, o.slug)).status).toBe(403);
    expect((await get('hr.payroll_employee', other.owner, o.slug)).status).toBe(403);
    // The org is closing: works with no finished export (the people are read live), as streamed NDJSON with the download headers.
    for (const table of OWNER_RUN_EXPORT_TABLE_NAMES) {
      const ok = await get(table, closing.owner, closing.slug);
      expect(ok.status, table).toBe(200);
      expect(ok.headers.get('content-type')).toContain('application/x-ndjson');
      expect(ok.headers.get('cache-control')).toBe('private, no-store');
      expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
      expect(ok.headers.get('content-disposition')).toContain('attachment');
      const text = await ok.text();
      const all = text.trim().split('\n').map((l) => JSON.parse(l) as { org_id: string; _end?: boolean; rows?: number });
      // The last line says how many rows came before it, so a cut download cannot look whole.
      const expected = table === 'hr.payroll_bank_template' || table === 'hr.department' || table === 'hr.approval_delegation' || table === 'hr.dependent_request' || table === 'hr.job_opening' || table === 'hr.candidate' || table === 'hr.candidate_email_delivery' || table === 'hr.candidate_stage_transition' || table === 'hr.interview_scorecard' || table === 'hr.job_offer' || table === 'hr.record_minutes' || table === 'hr.chat_channel' || table === 'hr.chat_delivery' || table === 'hr.contractor' || table === 'hr.contractor_commitment' || table === 'hr.contractor_payout' || table === 'hr.leave_carryover_entry' || table === 'hr.leave_request' || table === 'hr.attendance_log' || table === 'hr.attendance_import_batch' || table === 'hr.bhxh_c12_reconcile' || table === 'hr.attendance_correction_request' || table === 'hr.comp_off_entry' || table === 'hr.onboarding_submission' || table === 'hr.overtime_request' || table === 'hr.probation_review' || table === 'hr.salary_advance_installment' || table === 'hr.salary_advance_request' || table === 'hr.payroll_adjustment_item' || table === 'hr.business_trip_request' || table === 'hr.business_trip_expense' || table === 'hr.contract_addendum' || table === 'hr.employee_asset_handover' || table === 'hr.employee_certificate' || table === 'hr.employee_document' || table === 'hr.employee_lifecycle_change' || table === 'hr.employee_profile_change_request' || table === 'hr.employee_recognition_discipline' || table === 'hr.employment_letter_request' || table === 'hr.okr_objective' || table === 'hr.okr_key_result' || table === 'hr.shift_template' || table === 'hr.shift_assignment' || table === 'hr.shift_open_slot' || table === 'hr.shift_open_claim' || table === 'hr.shift_staffing_target' || table === 'hr.shift_swap_request' || table === 'hr.timesheet_period' || table === 'hr.timesheet_confirmation' || table === 'hr.payslip_email_delivery' || table === 'hr.payslip_receipt' || table === 'hr.pit_finalization_item' || table === 'hr.policy_acknowledgement' || table === 'hr.work_location' || table === 'hr.kiosk_device' || table === 'hr.kiosk_offline_punch' || table === 'hr.workplace_geofence' || table === 'hr.org_holiday_override' || table === 'hr.recurring_allowance' || table === 'hr.attendance_bonus_policy' || table === 'hr.payroll_branch_allocation' || table === 'hr.staff_expense_policy' || table === 'hr.staff_expense_claim' || table === 'hr.commission_plan' || table === 'hr.commission_statement_line' || table === 'hr.payroll_budget_plan' || table === 'hr.headcount_budget_line' || table === 'hr.global_deduction_rule' || table === 'hr.kpi_commission_entry' || table === 'hr.offboarding_task' || table === 'hr.employee_journey_item' || table === 'hr.one_on_one_note' || table === 'hr.pulse_survey' || table === 'hr.review_cycle' || table === 'hr.review_participant' || table === 'meetings.glossary_term' || table === 'email.campaign_approval' ? 0 : 1;
      expect(all.at(-1), table).toEqual({ _end: true, rows: expected });
      const rows = all.slice(0, -1);
      expect(rows.length, table).toBe(expected);
      if (expected > 0) expect(rows[0]?.org_id).toBe(closing.orgId);
      for (const needle of [EXPORT_IDENTITY_DIGITS, EXPORT_ACCOUNT_DIGITS, 'ludy:s1:', 'crove:s1:']) expect(text).not.toContain(needle);
    }
    // Another org's owner reads their own people, never this org's.
    const own = JSON.parse((await (await get('hr.payroll_dependent', other.owner, other.slug)).text()).trim().split('\n')[0] as string) as { org_id: string };
    expect(own.org_id).toBe(other.orgId);
    expect((await get('hr.payroll_employee', other.owner, closing.slug)).status).toBe(403);
    // A key of Object.prototype is not an owner-run table: it takes the stored-export path and finds no export.
    expect((await get('constructor', closing.owner, closing.slug)).status).toBe(404);
  });

  async function waitForLockWait(pid: number, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const waiting = await withAdmin(
        async (c) => (await c.query<{ wait_event_type: string | null }>('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0]?.wait_event_type,
      );
      if (waiting === 'Lock') return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`backend pid ${pid} did not enter Lock wait within ${timeoutMs}ms`);
  }

  it('(#2720 H4) blocks a concurrent raw line INSERT, UPDATE or DELETE on FOR SHARE behind an approval and refuses it once the approval commits', async () => {
    setRuleStatus('commentary');
    const o = await org();
    await o.team();
    const extraEmp = (await o.hire({ displayName: 'Lê Thêm Canary', employment: { effectiveFrom: '2026-12-01', contractType: 'indefinite', region: 'I', baseWage: '10000000' } })).employeeId as string;
    const extraEmployment = await withAdmin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2', [o.orgId, extraEmp])).rows[0]?.id as string,
    );

    const runCases: ReadonlyArray<{
      month: string;
      attempt: (writer: pg.Client, runId: string, lineId: string) => Promise<unknown>;
    }> = [
      {
        month: '2026-01',
        attempt: (writer, _runId, lineId) =>
          writer.query('UPDATE ludy_hr.payroll_line SET updated_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, lineId]),
      },
      {
        month: '2026-02',
        attempt: (writer, runId) =>
          writer.query(
            `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
             VALUES ($1, $2, $3, $4, 'pay', 'calculated', 10000000, 1050000, 2150000, 200000, 10000000, 0, 8950000, 12350000)`,
            [o.orgId, runId, extraEmp, extraEmployment],
          ),
      },
      {
        month: '2026-03',
        attempt: (writer, _runId, lineId) =>
          writer.query('DELETE FROM ludy_hr.payroll_line WHERE org_id = $1 AND id = $2', [o.orgId, lineId]),
      },
    ];

    const approver = new pg.Client({ connectionString: appUrl });
    const writer = new pg.Client({ connectionString: appUrl });
    await Promise.all([approver.connect(), writer.connect()]);
    try {
      const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid as number;
      for (const { month, attempt } of runCases) {
        const opened = await o.open(month);
        const s = await o.sheet(opened.runId);
        const lineId = (s.lines[0] as HrRunSheet['lines'][number]).id;

        await approver.query('BEGIN');
        await approver.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
        await approver.query(
          `UPDATE ludy_hr.payroll_run
              SET status = 'approved', approved_by = $2, approved_at = now(), approval = '{}'::jsonb, updated_at = now()
            WHERE org_id = $1 AND id = $3`,
          [o.orgId, o.owner, opened.runId],
        );

        await writer.query('BEGIN');
        await writer.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
        let settled = false;
        const pending = attempt(writer, opened.runId, lineId).finally(() => {
          settled = true;
        });
        pending.catch(() => {});

        await waitForLockWait(writerPid);
        expect(settled, `${month} raw line write must block behind uncommitted approval`).toBe(false);

        await approver.query('COMMIT');
        await expect(pending, `${month} raw line write must be refused after approval commits`).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(/frozen once approved/),
        });
        expect(settled).toBe(true);
        await writer.query('ROLLBACK');
      }
    } finally {
      await Promise.all([approver, writer].map((c) => c.query('ROLLBACK').catch(() => {})));
      await Promise.all([approver.end(), writer.end()]);
    }
  });

  it('(#2720 H5a, H5b) classifies payroll_line.note as sensitive and binds payroll_line FKs to the employee and legal entity', async () => {
    expect(hrManifest.tables.ludy_hr.payroll_line.note).toBe('sensitive');

    setRuleStatus('confirmed');
    try {
      const o = await org();
      const [emp1, emp2] = await o.team();
      const empUnpaid = (await o.hire({ displayName: 'Trần Chưa Chạy Canary', employment: { effectiveFrom: '2026-12-01', contractType: 'indefinite', region: 'I', baseWage: '11000000' } })).employeeId as string;
      const employments = await withAdmin(
        async (c) =>
          (await c.query<{ employee_id: string; id: string }>('SELECT employee_id, id FROM ludy_hr.payroll_employment WHERE org_id = $1', [o.orgId])).rows,
      );
      const empOf = (employeeId: string) => employments.find((e) => e.employee_id === employeeId)?.id as string;

      const oct = await o.open(PREVIOUS);
      await o.approve(oct.runId, (await o.sheet(oct.runId)).fingerprint);

      const branch = await withAdmin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh H5b', 'branch', $2) RETURNING id`,
              [o.orgId, o.owner],
            )
          ).rows[0]?.id as string,
      );
      await o.hire({ legalEntityId: branch, displayName: 'Nhân viên Chi nhánh', employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '10000000' } });
      const branchOct = await o.open(PREVIOUS, { legalEntityId: branch });
      await o.approve(branchOct.runId, (await o.sheet(branchOct.runId)).fingerprint);

      const nov = await o.open(MONTH);
      const novSheet = await o.sheet(nov.runId);
      const emp1Line = novSheet.lines.find((l) => l.employeeId === emp1) as HrRunSheet['lines'][number];

      const client = new pg.Client({ connectionString: appUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);

        // H5b (employment): assigning another employee's employment_id on UPDATE or INSERT is refused with 23503.
        await client.query('SAVEPOINT s1');
        await expect(
          client.query('UPDATE ludy_hr.payroll_line SET employment_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, emp1Line.id, empOf(emp2 as string)]),
        ).rejects.toMatchObject({ code: '23503', constraint: 'payroll_line_employment_fk' });
        await client.query('ROLLBACK TO SAVEPOINT s1');

        await client.query('SAVEPOINT s2');
        await expect(
          client.query(
            `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
             VALUES ($1, $2, $3, $4, 'pay', 'calculated', 11000000, 1155000, 2365000, 220000, 11000000, 0, 9845000, 13585000)`,
            [o.orgId, nov.runId, empUnpaid, empOf(emp1 as string)],
          ),
        ).rejects.toMatchObject({ code: '23503', constraint: 'payroll_line_employment_fk' });
        await client.query('ROLLBACK TO SAVEPOINT s2');

        // H5b (adjusted run): referencing an approved run of another legal entity in the same org is refused with 23503.
        await client.query('SAVEPOINT s3');
        await expect(
          client.query(
            `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, adjusts_run_id, note)
             VALUES ($1, $2, $3, $4, 'adjustment', 'calculated', 500000, 0, 0, 0, 500000, 25000, 475000, 500000, $5, 'Sai pháp nhân')`,
            [o.orgId, nov.runId, emp1, empOf(emp1 as string), branchOct.runId],
          ),
        ).rejects.toMatchObject({ code: '23503', constraint: 'payroll_line_adjusts_fk' });
        await client.query('ROLLBACK TO SAVEPOINT s3');

        // Controls: NULL employment_id, the employee's own employment_id, and an adjusted run of the same entity all succeed.
        await expect(
          client.query(
            `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
             VALUES ($1, $2, $3, NULL, 'pay', 'calculated', 11000000, 1155000, 2365000, 220000, 11000000, 0, 9845000, 13585000)`,
            [o.orgId, nov.runId, empUnpaid],
          ),
        ).resolves.toMatchObject({ rowCount: 1 });
        await expect(
          client.query(
            `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, employment_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, adjusts_run_id, note)
             VALUES ($1, $2, $3, $4, 'adjustment', 'calculated', 500000, 0, 0, 0, 500000, 25000, 475000, 500000, $5, 'Cùng pháp nhân')`,
            [o.orgId, nov.runId, emp1, empOf(emp1 as string), oct.runId],
          ),
        ).resolves.toMatchObject({ rowCount: 1 });
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.end();
      }
    } finally {
      setRuleStatus('commentary');
    }
  });

  it('(#2720 N1) refuses DELETE of kind = adjustment lines on a draft run unless org_purge is running', async () => {
    setRuleStatus('confirmed');
    try {
      const o = await org();
      const [emp1] = await o.team();
      const oct = await o.open(PREVIOUS);
      await o.approve(oct.runId, (await o.sheet(oct.runId)).fingerprint);
      const nov = await o.open(MONTH);
      const adjusted = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.line.adjust', {
        runId: nov.runId,
        adjustsRunId: oct.runId,
        employeeId: emp1,
        note: 'Bù phụ cấp tháng 10',
        gross: '300000',
        pit: '0',
      });
      const novSheet = await o.sheet(nov.runId);
      const payLine = novSheet.lines.find((l) => l.kind === 'pay') as HrRunSheet['lines'][number];

      const client = new pg.Client({ connectionString: appUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
        await client.query('SAVEPOINT before_adj_del');
        await expect(
          client.query('DELETE FROM ludy_hr.payroll_line WHERE org_id = $1 AND id = $2', [o.orgId, adjusted.lineId]),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/adjustment line .* cannot be deleted/) });
        await client.query('ROLLBACK TO SAVEPOINT before_adj_del');

        // Deleting a draft pay line still succeeds, as runRecalculate requires.
        const deletedPay = await client.query('DELETE FROM ludy_hr.payroll_line WHERE org_id = $1 AND id = $2', [o.orgId, payLine.id]);
        expect(deletedPay.rowCount).toBe(1);
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.end();
      }

      // Even the table owner cannot delete an adjustment line outside org_purge.
      await expect(
        withAdmin((c) => c.query('DELETE FROM ludy_hr.payroll_line WHERE org_id = $1 AND id = $2', [o.orgId, adjusted.lineId])),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/adjustment line .* cannot be deleted/) });

      // Closing and purging the org deletes both runs and the adjustment line cleanly.
      await withAdmin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
        await c.query('COMMIT');
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                  ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
          [o.orgId, o.owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 })],
        );
      });
      const purged = await workerRt.execute<{ counts: { deleted: Record<string, number> } }>(
        'kernel.org.purge',
        { minDays: 30, reason: 'Owner closed org' },
        { actor: { type: 'system', component: 'operator' }, orgId: o.orgId },
      );
      expect(purged.counts.deleted['ludy_hr.payroll_line']).toBe(6);
      const left = await withAdmin(
        async (c) => (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_hr.payroll_line WHERE org_id = $1', [o.orgId])).rows[0]?.n,
      );
      expect(left).toBe(0);
    } finally {
      setRuleStatus('commentary');
    }
  });

  it('(#2720 N2) pins expected runtime grants across all ludy_hr tables so accidental DELETE or table UPDATE grants fail', async () => {
    const EXPECTED_HR_TABLE_GRANTS: Record<string, readonly string[]> = {
      approval_delegation: ['INSERT', 'SELECT'],
      attendance_bonus_policy: ['INSERT', 'SELECT'],
      attendance_correction_request: ['INSERT', 'SELECT'],
      attendance_import_batch: ['INSERT', 'SELECT'],
      attendance_log: ['INSERT', 'SELECT'],
      attendance_qr_config: ['INSERT', 'SELECT'],
      bhxh_c12_reconcile: ['INSERT', 'SELECT'],
      branch_qr_secret: [],
      business_trip_expense: ['INSERT', 'SELECT'],
      business_trip_request: ['INSERT', 'SELECT'],
      candidate: ['INSERT', 'SELECT'],
      candidate_email_delivery: ['INSERT', 'SELECT'],
      candidate_stage_transition: ['INSERT', 'SELECT'],
      chat_channel: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
      chat_channel_target: [],
      chat_delivery: ['INSERT', 'SELECT', 'UPDATE'],
      commission_plan: ['INSERT', 'SELECT'],
      commission_statement_line: ['INSERT', 'SELECT'],
      comp_off_entry: ['INSERT', 'SELECT'],
      contract_addendum: ['INSERT', 'SELECT'],
      contractor: ['INSERT', 'SELECT', 'UPDATE'],
      contractor_commitment: ['INSERT', 'SELECT', 'UPDATE'],
      contractor_payout: ['INSERT', 'SELECT', 'UPDATE'],
      department: ['INSERT', 'SELECT'],
      dependent_request: ['INSERT', 'SELECT'],
      employee_asset_handover: ['INSERT', 'SELECT'],
      employee_certificate: ['INSERT', 'SELECT'],
      employee_document: ['INSERT', 'SELECT'],
      employee_journey_item: ['DELETE', 'INSERT', 'SELECT'],
      employee_kiosk_pin: [],
      employee_lifecycle_change: ['INSERT', 'SELECT'],
      employee_profile_change_request: ['INSERT', 'SELECT'],
      employee_recognition_discipline: ['INSERT', 'SELECT'],
      employment_letter_request: ['INSERT', 'SELECT'],
      global_deduction_rule: ['INSERT', 'SELECT'],
      headcount_budget_line: ['INSERT', 'SELECT'],
      interview_booking_link: ['INSERT', 'SELECT'],
      interview_scorecard: ['INSERT', 'SELECT'],
      job_offer: ['INSERT', 'SELECT'],
      job_opening: ['INSERT', 'SELECT'],
      kiosk_device: ['INSERT', 'SELECT'],
      kiosk_offline_punch: ['SELECT'],
      kpi_commission_entry: ['INSERT', 'SELECT'],
      leave_carryover_entry: ['INSERT', 'SELECT'],
      leave_request: ['INSERT', 'SELECT'],
      member_chat_link: ['INSERT', 'SELECT', 'UPDATE'],
      offboarding_task: ['INSERT', 'SELECT'],
      okr_key_result: ['DELETE', 'INSERT', 'SELECT'],
      okr_objective: ['INSERT', 'SELECT'],
      onboarding_submission: ['INSERT', 'SELECT'],
      one_on_one_note: ['INSERT', 'SELECT'],
      org_holiday_override: ['DELETE', 'INSERT', 'SELECT'],
      overtime_request: ['INSERT', 'SELECT'],
      payroll_adjustment_item: ['INSERT', 'SELECT'],
      payroll_bank_template: ['DELETE', 'INSERT', 'SELECT'],
      payroll_branch_allocation: ['INSERT', 'SELECT'],
      payroll_budget_plan: ['INSERT', 'SELECT'],
      payroll_dependent: ['INSERT', 'SELECT'],
      payroll_employee: ['INSERT', 'SELECT'],
      payroll_employment: ['INSERT', 'SELECT'],
      payroll_leave_entry: ['DELETE', 'INSERT', 'SELECT'],
      payroll_line: ['DELETE', 'INSERT', 'SELECT'],
      payroll_run: ['INSERT', 'SELECT'],
      payslip_email_delivery: ['INSERT', 'SELECT'],
      payslip_receipt: ['INSERT', 'SELECT'],
      pit_finalization_item: ['INSERT', 'SELECT'],
      policy_acknowledgement: ['INSERT', 'SELECT'],
      preboarding_invite: ['INSERT', 'SELECT'],
      probation_review: ['INSERT', 'SELECT'],
      pulse_participation: [],
      pulse_response: [],
      pulse_survey: ['INSERT', 'SELECT'],
      pulse_survey_secret: [],
      record_minutes: ['DELETE', 'INSERT', 'SELECT'],
      recurring_allowance: ['INSERT', 'SELECT'],
      review_cycle: ['INSERT', 'SELECT'],
      review_participant: ['INSERT', 'SELECT'],
      salary_advance_installment: ['INSERT', 'SELECT'],
      salary_advance_request: ['INSERT', 'SELECT'],
      shift_assignment: ['DELETE', 'INSERT', 'SELECT'],
      shift_open_claim: ['INSERT', 'SELECT'],
      shift_open_slot: ['INSERT', 'SELECT'],
      shift_staffing_target: ['INSERT', 'SELECT'],
      shift_swap_request: ['INSERT', 'SELECT'],
      shift_template: ['INSERT', 'SELECT'],
      staff_expense_claim: ['INSERT', 'SELECT'],
      staff_expense_policy: ['INSERT', 'SELECT'],
      timesheet_confirmation: ['INSERT', 'SELECT'],
      timesheet_period: ['INSERT', 'SELECT'],
      work_location: ['INSERT', 'SELECT'],
      workplace_geofence: ['INSERT', 'SELECT'],
    };
    const TENANT_ROLES = ['ludy_app', 'ludy_definer_tenant', 'ludy_tenant', 'ludy_worker'];
    const ALL_OPS = ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];

    const { tables, grants } = await withAdmin(async (c) => ({
      tables: (
        await c.query<{ relname: string }>(
          `SELECT c.relname
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'ludy_hr' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
            ORDER BY 1`,
        )
      ).rows.map((r) => r.relname),
      grants: (
        await c.query<{ relname: string; role: string; ops: string[] }>(
          `SELECT c.relname,
                  r.rolname AS role,
                  ARRAY(
                    SELECT op
                      FROM pg_catalog.unnest($2::text[]) AS op
                     WHERE pg_catalog.has_table_privilege(r.oid, c.oid, op)
                     ORDER BY op
                  ) AS ops
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             CROSS JOIN pg_catalog.pg_roles r
            WHERE n.nspname = 'ludy_hr'
              AND c.relkind IN ('r', 'p')
              AND NOT c.relispartition
              AND r.rolname = ANY($1::text[])
            ORDER BY 1, 2`,
          [[...TENANT_ROLES, 'ludy_auth_reader'], ALL_OPS],
        )
      ).rows,
    }));

    expect(tables).toEqual(Object.keys(EXPECTED_HR_TABLE_GRANTS).sort());
    for (const row of grants) {
      if (row.role === 'ludy_auth_reader') {
        expect(row.ops, `${row.role} on ludy_hr.${row.relname}`).toEqual([]);
      } else {
        expect(row.ops, `${row.role} on ludy_hr.${row.relname}`).toEqual(EXPECTED_HR_TABLE_GRANTS[row.relname]);
      }
    }
  });
});
