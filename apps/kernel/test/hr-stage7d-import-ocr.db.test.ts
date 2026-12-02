// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7D HR DB & ludy-extract integration tests (#5381):
// 1. 2-step bulk employee CSV/XLSX import (template, deterministic preview validation, atomic commit, sealed PII, zero PII in audit_event)
// 2. Selectable-column export (CSV/XLSX) with RBAC + hr.payroll.run wage/ID column gating, le_scope isolation, and formula neutralization
// 3. PDPL-safe offline CCCD/BHXH OCR autofill via real @ludy/extract in memory (no persistence to disk/BlobStore/DB/audit, tainted draft, manual fallback)
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrBulkFileExportResult,
  HrBulkImportCommitResult,
  HrBulkImportPreviewResult,
  HrEmployee,
  HrEmployeeSummary,
  HrIdOcrAutofillResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  LocalDiskStore,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { registerRuntimeExtractClient } from '../src/hr-id-ocr.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Inspect an .xlsx ZIP entry via node:zlib without importing exceljs in apps/kernel tests.
function zipEntry(zip: Uint8Array, name: string): string | null {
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

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  return chunk;
}

function buildMinimalPngWithText(text: string): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const view = new DataView(ihdrData.buffer);
  view.setUint32(0, 48, false);
  view.setUint32(4, 48, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const enc = new TextEncoder();
  const key = enc.encode('Description');
  const val = enc.encode(text);
  const itxt = new Uint8Array(key.byteLength + 5 + val.byteLength);
  itxt.set(key, 0);
  itxt.set(val, key.byteLength + 5);
  const parts = [sig, pngChunk('IHDR', ihdrData), pngChunk('iTXt', itxt), pngChunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

suite('HR Stage 7D: Bulk Employee Import/Export and PDPL-Safe CCCD/BHXH OCR Autofill (#5381)', () => {
  const dbName = `ludy_test_hr7d_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let rtNoOcr: Runtime;
  let blobDir: string;
  let store: LocalDiskStore;

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://crove-extract.local',
    fetch: (async (input, init) =>
      Promise.resolve(
        extractApp.request(input instanceof Request ? input : new Request(input, init)),
      )) as typeof fetch,
  });

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const makePerson = (roleName: string) =>
      upsertIdentity(createDb(pool), {
        issuer: 'hr7d',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@hr7d.test`,
        name: `${roleName} ${tag}`,
      });
    const owner = await makePerson('owner');
    const admin = await makePerson('admin');
    const member = await makePerson('member');
    const viewer = await makePerson('viewer');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `HR Stage7D ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      ),
    );
    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });
    return {
      orgId,
      slug,
      owner,
      admin,
      member,
      viewer,
      memberEmail: `member-${tag}@hr7d.test`,
      viewerEmail: `viewer-${tag}@hr7d.test`,
      exec,
      query,
    };
  }

  function makeHttp(o: Awaited<ReturnType<typeof seedOrg>>, targetRuntime: Runtime = rt) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>([
      ...[o.owner, o.admin, o.member, o.viewer].map(
        (id) => [id, { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS }] as const,
      ),
      [
        'ext-user',
        {
          userId: o.admin,
          email: '',
          name: null,
          aal: 'aal1' as const,
          sessionId: '',
          mfaAt: null,
          extension: {
            tokenId: randomUUID(),
            orgId: o.orgId,
            userId: o.admin,
            scopes: ['meetings'] as const,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        },
      ],
    ]);

    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-hr-stage7d-012345',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: targetRuntime,
      store,
      authenticate: async (header) => {
        const token = String(header ?? '').replace(/^Bearer\s+/i, '');
        const user = users.get(token);
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool,
      aiEnabled: false,
    });

    const postRpc = async <T>(token: string, path: string, input: unknown) => {
      const res = await app.request(`/api/rpc/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-ludy-org': o.slug,
        },
        body: JSON.stringify({ json: input }),
      });
      const raw = (await res.json().catch(() => null)) as ({ json?: T } & Record<string, unknown>) | null;
      return {
        status: res.status,
        body: (raw && 'json' in raw ? raw.json : raw) as T & Record<string, unknown>,
      };
    };

    return { postRpc };
  }

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'ludy-hr7d-blobs-'));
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

    const registry = {
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    };

    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(registry);
    registerRuntimeExtractClient(rt, realExtractClient);

    rtNoOcr = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('validates bulk CSV/XLSX preview without mutation, commits atomically with sealed PII & zero audit PII, and neutralizes export formulas', async () => {
    const o = await seedOrg();
    const entities = await o.query<Array<{ id: string; name: string }>>(o.owner, 'kernel.legal_entity.list', {});
    const defaultEntityId = entities[0]!.id;
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh Đà Nẵng',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });
    const dept = await o.exec<{ departmentId: string }>(o.owner, 'hr.department.add', {
      legalEntityId: defaultEntityId,
      name: 'Kỹ thuật',
      code: 'TECH',
      payFunction: 'production',
    });

    // 1. Template download (.xlsx and .csv)
    const tplXlsx = await o.query<HrBulkFileExportResult>(o.admin, 'hr.employee.bulk_import.template', { format: 'xlsx' });
    expect(tplXlsx.fileName).toContain('.xlsx');
    const tplBuf = Buffer.from(tplXlsx.contentBase64, 'base64');
    const tplStrings = zipEntry(tplBuf, 'xl/sharedStrings.xml') ?? '';
    const tplSheet = zipEntry(tplBuf, 'xl/worksheets/sheet1.xml') ?? '';
    expect(`${tplStrings}\n${tplSheet}`).toContain('Họ và tên *');

    // 2. Preview catches invalid rows cleanly with 0 DB mutations
    const badCsv = [
      'Họ và tên *,Phòng ban,Email thành viên,Số CCCD/CMND,Loại hợp đồng *,Ngày hiệu lực *,Vùng lương,Lương cơ bản',
      `"Nguyễn Văn An",TECH,${o.memberEmail},079095000001,indefinite,2026-03-01,I,18000000`,
      `"Người Trùng CCCD",TECH,${o.viewerEmail},079095000001,fixed_term,bad-date,IX,not-money`,
    ].join('\n');

    const badPreview = await o.query<HrBulkImportPreviewResult>(o.admin, 'hr.employee.bulk_import.preview', {
      fileType: 'csv',
      defaultLegalEntityId: defaultEntityId,
      csvText: badCsv,
    });
    expect(badPreview.totalRows).toBe(2);
    expect(badPreview.validCount).toBe(1);
    expect(badPreview.errorCount).toBe(1);
    expect(badPreview.errors.some((e) => e.rowNumber === 3 && e.code === 'member_role_viewer')).toBe(true);
    expect(badPreview.errors.some((e) => e.rowNumber === 3 && e.code === 'duplicate_identity_in_batch')).toBe(true);
    expect(badPreview.errors.some((e) => e.rowNumber === 3 && e.code === 'invalid_effective_from')).toBe(true);
    expect(badPreview.errors.some((e) => e.rowNumber === 3 && e.code === 'invalid_region')).toBe(true);
    expect(badPreview.errors.some((e) => e.rowNumber === 3 && e.code === 'invalid_base_wage')).toBe(true);

    const beforeCommitCount = await o.query<HrEmployeeSummary[]>(o.owner, 'hr.payroll.employee.list', {});
    expect(beforeCommitCount).toHaveLength(0);

    // 2b. Preview via oRPC covers hourly / piece_rate / scheduledHoursPerDay, NUL address rejection, and output truncation on oversized cells (never 500)
    const { postRpc } = makeHttp(o, rt);
    const edgePreviewRes = await postRpc<HrBulkImportPreviewResult>(o.admin, 'hr/payroll/employees/bulkPreview', {
      fileType: 'xlsx',
      defaultLegalEntityId: defaultEntityId,
      rows: [
        {
          rowNumber: 2,
          displayName: 'Nhân viên theo giờ',
          contractType: 'none',
          effectiveFrom: '2026-03-01',
          payBasis: 'hourly',
          hourlyRate: '120000',
          scheduledHoursPerDay: '4.5',
        },
        {
          rowNumber: 3,
          displayName: 'Nhân viên khoán sản phẩm',
          contractType: 'fixed_term',
          effectiveFrom: '2026-03-01',
          payBasis: 'piece_rate',
          pieceRate: '35000',
          scheduledHoursPerDay: '8',
        },
        {
          rowNumber: 4,
          displayName: 'A'.repeat(260),
          legalEntity: 'X'.repeat(190),
          jobTitle: 'T'.repeat(190),
          address: '123\u0000Street',
          contractType: 'unknown_contract_type_exceeding_30_chars',
          effectiveFrom: 'invalid-effective-date-exceeding-20',
          payBasis: 'hourly',
          hourlyRate: '0',
          scheduledHoursPerDay: '25',
        },
      ],
    });
    expect(edgePreviewRes.status).toBe(200);
    expect(edgePreviewRes.body.validCount).toBe(2);
    expect(edgePreviewRes.body.errorCount).toBe(1);
    expect(edgePreviewRes.body.previewRows[2]?.displayName.length).toBe(200);
    expect(edgePreviewRes.body.errors.some((e) => e.rowNumber === 4 && e.field === 'address')).toBe(true);
    expect(edgePreviewRes.body.errors.some((e) => e.rowNumber === 4 && e.field === 'hourlyRate')).toBe(true);
    expect(edgePreviewRes.body.errors.some((e) => e.rowNumber === 4 && e.field === 'scheduledHoursPerDay')).toBe(true);

    // 3. Atomic commit rollback check: if row 2 fails inside commit (unknown department), row 1 is rolled back completely
    const validCsv = [
      'Họ và tên *,Pháp nhân,Phòng ban,Chức danh,Email thành viên,Ngày sinh,Số CCCD/CMND,Mã số thuế TNCN,Số sổ BHXH,Mã ngân hàng,Số tài khoản,Loại hợp đồng *,Ngày hiệu lực *,Vùng lương,Lương cơ bản',
      `"=Nguyễn Công Thức",,TECH,Kỹ sư phần mềm,${o.memberEmail},15/08/1995,079095000001,8000000001,7900000001,VCB,190000000001,indefinite,01/03/2026,I,20000000`,
      `"Trần Thị Bình","Chi nhánh Đà Nẵng",,Kế toán tổng hợp,,03/02/1994,001200123456,8000000002,7900000002,TCB,190000000002,fixed_term,01/04/2026,II,15000000`,
    ].join('\n');

    const goodPreview = await o.query<HrBulkImportPreviewResult>(o.admin, 'hr.employee.bulk_import.preview', {
      fileType: 'csv',
      defaultLegalEntityId: defaultEntityId,
      csvText: validCsv,
    });
    expect(goodPreview.errorCount).toBe(0);
    expect(goodPreview.validCount).toBe(2);
    expect(goodPreview.previewRows[0]?.identityMasked).toBe('********0001');

    // Tamper row 2's departmentId in commit input to verify transaction atomicity rolls back row 1
    await expect(
      o.exec(o.admin, 'hr.employee.bulk_import.commit', {
        rows: [
          goodPreview.commitRows[0]!,
          { ...goodPreview.commitRows[1]!, departmentId: randomUUID() },
        ],
      }),
    ).rejects.toThrow();

    const afterRollbackList = await o.query<HrEmployeeSummary[]>(o.owner, 'hr.payroll.employee.list', {});
    expect(afterRollbackList).toHaveLength(0);

    // 4. Member / viewer cannot preview or commit
    await expect(
      o.query(o.member, 'hr.employee.bulk_import.preview', {
        fileType: 'csv',
        defaultLegalEntityId: defaultEntityId,
        csvText: validCsv,
      }),
    ).rejects.toThrow();
    await expect(
      o.exec(o.member, 'hr.employee.bulk_import.commit', { rows: goodPreview.commitRows }),
    ).rejects.toThrow();

    // 5. Commit both rows atomically and verify sealed PII, linked member, and zero PII in audit_event
    const committed = await o.exec<HrBulkImportCommitResult>(o.admin, 'hr.employee.bulk_import.commit', {
      rows: goodPreview.commitRows,
    });
    expect(committed.importedCount).toBe(2);
    expect(committed.linkedMemberCount).toBe(1);
    expect(committed.employeeIds).toHaveLength(2);

    const emp1 = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', {
      employeeId: committed.employeeIds[0]!,
    });
    expect(emp1.displayName).toBe('=Nguyễn Công Thức');
    expect(emp1.departmentId).toBe(dept.departmentId);
    expect(emp1.linkedUserId).toBe(o.member);
    expect(emp1.identityNumber).toBe('079095000001');
    expect(emp1.accountNumber).toBe('190000000001');
    expect(emp1.taxCode).toBe('8000000001');
    expect(emp1.insuranceNumber).toBe('7900000001');

    const auditRows = await withAdmin((c) =>
      c.query<{ command: string; detail_text: string }>(
        `SELECT command, detail::text AS detail_text
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'hr.employee.bulk_import.commit' AND outcome = 'ok'`,
        [o.orgId],
      ),
    );
    expect(auditRows.rows).toHaveLength(1);
    const detailText = auditRows.rows[0]!.detail_text;
    expect(JSON.parse(detailText)).toMatchObject({ importedCount: 2, linkedMemberCount: 1 });
    expect(detailText).not.toContain('079095000001');
    expect(detailText).not.toContain('190000000001');
    expect(detailText).not.toContain('20000000');
    expect(detailText).not.toContain(o.memberEmail);
    expect(detailText).not.toContain('Nguyễn Công Thức');

    // 6. Selectable-column export neutralizes formula injection in CSV & XLSX
    const exportCsvRes = await o.query<HrBulkFileExportResult>(o.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      columns: ['displayName', 'baseWage', 'identityNumber', 'memberEmail'],
    });
    const exportCsvText = Buffer.from(exportCsvRes.contentBase64, 'base64').toString('utf8');
    expect(exportCsvText).toContain("'=Nguyễn Công Thức");
    expect(exportCsvText).toContain('079095000001');
    expect(exportCsvText).toContain(o.memberEmail);
    expect(exportCsvText).toContain('20000000');

    const exportXlsxRes = await o.query<HrBulkFileExportResult>(o.admin, 'hr.employee.bulk_export', {
      format: 'xlsx',
      columns: ['displayName', 'baseWage', 'identityNumber'],
    });
    const expBuf = Buffer.from(exportXlsxRes.contentBase64, 'base64');
    const expStrings = zipEntry(expBuf, 'xl/sharedStrings.xml') ?? '';
    const expSheet = zipEntry(expBuf, 'xl/worksheets/sheet1.xml') ?? '';
    expect(expSheet).not.toMatch(/<f[\s>]/);
    expect(`${expStrings}\n${expSheet}`).toMatch(/(?:'|&apos;)=Nguyễn Công Thức/);

    // 7. RBAC: member and viewer cannot export, read templates, or authorize admin OCR; owner succeeds
    await expect(
      o.query(o.member, 'hr.employee.bulk_export', { format: 'csv', columns: ['displayName', 'baseWage'] }),
    ).rejects.toThrow();
    await expect(
      o.query(o.viewer, 'hr.employee.bulk_export', { format: 'csv', columns: ['displayName'] }),
    ).rejects.toThrow();
    await expect(
      o.query(o.member, 'hr.employee.bulk_import.template', { format: 'xlsx' }),
    ).rejects.toThrow();
    await expect(
      o.query(o.member, 'hr.payroll.employee.ocr_authorize', {}),
    ).rejects.toThrow();

    const ownerExport = await o.query<HrBulkFileExportResult>(o.owner, 'hr.employee.bulk_export', {
      format: 'csv',
      columns: ['displayName', 'baseWage', 'identityNumber'],
    });
    expect(ownerExport.rowCount).toBe(2);

    // 8. Legal-entity filter & cross-org isolation
    const scopedExport = await o.query<HrBulkFileExportResult>(o.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      legalEntityId: branch.id,
      columns: ['displayName'],
    });
    expect(scopedExport.rowCount).toBe(1);
    const scopedText = Buffer.from(scopedExport.contentBase64, 'base64').toString('utf8');
    expect(scopedText).toContain('Trần Thị Bình');
    expect(scopedText).not.toContain('Nguyễn Công Thức');

    const otherOrg = await seedOrg();
    await expect(
      otherOrg.query(otherOrg.owner, 'hr.employee.bulk_export', {
        format: 'csv',
        legalEntityId: defaultEntityId,
        columns: ['displayName'],
      }),
    ).rejects.toThrow();
    const otherEmptyExport = await otherOrg.query<HrBulkFileExportResult>(otherOrg.owner, 'hr.employee.bulk_export', {
      format: 'csv',
      columns: ['displayName'],
    });
    expect(otherEmptyExport.rowCount).toBe(0);
    expect(otherEmptyExport.exportedCount).toBe(0);
    expect(otherEmptyExport.limit).toBe(5000);
    expect(otherEmptyExport.truncated).toBe(false);
  });

  it('signals truncated: true past 5,000 rows without leaking PII to audit_event and picks soonest upcoming future term (#5450)', async () => {
    // 1. Multi-future-term fallback vs active-term selection
    const futureOrg = await seedOrg();
    const futureEmp = await futureOrg.exec<{ employeeId: string }>(futureOrg.owner, 'hr.payroll.employee.add', {
      displayName: 'Ứng viên Tương Lai',
      employment: {
        effectiveFrom: '2099-03-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '14000000',
      },
    });
    await futureOrg.exec(futureOrg.owner, 'hr.payroll.employment.add', {
      employeeId: futureEmp.employeeId,
      effectiveFrom: '2099-06-01',
      contractType: 'fixed_term',
      termMonths: 12,
      region: 'II',
      baseWage: '18000000',
    });
    await futureOrg.exec(futureOrg.owner, 'hr.payroll.employment.add', {
      employeeId: futureEmp.employeeId,
      effectiveFrom: '2099-09-01',
      contractType: 'indefinite',
      region: 'III',
      baseWage: '22000000',
    });

    const activeEmp = await futureOrg.exec<{ employeeId: string }>(futureOrg.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhân viên Hiện Hữu',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '12000000',
      },
    });
    await futureOrg.exec(futureOrg.owner, 'hr.payroll.employment.add', {
      employeeId: activeEmp.employeeId,
      effectiveFrom: '2026-02-01',
      contractType: 'indefinite',
      region: 'II',
      baseWage: '16000000',
    });
    await futureOrg.exec(futureOrg.owner, 'hr.payroll.employment.add', {
      employeeId: activeEmp.employeeId,
      effectiveFrom: '2099-01-01',
      contractType: 'indefinite',
      region: 'III',
      baseWage: '25000000',
    });

    const futureExport = await futureOrg.query<HrBulkFileExportResult>(futureOrg.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      columns: ['displayName', 'hireDate', 'contractType', 'region', 'baseWage'],
    });
    expect(futureExport.rowCount).toBe(2);
    expect(futureExport.exportedCount).toBe(2);
    expect(futureExport.limit).toBe(5000);
    expect(futureExport.truncated).toBe(false);
    const futureCsv = Buffer.from(futureExport.contentBase64, 'base64').toString('utf8');
    expect(futureCsv).toContain('Ứng viên Tương Lai,2099-03-01,fixed_term,I,14000000');
    expect(futureCsv).not.toContain('18000000');
    expect(futureCsv).not.toContain('22000000');
    expect(futureCsv).toContain('Nhân viên Hiện Hữu,2026-02-01,indefinite,II,16000000');
    expect(futureCsv).not.toContain('25000000');

    // 2. 5,000-row cap boundary (`5000` -> `truncated: false`, `5001` -> `truncated: true`) via single bulk SQL seed
    const truncOrg = await seedOrg();
    const truncEntities = await truncOrg.query<Array<{ id: string }>>(truncOrg.owner, 'kernel.legal_entity.list', {});
    const truncDefaultEntityId = truncEntities[0]!.id;

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on)
         SELECT
           $1::uuid,
           ludy_kernel.uuid_v7(),
           $2::uuid,
           'NV Hàng Loạt ' || pg_catalog.lpad(g::text, 4, '0'),
           CASE WHEN g = 5001 THEN 'ended' ELSE 'active' END,
           CASE WHEN g = 5001 THEN DATE '2026-06-01' ELSE NULL END
         FROM pg_catalog.generate_series(1, 5001) AS g`,
        [truncOrg.orgId, truncDefaultEntityId],
      ),
    );

    const overCapExport = await truncOrg.query<HrBulkFileExportResult>(truncOrg.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      columns: ['displayName', 'status'],
    });
    expect(overCapExport.truncated).toBe(true);
    expect(overCapExport.limit).toBe(5000);
    expect(overCapExport.exportedCount).toBe(5000);
    expect(overCapExport.rowCount).toBe(5000);
    const overCapCsv = Buffer.from(overCapExport.contentBase64, 'base64').toString('utf8');
    expect(overCapCsv).toContain('NV Hàng Loạt 0001,active');
    expect(overCapCsv).toContain('NV Hàng Loạt 5000,active');
    expect(overCapCsv).not.toContain('NV Hàng Loạt 5001');

    const exactCapExport = await truncOrg.query<HrBulkFileExportResult>(truncOrg.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      status: 'active',
      columns: ['displayName'],
    });
    expect(exactCapExport.truncated).toBe(false);
    expect(exactCapExport.limit).toBe(5000);
    expect(exactCapExport.exportedCount).toBe(5000);
    expect(exactCapExport.rowCount).toBe(5000);

    const endedSliceExport = await truncOrg.query<HrBulkFileExportResult>(truncOrg.admin, 'hr.employee.bulk_export', {
      format: 'csv',
      status: 'ended',
      columns: ['displayName'],
    });
    expect(endedSliceExport.truncated).toBe(false);
    expect(endedSliceExport.exportedCount).toBe(1);
    expect(Buffer.from(endedSliceExport.contentBase64, 'base64').toString('utf8')).toContain('NV Hàng Loạt 5001');

    // Verify sensitive-read audit_event details record non-PII metadata and zero employee PII
    const exportAuditRows = await withAdmin((c) =>
      c.query<{ detail_text: string }>(
        `SELECT detail::text AS detail_text
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'hr.employee.bulk_export' AND outcome = 'ok'
         ORDER BY occurred_at ASC, id ASC`,
        [truncOrg.orgId],
      ),
    );
    expect(exportAuditRows.rows).toHaveLength(3);
    expect(JSON.parse(exportAuditRows.rows[0]!.detail_text)).toMatchObject({
      format: 'csv',
      status: 'all',
      row_cap: 'cap_5000',
      includes_sensitive: 'false',
      read: 'sensitive',
      stage: 'before_read',
    });
    expect(JSON.parse(exportAuditRows.rows[1]!.detail_text)).toMatchObject({
      format: 'csv',
      status: 'active',
      row_cap: 'cap_5000',
      includes_sensitive: 'false',
    });
    for (const row of exportAuditRows.rows) {
      expect(row.detail_text).not.toContain('NV Hàng Loạt');
    }
  });

  it('extracts tainted CCCD/BHXH drafts in memory via ludy-extract with zero persistence and falls back cleanly when OCR is off', async () => {
    const o = await seedOrg();
    const { postRpc } = makeHttp(o, rt);

    // Link member to an active employee so hr.self.onboarding.ocrAutofill succeeds
    const emp = await o.exec<{ employeeId: string }>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Thành viên Onboarding',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '10000000' },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: emp.employeeId,
      userId: o.member,
    });

    // Self-service OCR with real PNG CCCD text via ludy-extract
    const pngBytes = buildMinimalPngWithText(
      [
        'CĂN CƯỚC CÔNG DÂN',
        'Số: 079094000004',
        'Họ và tên: Phạm Minh Khôi',
        'Ngày sinh: 12/09/1994',
        'Nơi thường trú: 88 Hai Bà Trưng, Quận 1, TP.HCM',
      ].join('\n'),
    );
    const blobsBefore = readdirSync(blobDir, { recursive: true });
    const selfRes = await postRpc<HrIdOcrAutofillResult>(o.member, 'hr/self/onboarding/ocrAutofill', {
      mimeType: 'image/png',
      fileBase64: Buffer.from(pngBytes).toString('base64'),
    });
    expect(selfRes.status).toBe(200);
    expect(selfRes.body).toEqual({
      available: true,
      reason: 'ok',
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
      draft: {
        documentKind: 'cccd',
        format: 'png',
        displayName: 'Phạm Minh Khôi',
        idNumber: '079094000004',
        birthDate: '1994-09-12',
        address: '88 Hai Bà Trưng, Quận 1, TP.HCM',
        socialInsuranceNo: null,
        textDetected: true,
        extractedChars: expect.any(Number),
        detectedFieldCount: 4,
        tainted: true,
        draftKind: 'proposal',
        autoSaved: false,
        autonomousDecision: 'none',
      },
    });

    // Verify ZERO raw image persistence anywhere: BlobStore untouched, employee record untouched, onboarding table empty, audit has zero PII
    const blobsAfter = readdirSync(blobDir, { recursive: true });
    expect(blobsAfter).toEqual(blobsBefore);

    const empAfterOcr = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', {
      employeeId: emp.employeeId,
    });
    expect(empAfterOcr.displayName).toBe('Thành viên Onboarding');
    expect(empAfterOcr.identityNumber).toBeNull();

    const onboardingRows = await withAdmin((c) =>
      c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_hr.onboarding_submission WHERE org_id = $1`, [o.orgId]),
    );
    expect(onboardingRows.rows[0]?.n).toBe('0');

    const auditOcrRows = await withAdmin((c) =>
      c.query<{ detail_text: string }>(
        `SELECT detail::text AS detail_text
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'hr.self.onboarding.ocr_audit'`,
        [o.orgId],
      ),
    );
    expect(auditOcrRows.rows).toHaveLength(1);
    expect(auditOcrRows.rows[0]!.detail_text).not.toContain('079094000004');
    expect(auditOcrRows.rows[0]!.detail_text).not.toContain('Phạm Minh Khôi');
    expect(auditOcrRows.rows[0]!.detail_text).not.toContain('Hai Bà Trưng');

    // Admin OCR with PDF BHXH payload
    const pdfBytes = buildMinimalPdf([
      'BAO HIEM XA HOI VIET NAM',
      'Ma so BHXH: 7900000009',
      'Ho va ten: Do Thu Ha',
      'Ngay sinh: 05/05/1993',
    ]);
    const adminRes = await postRpc<HrIdOcrAutofillResult>(o.admin, 'hr/payroll/employees/ocrAutofill', {
      mimeType: 'application/pdf',
      fileBase64: Buffer.from(pdfBytes).toString('base64'),
    });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.available).toBe(true);
    expect(adminRes.body.draft?.documentKind).toBe('bhxh');
    expect(adminRes.body.draft?.socialInsuranceNo).toBe('7900000009');
    expect(adminRes.body.draft?.autoSaved).toBe(false);

    // RBAC: member, viewer, and extension tokens cannot call admin OCR; viewer/extension cannot call self OCR
    const memberAdminAttempt = await postRpc(o.member, 'hr/payroll/employees/ocrAutofill', {
      mimeType: 'image/png',
      fileBase64: Buffer.from(pngBytes).toString('base64'),
    });
    expect(memberAdminAttempt.status).toBe(403);

    const extSelfAttempt = await postRpc('ext-user', 'hr/self/onboarding/ocrAutofill', {
      mimeType: 'image/png',
      fileBase64: Buffer.from(pngBytes).toString('base64'),
    });
    expect(extSelfAttempt.status).toBe(403);

    // Manual fallback when OCR service / EXTRACT_URL is disabled
    const noOcrHttp = makeHttp(o, rtNoOcr);
    const fallbackRes = await noOcrHttp.postRpc<HrIdOcrAutofillResult>(o.member, 'hr/self/onboarding/ocrAutofill', {
      mimeType: 'image/png',
      fileBase64: Buffer.from(pngBytes).toString('base64'),
    });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body).toEqual({
      available: false,
      reason: 'ocr_unavailable',
      draft: null,
      persistedRawImage: false,
      tainted: true,
      autoSaved: false,
    });
  });
});
