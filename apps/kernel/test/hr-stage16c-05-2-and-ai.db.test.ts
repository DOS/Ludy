// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16C PostgreSQL 17 DB integration tests (#7408, S16-3):
// 1. 05-2/BK-QTT-TNCN (`qtt_05_2`) aggregation from ludy_hr.contractor + ludy_hr.contractor_payout (approved/paid only, draft/void excluded),
//    legal-entity isolation, MFA-gated SubjectVault decryption (national_id & tax_code only, never bank_account, never erased),
//    formula-injection-safe XLSX export + audit row counts only.
// 2. Metered & pseudonymized Ly coworker (`hr.contractor_payout_check` / `hr.contractor.ai_check`) AI-off fallback + metered AI-on check
//    with C1..Cn aliases, zero PII/VND leaks, and RBAC 403 for member/viewer.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { metered, summarizeContractorCompliance } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrContractorAiCheckResult,
  HrContractorWriteResult,
  HrDeclarationDocument,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrContractorAiSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import {
  checkHrContractorsWithLy,
  hrContractorAi,
  type HrContractorAiPorts,
} from '../src/hr-contractor-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

suite('HR Stage 16C 05-2/BK-QTT-TNCN export & Ly contractor AI check (#7408 S16-3)', () => {
  const dbName = `ludy_test_hr16c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const store = new MemoryStore();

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
      upsertIdentity(db, {
        issuer: 'hr16c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr16c.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 16C');
    const admin = await person('admin', 'Quan Tri Nhan Su 16C');
    const member = await person('member', 'Nhan Vien 16C');
    const viewer = await person('viewer', 'Nguoi Xem 16C');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Cty Stage 16C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });

    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    return { orgId, slug, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw' });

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
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('aggregates 05-2/BK-QTT-TNCN with MFA SubjectVault decryption, legal-entity isolation, safe XLSX, and runs Ly compliance check', async () => {
    const o = await setupOrg();

    const entities = await o.query<{ id: string; isDefault: boolean }[]>(o.owner, 'kernel.legal_entity.list', {});
    const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]!.id;
    const secondEntity = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Ha Noi 16C',
      kind: 'branch',
      taxCode: null,
      parentId: defaultEntityId,
    });

    // 1. Create contractors across default entity and second entity:
    // - C1: resident with CCCD, MST, bank account + 08/CK-TNCN commitment
    // - C2: resident with formula-like name '=HYPERLINK("http://evil.test","x")', NO MST/CCCD, over-2M payout w/o 08/CK-TNCN + split-payment warning
    // - C3: non-resident with CCCD only, 20% withholding payout
    // - C4: second legal entity contractor (must be isolated from default entity export)
    const c1 = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      legalEntityId: defaultEntityId,
      displayName: 'Nguyễn Thị CTV Một',
      residencyStatus: 'resident',
      nationalId: '079092000111',
      taxCode: '8234567111',
      bankCode: 'VCB',
      bankAccount: '007100999111',
    });
    const cmt1 = await o.exec<{ commitmentId: string }>(o.admin, 'hr.contractor.commitment.save', {
      contractorId: c1.contractorId,
      taxYear: 2026,
      signedOn: '2026-01-10',
      estimatedAnnualIncomeBelowThreshold: true,
    });

    const c2 = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      legalEntityId: defaultEntityId,
      displayName: '=HYPERLINK("http://evil.test","CTV Hai")',
      residencyStatus: 'resident',
    });

    const c3 = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      legalEntityId: defaultEntityId,
      displayName: 'Alex Non Resident',
      residencyStatus: 'non_resident',
      nationalId: 'P99887766',
    });

    const c4 = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      legalEntityId: secondEntity.id,
      displayName: 'CTV Chi Nhánh Khác',
      residencyStatus: 'resident',
      taxCode: '8234567444',
    });

    // Seed contractor_payout rows via adminPool (S16-2 payout commands merge in parallel; S16-1 schema is already live).
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout (
         org_id, legal_entity_id, contractor_id, payout_month, payout_date, description,
         gross_amount, pit_rate, pit_amount, net_amount, exemption_commitment_id, split_payment_warning, status
       ) VALUES
       ($1, $2, $3, '2026-03', '2026-03-15', 'Thiết kế banner', 3000000, 0, 0, 3000000, $7, false, 'paid'),
       ($1, $2, $3, '2026-04', '2026-04-15', 'Nháp không đưa vào bảng kê', 2500000, 0, 0, 2500000, $7, false, 'draft'),
       ($1, $2, $4, '2026-05', '2026-05-10', 'Chi trả lần 1', 1500000, 0, 0, 1500000, NULL, true, 'approved'),
       ($1, $2, $4, '2026-05', '2026-05-25', 'Chi trả lần 2 vượt 2M', 2500000, 0.1, 250000, 2250000, NULL, true, 'paid'),
       ($1, $2, $4, '2026-06', '2026-06-20', 'Chi trả nháp chưa khấu trừ vượt 2M', 4000000, 0, 0, 4000000, NULL, false, 'draft'),
       ($1, $2, $4, '2026-07', '2026-07-05', 'Khoản đã hủy không tính', 5000000, 0.1, 500000, 4500000, NULL, false, 'void'),
       ($1, $2, $5, '2026-08', '2026-08-18', 'Tư vấn chuyên gia', 10000000, 0.2, 2000000, 8000000, NULL, false, 'paid'),
       ($1, $6, $8, '2026-09', '2026-09-10', 'Chi trả chi nhánh Hà Nội', 6000000, 0.1, 600000, 5400000, NULL, false, 'paid')`,
      [o.orgId, defaultEntityId, c1.contractorId, c2.contractorId, c3.contractorId, secondEntity.id, cmt1.commitmentId, c4.contractorId],
    );

    // 2. Step-up MFA required for 05-2/BK-QTT-TNCN query.
    await expect(
      o.query(o.owner, 'hr.payroll.declaration.get', { kind: 'qtt_05_2', period: '2026' }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // Non-managers cannot read 05-2 declaration.
    await expect(
      o.query(o.member, 'hr.payroll.declaration.get', { kind: 'qtt_05_2', period: '2026' }, asMfa(o.member)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Spy on SubjectVault.open to confirm ONLY national_id & tax_code are opened (never bank_account!).
    const openedPlaces: string[] = [];
    const realOpen = subjectVault.open.bind(subjectVault);
    const spy = vi.spyOn(subjectVault, 'open').mockImplementation((dataKey, orgId, subjectId, place, packed) => {
      openedPlaces.push(place);
      return realOpen(dataKey, orgId, subjectId, place, packed);
    });

    let doc: HrDeclarationDocument;
    try {
      doc = await o.query<HrDeclarationDocument>(
        o.owner,
        'hr.payroll.declaration.get',
        { kind: 'qtt_05_2', period: '2026', legalEntityId: defaultEntityId },
        asMfa(o.owner),
      );
    } finally {
      spy.mockRestore();
    }

    expect(openedPlaces).not.toContain('ludy_hr.contractor.bank_account_sealed');
    expect(openedPlaces.sort()).toEqual([
      'ludy_hr.contractor.national_id_sealed',
      'ludy_hr.contractor.national_id_sealed',
      'ludy_hr.contractor.tax_code_sealed',
    ]);

    expect(doc.kind).toBe('qtt_05_2');
    expect(doc.layout.version).toBe('ludy-hr-05-2-qtt/1');
    expect(doc.draft).toContain('BẢN NHÁP');
    expect(doc.sheets).toHaveLength(2);

    const detailRows = doc.sheets[1]!.rows;
    expect(detailRows).toHaveLength(3); // c4 in secondEntity excluded!
    expect(detailRows.map((r) => r.name)).not.toContain('CTV Chi Nhánh Khác');

    const c1Row = detailRows.find((r) => r.name === 'Nguyễn Thị CTV Một')!;
    expect(c1Row.taxCode).toBe('8234567111');
    expect(c1Row.identityNumber).toBe('079092000111');
    expect(c1Row.gross).toBe('3000000.00'); // draft 2.5M excluded
    expect(c1Row.pit).toBe('0.00');
    expect(c1Row.commitment08).toContain('2026');

    const c2Row = detailRows.find((r) => r.name === '=HYPERLINK("http://evil.test","CTV Hai")')!;
    expect(c2Row.gross).toBe('4000000.00'); // 1.5M + 2.5M approved/paid; 4M draft + 5M void excluded
    expect(c2Row.withheldBase).toBe('2500000.00');
    expect(c2Row.pit).toBe('250000.00');
    expect(c2Row.note).toContain('tách chi trả');

    const c3Row = detailRows.find((r) => r.name === 'Alex Non Resident')!;
    expect(c3Row.residency).toBe('Không cư trú');
    expect(c3Row.identityNumber).toBe('P99887766');
    expect(c3Row.gross).toBe('10000000.00');
    expect(c3Row.pit).toBe('2000000.00');

    expect(doc.sheets[1]!.totals).toMatchObject({
      name: 'Cộng',
      payoutCount: '4',
      gross: '17000000.00',
      withheldBase: '12500000.00',
      pit: '2250000.00',
      net: '14750000.00',
    });

    // Second entity sees ONLY c4.
    const doc2 = await o.query<HrDeclarationDocument>(
      o.owner,
      'hr.payroll.declaration.get',
      { kind: 'qtt_05_2', period: '2026', legalEntityId: secondEntity.id },
      asMfa(o.owner),
    );
    expect(doc2.sheets[1]!.rows).toHaveLength(1);
    expect(doc2.sheets[1]!.rows[0]!.name).toBe('CTV Chi Nhánh Khác');
    expect(doc2.sheets[1]!.rows[0]!.gross).toBe('6000000.00');

    // 3. HTTP export route /api/payroll-export/qtt_05_2.xlsx produces valid formula-safe XLSX & records audit row.
    const nowS = Math.floor(Date.now() / 1000);
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-stage16c-7408',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store,
      authenticate: async (header): Promise<AuthUser> => {
        const token = String(header ?? '').replace('Bearer ', '');
        if (token === 'owner-mfa') {
          return { userId: o.owner, email: '', name: null, aal: 'aal2', sessionId: randomUUID(), mfaAt: nowS };
        }
        throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
      },
      pool: appPool,
      aiEnabled: false,
    });

    const xlsxRes = await app.request(
      `/api/payroll-export/qtt_05_2.xlsx?period=2026&legalEntityId=${defaultEntityId}`,
      { headers: { authorization: 'Bearer owner-mfa', 'x-ludy-org': o.slug } },
    );
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get('cache-control')).toBe('private, no-store');
    const xlsxBytes = new Uint8Array(await xlsxRes.arrayBuffer());
    expect(String.fromCharCode(xlsxBytes[0]!, xlsxBytes[1]!)).toBe('PK');

    const sheet2Xml = zipEntry(xlsxBytes, 'xl/worksheets/sheet2.xml') ?? '';
    expect(sheet2Xml).not.toContain('<f>');
    expect(sheet2Xml).toContain('BẢN NHÁP');
    expect(sheet2Xml).toContain('=HYPERLINK(');

    // 4. Ly AI coworker `hr.contractor_payout_check` / `hr.contractor.ai_check`:
    await expect(
      o.query(o.member, 'hr.contractor.ai_check_source', { taxYear: 2026 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const ports: HrContractorAiPorts = {
      readSource: (ask) => o.query<HrContractorAiSource>(o.owner, 'hr.contractor.ai_check_source', ask),
      recordAudit: (auditInput) => o.exec(o.owner, 'hr.contractor.ai_check', auditInput),
      isAiStopped: async () => false,
    };

    const source = await ports.readSource({ taxYear: 2026, legalEntityId: defaultEntityId, language: 'vi' });
    expect(source.counts.totalContractors).toBe(3);
    expect(source.counts.missingTaxCodeCount).toBe(2); // C2 and C3
    expect(source.counts.missingNationalIdCount).toBe(1); // C2
    expect(source.counts.draftPayoutCount).toBe(2); // C1's 2.5M draft + C2's 4M draft
    expect(source.counts.over2MTaxableWithoutExemptionCount).toBe(0); // draft 4M payout is NOT flagged as a withholding gap
    expect(source.counts.nonResidentZeroPitCount).toBe(0);
    expect(source.counts.monthlySplitWarningCount).toBe(1); // C2's May split
    expect(source.counts.totalMatchingContractors).toBe(3);
    expect(source.counts.truncated).toBe(false);
    // Flagged contractors are prioritized ahead of unflagged ones when assigning C1..Cn aliases.
    expect(source.contractors[0]!.hasMonthlySplitWarning).toBe(true);
    expect(source.contractors[2]!.displayName).toBe('Nguyễn Thị CTV Một');
    expect(source.forbiddenNames).toContain('Nguyễn Thị CTV Một');
    expect(source.forbiddenNames).toContain('3000000');
    expect(source.forbiddenNames).toContain('10000000');

    // AI-off deterministic fallback
    const offResult: HrContractorAiCheckResult = await checkHrContractorsWithLy(
      hrContractorAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { taxYear: 2026, legalEntityId: defaultEntityId, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(offResult.status).toBe('off');
    expect(offResult.tainted).toBe(true);
    expect(offResult.summary).toContain('2026');
    expect(offResult.highlights.length).toBeGreaterThan(0);

    // Metered AI-on check: verify zero PII or VND amounts reach prompt
    let capturedPrompt = '';
    const onResult: HrContractorAiCheckResult = await checkHrContractorsWithLy(
      hrContractorAi(
        {
          hrContractorPayoutCheck: async (promptInput, opts) =>
            summarizeContractorCompliance(promptInput, {
              ...opts,
              generate: async ({ prompt }) =>
                metered('hr.contractor_payout_check', async () => {
                  capturedPrompt = prompt;
                  return {
                    output: {
                      summary: 'Năm 2026 có 3 CTV với 2 thiếu MST và 1 cảnh báo tách chi trả trong tháng.',
                      highlights: ['C2 có cảnh báo tách chi trả và thiếu MST.'],
                    },
                    usage: { inputTokens: 80, outputTokens: 35 },
                  };
                }),
            }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { taxYear: 2026, legalEntityId: defaultEntityId, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(onResult.status).toBe('used');
    expect(capturedPrompt).toContain('C1 | residency=');
    expect(capturedPrompt).not.toContain('Nguyễn Thị CTV Một');
    expect(capturedPrompt).not.toContain('079092000111');
    expect(capturedPrompt).not.toContain('8234567111');
    expect(capturedPrompt).not.toContain('007100999111');
    expect(capturedPrompt).not.toContain('3000000');
    expect(capturedPrompt).not.toContain('10000000');

    // Audit rows contain counts/status only, never PII or amounts.
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'hr.contractor.ai_check'
        ORDER BY id`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBe(2);
    for (const row of auditRows.rows) {
      expect(row.detail).not.toContain('Nguyễn Thị CTV Một');
      expect(row.detail).not.toContain('3000000');
      expect(row.detail).toContain('totalContractors');
    }

    // 5. Verify partial under-withholding checks for both resident >=2M (<10%) and non-resident (<20%)
    // on secondEntity (keeps defaultEntity 05-2 assertions untouched), plus flagged-first sorting.
    const c5NonResPartial = await o.exec<HrContractorWriteResult>(o.admin, 'hr.contractor.create', {
      legalEntityId: secondEntity.id,
      displayName: 'NonRes Partial PIT',
      residencyStatus: 'non_resident',
      nationalId: 'P11223344',
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout (
         org_id, legal_entity_id, contractor_id, payout_month, payout_date, description,
         gross_amount, pit_rate, pit_amount, net_amount, exemption_commitment_id, split_payment_warning, status
       ) VALUES
       ($1, $2, $3, '2026-10', '2026-10-10', 'Khau tru thieu 10% cu tru', 5000000, 0.1, 100000, 4900000, NULL, false, 'paid'),
       ($1, $2, $3, '2026-11', '2026-11-05', 'Nhap tach nho 1', 1200000, 0, 0, 1200000, NULL, true, 'draft'),
       ($1, $2, $3, '2026-11', '2026-11-15', 'Nhap tach nho 2', 1200000, 0, 0, 1200000, NULL, true, 'draft'),
       ($1, $2, $4, '2026-10', '2026-10-12', 'Khau tru thieu 20% khong cu tru', 10000000, 0.2, 500000, 9500000, NULL, false, 'approved')`,
      [o.orgId, secondEntity.id, c4.contractorId, c5NonResPartial.contractorId],
    );

    const secondEntitySource = await ports.readSource({
      taxYear: 2026,
      legalEntityId: secondEntity.id,
      language: 'vi',
    });
    expect(secondEntitySource.counts.totalContractors).toBe(2);
    expect(secondEntitySource.counts.totalMatchingContractors).toBe(2);
    expect(secondEntitySource.counts.truncated).toBe(false);
    expect(secondEntitySource.counts.over2MTaxableWithoutExemptionCount).toBe(1); // c4 partial 100k on 5M
    expect(secondEntitySource.counts.nonResidentZeroPitCount).toBe(1); // c5 partial 500k on 10M even though pit_rate=0.2
    expect(secondEntitySource.counts.monthlySplitWarningCount).toBe(0); // draft payouts must NOT trigger split-payment warning
    expect(secondEntitySource.counts.draftPayoutCount).toBe(2);
  });
});
