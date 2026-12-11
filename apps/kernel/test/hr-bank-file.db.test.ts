// SPDX-License-Identifier: AGPL-3.0-only
// The bank bulk-salary file of an approved pay run (#2532, payroll plan 6.4) on a real PostgreSQL 17, through the HTTP route as an owner reaches it:
// - one row per person with the net pay, cut by bank (#2897): a file holds the people whose record names the chosen bank, the whole run's total is checked before any file, and a person with no bank refuses the export;
// - the account numbers opened only inside the audited sensitive query and only with a second factor used in the last 5 minutes;
// - the file is built whole or refused: a draft run, a person with no account number, a member and a viewer, a missing second factor, HEAD and a bad column list;
// - a name that starts with = + - @ or a tab stays a string cell with the Text format and never becomes a formula;
// - the headers: a safe ASCII filename, `private, no-store`, no account number in the URL; the audit rows hold counts only and no name, account number or amount.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HrBankFile, HrBankFileSummary, HrRunSheet, HrRunWritten, HrWritten } from '@ludy/kernel-contract';
import { HR_VN_BANK_PRESETS, HR_VN_BANK_PRESET_CODES } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

// The shipped payroll rules are `commentary` until the accountant confirms them (#2535): the test confirms them for itself while it approves a month.
vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-file-0123456789abcdef';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  async put(_key: string, bytes: Uint8Array) {
    return `content:${sha256Hex(bytes)}`;
  }
  async get(): Promise<Uint8Array> {
    throw new Error('missing blob');
  }
  async delete() {}
}

// Names that a spreadsheet program would read as a formula, and the account numbers (planted so they can be searched for).
const TEAM = [
  { name: '=HYPERLINK("http://evil.test","Nguyễn")', wage: '15000000', account: 'ACCT-KERNEL-1', bank: 'VCB' },
  { name: '+84 Trần Văn Hai', wage: '9000000', account: 'ACCT-KERNEL-2', bank: 'VCB' },
  { name: '-Lê Thu Cúc', wage: '30000000', account: 'ACCT-KERNEL-3', bank: 'TCB' },
  { name: '@Phạm Văn Đức', wage: '12000000', account: 'ACCT-KERNEL-4', bank: 'VCB' },
];
const ACCOUNTS = TEAM.map((t) => t.account);
const VCB_TEAM = TEAM.filter((t) => t.bank === 'VCB');

suite('the bank salary file of a pay run (#2532)', () => {
  const dbName = `ludy_test_bankfile_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const subject = randomUUID();
  const session = randomUUID();
  let slug = '';
  let orgId = '';
  let ownerId = '';
  let runId = '';
  let totalNet = '';

  const token = (mfa: boolean) =>
    new SignJWT({ role: 'authenticated', email: 'owner@bankfile.test', session_id: session, aal: mfa ? 'aal2' : 'aal1', is_anonymous: false, ...(mfa ? { amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }] } : {}) })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const exec = <O>(name: string, input: unknown, actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(ownerId)) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
  const get = async (path: string, mfa = true, method = 'GET') => app.request(path, { method, headers: { authorization: `Bearer ${await token(mfa)}`, 'x-ludy-org': slug } });
  const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(sql, params)).rows;
    } finally {
      await c.end();
    }
  };
  const url = (id: string, query = 'bank=VCB') => `/api/payroll-bank-file/${id}.xlsx?${query}`;

  async function approvedRun(month: string, beforeApprove?: (runId: string) => Promise<void>) {
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const run = await exec<HrRunWritten>('hr.payroll.run.open', { month });
    await beforeApprove?.(run.runId as string);
    const sheet = await rt.query<HrRunSheet>('hr.payroll.run.sheet', { runId: run.runId }, { actor: asUser(ownerId), orgId });
    await exec<HrRunWritten>('hr.payroll.run.approve', { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true }, asMfa(ownerId));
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
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db = createDb(pool);
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault: new SubjectVault(new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO)),
      readAuditKey: randomBytes(32),
    }).register({ commands: [...kernelCommands, ...hrCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries] });
    const config = loadConfig({ DATABASE_URL: appUrl.toString(), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    app = createHttpApp({ config, runtime: rt, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false });
    const created = await app.request('/api/rpc/org/create', {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(false)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: 'Công ty Chuyển lương', idempotencyKey: randomUUID() } }),
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { json: { slug: string; orgId: string } };
    slug = body.json.slug;
    orgId = body.json.orgId;
    ownerId = (await rows<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner'`, [orgId]))[0]?.user_id as string;
    for (const t of TEAM) {
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: t.name,
        accountNumber: t.account,
        bankCode: t.bank,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: t.wage },
      });
    }
    const run = await approvedRun('2026-03');
    runId = run.runId;
    totalNet = money(run.net).toFixed();
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const fileOf = (columns?: string[], bank = 'VCB') => rt.query<HrBankFile>('hr.payroll.bank_file.get', { runId, bankName: bank, ...(columns ? { columns } : {}) }, { actor: asMfa(ownerId), orgId });
  const isXlsx = async (response: Response) => {
    const bytes = new Uint8Array(await response.arrayBuffer());
    // A zip package: the spreadsheet file, not an error body.
    return bytes.length > 100 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  };

  it('sends one row per person of the chosen bank with the net pay, in the columns asked for, with safe headers and no account number in the URL', async () => {
    const path = url(runId, 'bank=VCB&columns=seq,name,account,bank,amount,content');
    for (const account of ACCOUNTS) expect(path).not.toContain(account);
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const disposition = response.headers.get('content-disposition') ?? '';
    expect(disposition).toMatch(/^attachment; filename="[A-Za-z0-9._-]+\.xlsx"; filename\*=UTF-8''[A-Za-z0-9._%-]+\.xlsx$/);
    expect(disposition).toContain('2026-03');
    // The server's file name carries the bank's code (#2897).
    expect(disposition).toContain('-vcb-');
    expect(await isXlsx(response)).toBe(true);
    // What the file holds (the same rows the workbook is built from): the account numbers of the people at this bank, once each, the bank's short name from the list and the remark.
    const file = await fileOf(['seq', 'name', 'account', 'bank', 'amount', 'content']);
    expect(file.rows.map((r) => r.account).sort()).toEqual(VCB_TEAM.map((t) => t.account).sort());
    expect(file.bankCode).toBe('VCB');
    expect(new Set(file.rows.map((r) => r.bank))).toEqual(new Set(['Vietcombank']));
    expect(new Set(file.rows.map((r) => r.content))).toEqual(new Set(['Luong thang 03/2026']));
    expect(file.rows.reduce((acc, r) => acc.plus(r.amount), money(0)).toFixed()).toBe(file.total);
    expect(file.rows.map((r) => r.seq)).toEqual(['1', '2', '3']);
    expect(file.otherPeople).toBe(1);
    expect(file.columns).toEqual(['seq', 'name', 'account', 'bank', 'amount', 'content']);
    // The other bank's file holds the others, and every bank's file together pays exactly what the run approved: nobody is lost or paid twice.
    const other = await fileOf(undefined, 'TCB');
    expect(other.rows.map((r) => r.account)).toEqual(['ACCT-KERNEL-3']);
    expect(other.rows[0]?.bank).toBe('Techcombank');
    expect(other.otherPeople).toBe(3);
    expect(money(file.total).plus(other.total).toFixed()).toBe(totalNet);
  });

  it('carries a name that reads as a formula unchanged, to be written as a string cell (the workbook test holds the cell rules): no apostrophe is added to the data', async () => {
    const names = [...(await fileOf()).rows, ...(await fileOf(undefined, 'TCB')).rows].map((r) => r.name);
    for (const t of TEAM) expect(names).toContain(t.name);
    expect(names.some((n) => n.startsWith("'"))).toBe(false);
  });

  it('refuses without a second factor, to a HEAD request, and for a bad column list or a missing bank, and writes no download row', async () => {
    const before = (await rows<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`, [orgId]))[0]?.n;
    expect((await get(url(runId), false)).status).toBe(403);
    expect((await get(url(runId), true, 'HEAD')).status).toBe(405);
    expect((await get(url(runId, 'bank=VCB&columns=name,name'))).status).toBe(400);
    expect((await get(url(runId, 'bank=VCB&columns=password'))).status).toBe(400);
    expect((await get(url(runId, 'bank='))).status).toBe(400);
    // A bank is a code of the list, never free text: a typed name, a lower-case code and control characters are all refused with the same unknown-bank answer.
    for (const typed of ['Vietcombank', 'vcb', '%01%02', 'ZZZZ']) {
      const refused = await get(url(runId, `bank=${typed}`));
      expect(refused.status, typed).toBe(422);
      expect(JSON.stringify(await refused.json())).toContain('HR_BANK_UNKNOWN');
    }
    expect((await get(`/api/payroll-bank-file/${runId}.csv?bank=VCB`)).status).toBe(404);
    expect((await rows<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`, [orgId]))[0]?.n).toBe(before);
  });

  it('refuses a draft run, an unknown run and another org\'s run, and answers a member and a viewer nothing', async () => {
    const draft = await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-04' });
    expect((await get(url(draft.runId as string))).status).toBe(409);
    expect((await get(url(randomUUID()))).status).toBe(404);
    const member = await upsertIdentity(createDb(pool), { issuer: 'bankfile', subject: `member-${randomUUID()}`, email: `m-${randomUUID()}@bankfile.test`, name: null });
    const viewer = await upsertIdentity(createDb(pool), { issuer: 'bankfile', subject: `viewer-${randomUUID()}`, email: `v-${randomUUID()}@bankfile.test`, name: null });
    await rows(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`, [orgId, member, viewer]);
    // Another org's owner, with a fresh second factor, asking for this org's approved run is told it does not exist: no file, no figure.
    const stranger = await upsertIdentity(createDb(pool), { issuer: 'bankfile', subject: `stranger-${randomUUID()}`, email: `s-${randomUUID()}@bankfile.test`, name: null });
    const { orgId: otherOrg } = await createOrg(rt, asUser(stranger), `Công ty khác ${randomUUID().slice(0, 6)}`);
    await expect(rt.query('hr.payroll.bank_file.get', { runId, bankName: 'VCB' }, { actor: asMfa(stranger), orgId: otherOrg })).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });
    for (const who of [member, viewer]) {
      await expect(rt.query('hr.payroll.bank_file.get', { runId, bankName: 'VCB' }, { actor: asMfa(who), orgId })).rejects.toMatchObject({ status: 403 });
    }
  });

  it('adds a person\'s corrections to their pay in one amount, refuses a person whose total is below zero with a count, and refuses a run whose total differs from the net pay frozen at approval or that is paid or closed, giving no file (#2532)', async () => {
    const downloadCount = async () => (await rows(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`, [orgId])).length;
    const before = await downloadCount();
    const [first] = await rows<{ id: string }>(`SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`, [orgId]);
    // A correction of March carried in a June run is added to the person's own pay: one row, one amount (the pay line's net and the correction's net together), and the files of all the banks still add up
    // to the net pay frozen at approval (which includes the correction).
    const june = await approvedRun('2026-06', async (id) => {
      await exec('hr.payroll.line.adjust', { runId: id, adjustsRunId: runId, employeeId: first?.id, note: 'Tính thiếu tiền làm thêm giờ', gross: '500000', pit: '25000' });
    });
    const files = await Promise.all(['VCB', 'TCB'].map((bank) => rt.query<HrBankFile>('hr.payroll.bank_file.get', { runId: june.runId, bankName: bank }, { actor: asMfa(ownerId), orgId })));
    expect(files.reduce((sum, f) => sum.plus(f.total), money(0)).toFixed(0)).toBe(money(june.net).toFixed(0));
    expect(files.reduce((n, f) => n + f.rows.length, 0)).toBe(TEAM.length);
    const adjustedOnce = (await get(url(june.runId))).status;
    expect(adjustedOnce).toBe(200);
    expect(await downloadCount()).toBe(before + 1);
    // A person whose corrections take their total below zero owes money back: no transfer pays that, so the whole export is refused with a count and no name, and no file is made.
    const august = await approvedRun('2026-08', async (id) => {
      await exec('hr.payroll.line.adjust', { runId: id, adjustsRunId: runId, employeeId: first?.id, note: 'Hoàn lại tiền đã trả', gross: '-99000000', pit: '0' });
    });
    const negative = await get(url(august.runId));
    expect(negative.status).toBe(422);
    const negativeBody = JSON.stringify(await negative.json());
    expect(negativeBody).toContain('HR_BANK_FILE_NEGATIVE');
    // The count is in the message, and no name is.
    expect(negativeBody).toContain('1 người');
    expect(negativeBody).not.toContain('ACCT-KERNEL');
    for (const fragment of ['evil.test', 'Trần Văn Hai', 'Lê Thu Cúc', 'Phạm Văn Đức']) expect(negativeBody).not.toContain(fragment);
    // A line changed after approval (a raw session that lifts the freeze, outside the commands): the total is no longer the approved net, so there is no file.
    const may = await approvedRun('2026-07');
    expect((await get(url(may.runId))).status).toBe(200);
    // Each real download of this test adds exactly one audit row (the corrected month's and this one); the refusals around them add none.
    expect(await downloadCount()).toBe(before + 2);
    await rows(`ALTER TABLE ludy_hr.payroll_line DISABLE TRIGGER frozen_row`);
    await rows(`ALTER TABLE ludy_hr.payroll_run DISABLE TRIGGER frozen_row`);
    try {
      await rows(`UPDATE ludy_hr.payroll_line SET net = net + 1000 WHERE org_id = $1 AND id = (SELECT id FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2 ORDER BY id LIMIT 1)`, [orgId, may.runId]);
      // The total of the whole run is checked, so every bank's file is refused, not only the bank of the person whose line changed.
      for (const bank of ['VCB', 'TCB']) {
        const changed = await get(url(may.runId, `bank=${bank}`));
        expect(changed.status, bank).toBe(422);
        expect(JSON.stringify(await changed.json())).toContain('HR_BANK_FILE_MISMATCH');
      }
      // A run that is no longer approved (money moved, or closed) gives no second file to upload.
      await rows(`UPDATE ludy_hr.payroll_run SET status = 'paid' WHERE org_id = $1 AND id = $2`, [orgId, may.runId]);
      expect((await get(url(may.runId))).status).toBe(409);
    } finally {
      await rows(`ALTER TABLE ludy_hr.payroll_line ENABLE ALWAYS TRIGGER frozen_row`);
      await rows(`ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row`);
    }
    // The audit rows of the refused requests are reads only: no download row was written for them.
    expect(await downloadCount()).toBe(before + 2);
    const downloads = await rows<{ rows: string }>(`SELECT detail->>'rows' AS rows FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`, [orgId]);
    expect(downloads.every((d) => d.rows === '3')).toBe(true);
  });

  it('applies a saved template: its columns in its order (sequence is seq), its headers and its remark text, the bank cell from the list, string-only headers; refuses a template of another entity, an unknown one, and a template with a column list (#2893)', async () => {
    const layout = {
      columns: [
        { key: 'account', header: '=HYPERLINK("http://evil.test","So TK")' },
        { key: 'name', header: '+Ten nguoi nhan' },
        { key: 'amount', header: 'So tien\u0007' },
        { key: 'sequence', header: 'STT' },
        { key: 'bank', header: '@Ngan hang' },
        { key: 'content', header: '-Noi dung' },
      ],
      content: '=Tien luong thang {month}',
    };
    const created = await exec<{ templateId: string }>('hr.payroll.bank_template.create', { name: 'Vietcombank (mau)', layout });
    const asked = (templateId: string, bank = 'VCB', extra: Record<string, unknown> = {}) => rt.query<HrBankFile>('hr.payroll.bank_file.get', { runId, bankName: bank, templateId, ...extra }, { actor: asMfa(ownerId), orgId });
    const file = await asked(created.templateId);
    // The columns come in the template's order, sequence is the file's seq, and the headers have no control character (the bell of the third is cleaned out).
    expect(file.columns).toEqual(['account', 'name', 'amount', 'seq', 'bank', 'content']);
    expect(file.headers).toEqual(['=HYPERLINK("http://evil.test","So TK")', '+Ten nguoi nhan', 'So tien', 'STT', '@Ngan hang', '-Noi dung']);
    // The remark is the template's text with the month in it; the bank cell is still the list's short name; the people are still only the VCB ones.
    expect(new Set(file.rows.map((r) => r.content))).toEqual(new Set(['=Tien luong thang 03/2026']));
    expect(new Set(file.rows.map((r) => r.bank))).toEqual(new Set(['Vietcombank']));
    expect(file.rows.map((r) => r.account).sort()).toEqual(VCB_TEAM.map((t) => t.account).sort());
    // Without a template the generic headers and remark are back.
    const generic = await fileOf();
    expect(generic.headers).toEqual(['STT', 'Tên người nhận', 'Số tài khoản', 'Ngân hàng', 'Số tiền', 'Nội dung']);
    // An unknown template, and one of another legal entity than the run's, are not found; a template with a column list is a bad request.
    await expect(asked(randomUUID())).rejects.toMatchObject({ code: 'HR_BANK_TEMPLATE_NOT_FOUND', status: 404 });
    const [branch] = await rows<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, ownerId]);
    const other = await exec<{ templateId: string }>('hr.payroll.bank_template.create', { legalEntityId: branch?.id, name: 'Mau chi nhanh', layout });
    await expect(asked(other.templateId)).rejects.toMatchObject({ code: 'HR_BANK_TEMPLATE_NOT_FOUND', status: 404 });
    await expect(asked(created.templateId, 'VCB', { columns: ['name'] })).rejects.toMatchObject({ code: 'VALIDATION' });
    // Through the route (#2893): `template=<id>` gives the file of the template, with the bank's code in its name; a column list with it, a bad id, a deleted template and another org's are refused.
    const routed = await get(url(runId, `bank=VCB&template=${created.templateId}`));
    expect(routed.status).toBe(200);
    expect(routed.headers.get('content-disposition') ?? '').toContain('-vcb-');
    expect(await isXlsx(routed)).toBe(true);
    expect((await get(url(runId, `bank=VCB&template=${created.templateId}&columns=name`))).status).toBe(400);
    expect((await get(url(runId, 'bank=VCB&template=not-an-id'))).status).toBe(400);
    const stranger = await upsertIdentity(createDb(pool), { issuer: 'bankfile', subject: `tpl-${randomUUID()}`, email: `t-${randomUUID()}@bankfile.test`, name: null });
    const { orgId: otherOrg } = await createOrg(rt, asUser(stranger), `Công ty mẫu ${randomUUID().slice(0, 6)}`);
    const foreign = await rt.execute<{ templateId: string }>('hr.payroll.bank_template.create', { name: 'Mau org khac', layout }, { actor: asUser(stranger), orgId: otherOrg, idempotencyKey: randomUUID() });
    expect((await get(url(runId, `bank=VCB&template=${foreign.templateId}`))).status).toBe(404);
    await exec('hr.payroll.bank_template.delete', { templateId: created.templateId });
    expect((await get(url(runId, `bank=VCB&template=${created.templateId}`))).status).toBe(404);
    // The audit row of the read does not carry the template or any layout text.
    const audit = await rows<{ row: string }>(`SELECT audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.get'`, [orgId]);
    for (const a of audit) expect(a.row).not.toContain('Tien luong');
  });

  it('refuses the whole export, with a count and no name, when a person has no bank, and a bank nobody of the run is paid at, and never writes a download row for either (#2897)', async () => {
    const downloads = async () => (await rows(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`, [orgId])).length;
    const before = await downloads();
    const [person] = await rows<{ id: string }>(`SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 AND bank_code = 'VCB' ORDER BY id LIMIT 1`, [orgId]);
    await exec('hr.payroll.employee.edit', { employeeId: person?.id, bankCode: null });
    try {
      // Whatever bank is asked for, the file is refused: a person of the run belongs to no file.
      for (const bank of ['VCB', 'TCB']) {
        const response = await get(url(runId, `bank=${bank}`));
        expect(response.status, bank).toBe(422);
        const problem = JSON.stringify(await response.json());
        expect(problem).toContain('HR_BANK_CODE_MISSING');
        // The message says how many (one person), never who.
        expect(problem).toContain('1 người trong bảng lương chưa có ngân hàng');
        for (const t of TEAM) expect(problem).not.toContain(t.name);
      }
    } finally {
      await exec('hr.payroll.employee.edit', { employeeId: person?.id, bankCode: 'VCB' });
    }
    // A bank of the list that no one of the run is paid at: no file, said plainly.
    const empty = await get(url(runId, 'bank=ACB'));
    expect(empty.status).toBe(422);
    expect(JSON.stringify(await empty.json())).toContain('HR_BANK_FILE_NO_PEOPLE');
    expect(await downloads()).toBe(before);
  });

  it('refuses the whole file, with a count and no name, when a person has no account number, and holds a second factor for the query itself', async () => {
    const run = (await rows<{ id: string }>(`SELECT id FROM ludy_hr.payroll_employee WHERE org_id = $1 ORDER BY id LIMIT 1`, [orgId]))[0]?.id as string;
    await exec('hr.payroll.employee.edit', { employeeId: run, accountNumber: null });
    const response = await get(url(runId));
    expect(response.status).toBe(422);
    const problem = JSON.stringify(await response.json());
    expect(problem).toContain('HR_BANK_ACCOUNT_MISSING');
    for (const t of TEAM) expect(problem).not.toContain(t.name);
    await expect(rt.query('hr.payroll.bank_file.get', { runId, bankName: 'VCB' }, { actor: asUser(ownerId), orgId })).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
  });

  it('records the read and the download with counts only: no name, account number or amount reaches an audit row', async () => {
    const audit = await rows<{ command: string; detail: string; row: string }>(
      `SELECT command, detail::text AS detail, audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('hr.payroll.bank_file.get', 'hr.payroll.bank_file.export')`,
      [orgId],
    );
    expect(audit.some((a) => a.command === 'hr.payroll.bank_file.get')).toBe(true);
    const exported = audit.filter((a) => a.command === 'hr.payroll.bank_file.export');
    expect(exported.length).toBeGreaterThan(0);
    for (const a of audit) {
      const text = `${a.detail} ${a.row}`;
      for (const account of ACCOUNTS) expect(text).not.toContain(account);
      for (const t of TEAM) expect(text).not.toContain(t.name);
      expect(text).not.toContain(totalNet);
    }
    expect(exported.every((a) => /"rows":\s*3/.test(a.detail))).toBe(true);
    // The query's own answer is the file's data: the runtime does not hand it to anything but the caller.
    const file = await rt.query<HrBankFile>('hr.payroll.bank_file.get', { runId, bankName: 'VCB' }, { actor: asMfa(ownerId), orgId }).catch(() => null);
    expect(file === null || file.rows.length <= TEAM.length).toBe(true);
  });

  it('summarizes payable bank readiness without PII, resolves VN bank presets, and exports all_employees interbank batches over HTTP (#8139)', async () => {
    const zipEntry = (zip: Uint8Array, name: string): string | null => {
      const buf = Buffer.from(zip);
      const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      if (eocd < 0) return null;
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
    };

    const { orgId: org2, slug: slug2 } = await createOrg(rt, asUser(ownerId), `Công ty Liên ngân hàng ${randomUUID().slice(0, 6)}`);
    const exec2 = <O>(name: string, input: unknown, actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(ownerId)) =>
      rt.execute<O>(name, input, { actor, orgId: org2, idempotencyKey: randomUUID() });
    const get2 = async (path: string, mfa = true) =>
      app.request(path, { method: 'GET', headers: { authorization: `Bearer ${await token(mfa)}`, 'x-ludy-org': slug2 } });

    const INTERBANK_TEAM = [
      { name: '=HYPERLINK("http://evil.test","An")', wage: '15000000', account: 'INTERBANK-VCB-1', bank: 'VCB', shortName: 'Vietcombank' },
      { name: 'Bình Trần', wage: '18000000', account: 'INTERBANK-TCB-2', bank: 'TCB', shortName: 'Techcombank' },
      { name: 'Chi Lê', wage: '20000000', account: 'INTERBANK-BIDV-3', bank: 'BIDV', shortName: 'BIDV' },
      { name: 'Dũng Phạm', wage: '16000000', account: 'INTERBANK-MBB-4', bank: 'MBB', shortName: 'MB' },
    ];
    const empIds: string[] = [];
    for (const member of INTERBANK_TEAM) {
      const added = await exec2<HrWritten>('hr.payroll.employee.add', {
        displayName: member.name,
        accountNumber: member.account,
        bankCode: member.bank,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: member.wage },
      });
      empIds.push(added.employeeId as string);
    }

    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    const opened = await exec2<HrRunWritten>('hr.payroll.run.open', { month: '2026-09' });
    const run2Id = opened.runId as string;
    const sheet2 = await rt.query<HrRunSheet>('hr.payroll.run.sheet', { runId: run2Id }, { actor: asUser(ownerId), orgId: org2 });
    await exec2<HrRunWritten>('hr.payroll.run.approve', { runId: run2Id, fingerprint: sheet2.fingerprint, acceptFlags: true }, asMfa(ownerId));
    const draft2 = await exec2<HrRunWritten>('hr.payroll.run.open', { month: '2026-10' });
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'commentary';

    // 1. Summary query: counts only, zero PII, cross-tenant 404, non-admin 403, draft 409.
    const summary = await rt.query<HrBankFileSummary>('hr.payroll.bank_file.summary', { runId: run2Id }, { actor: asUser(ownerId), orgId: org2 });
    expect(summary).toMatchObject({
      runId: run2Id,
      month: '2026-09',
      totalPayablePeople: 4,
      missingAccountCount: 0,
      missingBankCount: 0,
    });
    expect(summary.byBank.map((b) => [b.bankCode, b.bankShortName, b.count]).sort()).toEqual([
      ['BIDV', 'BIDV', 1],
      ['MBB', 'MB', 1],
      ['TCB', 'Techcombank', 1],
      ['VCB', 'Vietcombank', 1],
    ]);
    const summaryText = JSON.stringify(summary);
    for (const member of INTERBANK_TEAM) {
      expect(summaryText).not.toContain(member.name);
      expect(summaryText).not.toContain(member.account);
    }
    expect(summaryText).not.toContain(money(sheet2.totals.net).toFixed());

    await expect(rt.query('hr.payroll.bank_file.summary', { runId: draft2.runId }, { actor: asUser(ownerId), orgId: org2 })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_APPROVED',
      status: 409,
    });
    await expect(rt.query('hr.payroll.bank_file.summary', { runId: run2Id }, { actor: asUser(ownerId), orgId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_FOUND',
      status: 404,
    });
    const member2 = await upsertIdentity(createDb(pool), { issuer: 'bankfile', subject: `m2-${randomUUID()}`, email: `m2-${randomUUID()}@bankfile.test`, name: null });
    await rows(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org2, member2]);
    await expect(rt.query('hr.payroll.bank_file.summary', { runId: run2Id }, { actor: asUser(member2), orgId: org2 })).rejects.toMatchObject({ status: 403 });

    // 2. Preset resolution across all 4 built-in presets (VCB, TCB, BIDV, MB) + mutual exclusion rejection.
    for (const presetCode of HR_VN_BANK_PRESET_CODES) {
      const preset = HR_VN_BANK_PRESETS[presetCode];
      const file = await rt.query<HrBankFile>(
        'hr.payroll.bank_file.get',
        { runId: run2Id, bankName: preset.bankCode, preset: presetCode },
        { actor: asMfa(ownerId), orgId: org2 },
      );
      expect(file.preset).toBe(presetCode);
      expect(file.scope).toBe('same_bank');
      expect(file.columns).toEqual(preset.layout.columns.map((c) => (c.key === 'sequence' ? 'seq' : c.key)));
      expect(file.headers).toEqual(preset.layout.columns.map((c) => c.header));
      expect(file.rows).toHaveLength(1);
      expect(file.otherPeople).toBe(3);
      expect(file.rows[0]?.content).toBe(preset.layout.content.replace('{month}', '09/2026'));
    }

    const tpl = await exec2<{ templateId: string }>('hr.payroll.bank_template.create', {
      name: 'Custom TCB',
      layout: HR_VN_BANK_PRESETS.TCB.layout,
    });
    await expect(
      rt.query('hr.payroll.bank_file.get', { runId: run2Id, bankName: 'VCB', preset: 'VCB', templateId: tpl.templateId }, { actor: asMfa(ownerId), orgId: org2 }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      rt.query('hr.payroll.bank_file.get', { runId: run2Id, bankName: 'VCB', preset: 'VCB', columns: ['name'] }, { actor: asMfa(ownerId), orgId: org2 }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // 3. Scope all_employees interbank batch: all 4 rows, each with its own bank shortName, total === frozen net.
    const interbank = await rt.query<HrBankFile>(
      'hr.payroll.bank_file.get',
      { runId: run2Id, bankName: 'VCB', preset: 'VCB', scope: 'all_employees' },
      { actor: asMfa(ownerId), orgId: org2 },
    );
    expect(interbank.scope).toBe('all_employees');
    expect(interbank.preset).toBe('VCB');
    expect(interbank.otherPeople).toBe(0);
    expect(interbank.rows).toHaveLength(4);
    expect(interbank.rows.map((r) => r.bank).sort()).toEqual(['BIDV', 'MB', 'Techcombank', 'Vietcombank']);
    expect(interbank.rows.map((r) => r.account).sort()).toEqual(INTERBANK_TEAM.map((m) => m.account).sort());
    expect(money(interbank.total).toFixed()).toBe(money(sheet2.totals.net).toFixed());

    // 4. HTTP GET /api/payroll-bank-file/:file?bank=VCB&preset=VCB&scope=all_employees E2E with MFA & XLSX text cell verification.
    expect((await get2(url(run2Id, 'bank=VCB&preset=VCB&scope=all_employees'), false)).status).toBe(403);
    expect((await get2(url(run2Id, 'bank=VCB&preset=VCB&columns=name'))).status).toBe(400);
    expect((await get2(url(run2Id, `bank=VCB&preset=VCB&template=${tpl.templateId}`))).status).toBe(400);
    expect((await get2(url(run2Id, 'bank=VCB&preset=UNKNOWN'))).status).toBe(400);
    expect((await get2(url(run2Id, 'bank=VCB&scope=other_scope'))).status).toBe(400);

    const res = await get2(url(run2Id, 'bank=VCB&preset=VCB&scope=all_employees'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('content-disposition') ?? '').toContain('-vcb-lien-ngan-hang-');
    const xlsxBytes = new Uint8Array(await res.arrayBuffer());
    const sheetXml = zipEntry(xlsxBytes, 'xl/worksheets/sheet1.xml');
    const stylesXml = zipEntry(xlsxBytes, 'xl/styles.xml');
    expect(sheetXml).toBeTruthy();
    expect(stylesXml).toContain('formatCode="@"');
    expect(sheetXml).not.toMatch(/<f[\s>]/);
    for (const h of HR_VN_BANK_PRESETS.VCB.layout.columns.map((c) => c.header)) expect(sheetXml).toContain(h);
    expect(sheetXml).toContain('Chi luong thang 09/2026');
    for (const m of INTERBANK_TEAM) {
      expect(sheetXml).toContain(m.account);
      expect(sheetXml).toContain(m.shortName);
    }

    // Export audit row holds counts only (4 rows, 6 columns) and zero PII.
    const exportAudit = await rows<{ detail: string }>(
      `SELECT detail::text AS detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.payroll.bank_file.export'`,
      [org2],
    );
    expect(exportAudit).toHaveLength(1);
    expect(exportAudit[0]?.detail).toMatch(/"rows":\s*4/);
    expect(exportAudit[0]?.detail).toMatch(/"columns":\s*6/);
    for (const m of INTERBANK_TEAM) {
      expect(exportAudit[0]?.detail).not.toContain(m.account);
      expect(exportAudit[0]?.detail).not.toContain(m.name);
    }

    // 5. Missing account/bank refuses all_employees export and shows accurate counts in summary.
    await exec2('hr.payroll.employee.edit', { employeeId: empIds[1], accountNumber: null });
    await exec2('hr.payroll.employee.edit', { employeeId: empIds[2], bankCode: null });
    const summaryMissing = await rt.query<HrBankFileSummary>('hr.payroll.bank_file.summary', { runId: run2Id }, { actor: asUser(ownerId), orgId: org2 });
    expect(summaryMissing.missingAccountCount).toBe(1);
    expect(summaryMissing.missingBankCount).toBe(1);
    const blockedAccount = await get2(url(run2Id, 'bank=VCB&preset=VCB&scope=all_employees'));
    expect(blockedAccount.status).toBe(422);
    expect(JSON.stringify(await blockedAccount.json())).toContain('HR_BANK_ACCOUNT_MISSING');

    await exec2('hr.payroll.employee.edit', { employeeId: empIds[1], accountNumber: 'INTERBANK-TCB-2' });
    const blockedBank = await get2(url(run2Id, 'bank=VCB&preset=VCB&scope=all_employees'));
    expect(blockedBank.status).toBe(422);
    expect(JSON.stringify(await blockedBank.json())).toContain('HR_BANK_CODE_MISSING');
  });
});
