// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Wave 39-4a VNACCS customs parser, live TK 33312 tie-out,
// #13707 no_data semantics, tenant/entity/period isolation, and zero auto-posting (Refs #13836).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { CustomsParseOut, CustomsReconcileOut, CustomsStageProposalOut } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-customs-33312-0123456789';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;

suite('VNACCS customs & TK 33312 tie-out (#13836)', () => {
  const dbName = `ludy_test_customs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const owner: Account = { subject: randomUUID(), email: 'owner@customs.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@customs.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let otherOrg = { slug: '', orgId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 4 });
    const db: Db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Cong ty Hai quan Test', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Cong ty Khac', idempotencyKey: randomUUID() }, null);
    expect(other.status).toBe(200);
    otherOrg = { slug: String(other.body?.slug), orgId: String(other.body?.orgId) };
  });

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns no_data for an empty org (#13707) and never fabricates passed status', async () => {
    const token = await tokenFor(owner);
    const res = await rpc('financeCustoms/reconcile', token, { period: '2026-09', declarations: [] });
    expect(res.status).toBe(200);
    const out = res.body as CustomsReconcileOut;
    expect(out.hasData).toBe(false);
    expect(out.status).toBe('no_data');
    expect(out.passed).toBe(false);
    expect(out.vat01GtgtSummary.ct23aComputed).toBe('0');
    expect(out.vat01GtgtSummary.ct24aComputed).toBe('0');
  });

  it('parses XML upload, reconciles against empty ledger, and stages unposted draft proposal with zero ledger writes', async () => {
    const token = await tokenFor(owner);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <VNACCS>
        <ToKhai>
          <SoToKhai>105008887770</SoToKhai>
          <MaLoaiHinh>A11</MaLoaiHinh>
          <NgayThongQuan>2026-09-18</NgayThongQuan>
          <LoaiTien>VND</LoaiTien>
          <TongTriGiaTinhThue>100000000</TongTriGiaTinhThue>
          <TongThueNK>5000000</TongThueNK>
          <TongThueGTGT>10500000</TongThueGTGT>
        </ToKhai>
      </VNACCS>`;

    const parsedRes = await rpc('financeCustoms/parse', token, {
      period: '2026-09',
      file: {
        filename: 'vnaccs-2026-09.xml',
        contentBase64: Buffer.from(xml, 'utf8').toString('base64'),
      },
    });
    expect(parsedRes.status).toBe(200);
    const parsed = parsedRes.body as CustomsParseOut;
    expect(parsed.declarations).toHaveLength(1);
    expect(parsed.totals.importVatVnd).toBe('10500000');

    // Cross-tenant isolation: outsider cannot reconcile owner's declarations
    const outsiderToken = await tokenFor(outsider);
    const crossRes = await rpc(
      'financeCustoms/reconcile',
      outsiderToken,
      { period: '2026-09', declarations: parsed.declarations },
      otherOrg.slug,
    );
    expect(crossRes.status).toBe(403);

    // Owner stages a draft journal proposal; journal_entry count MUST remain 0 (zero auto-posting)
    const stageRes = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_accrual',
      entryDate: '2026-09-30',
      declarations: parsed.declarations,
    });
    expect(stageRes.status).toBe(200);
    const staged = stageRes.body as CustomsStageProposalOut;
    expect(staged.status).toBe('pending');
    expect(staged.total).toBe('10500000');

    const ledgerCount = await admin(async (c) => {
      const r = await c.query(`SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [org.orgId]);
      return r.rows[0]?.cnt as number;
    });
    expect(ledgerCount).toBe(0);

    // Duplicate staging request is rejected with 409 DUPLICATE_CUSTOMS_PROPOSAL (including overlapping quarter 2026-Q3)
    const dupStageRes = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_accrual',
      entryDate: '2026-09-30',
      declarations: parsed.declarations,
    });
    expect(dupStageRes.status).toBe(409);

    const overlapQuarterRes = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-Q3',
      draftKind: 'import_vat_accrual',
      entryDate: '2026-09-30',
      declarations: parsed.declarations.map((d) => ({ ...d, period: '2026-Q3' })),
    });
    expect(overlapQuarterRes.status).toBe(409);

    // Reconcile reports missing GNT 1702 & missing ledger activity, and excludes domestic GNT 1701
    const recRes = await rpc('financeCustoms/reconcile', token, {
      period: '2026-09',
      declarations: parsed.declarations,
      gntReceipts: [
        {
          id: 'gnt-dom',
          orgId: org.orgId,
          legalEntityId: parsed.legalEntityId,
          period: '2026-09',
          receiptNo: 'GNT-DOM-01',
          paymentDate: '2026-09-25',
          taxType: 'VAT',
          budgetSubCode: '1701',
          amount: '9999999',
        },
      ],
    });
    expect(recRes.status).toBe(200);
    const rec = recRes.body as CustomsReconcileOut;
    expect(rec.totals.excludedDomesticGntCount).toBe(1);
    expect(rec.sourcesPresent.gntReceipts).toBe(false);
    expect(rec.vat01GtgtSummary.ct23aComputed).toBe('105000000');
    expect(rec.vat01GtgtSummary.ct24aComputed).toBe('10500000');
    expect(rec.vat01GtgtSummary.ct24aBasis).toBe('declarations_only');

    // Set entity tax code and verify xmlPreview populates [23a]/[24a] auto-defaults and respects override
    expect((await rpc('org/setTaxCode', await tokenFor(owner, { mfa: true }), { taxCode: '0101234564' })).status).toBe(200);
    const xmlAuto = await rpc('financeCustoms/xmlPreview', token, {
      period: '2026-09',
      declarations: parsed.declarations,
    });
    expect(xmlAuto.status).toBe(200);
    expect(xmlAuto.body.ct23a).toBe('105000000');
    expect(xmlAuto.body.ct24a).toBe('10500000');
    expect(xmlAuto.body.ct23aSource).toBe('customs');
    expect(xmlAuto.body.xml).toContain('<ct23a>105000000</ct23a>');
    expect(xmlAuto.body.xml).toContain('<ct24a>10500000</ct24a>');

    const xmlOverride = await rpc('financeCustoms/xmlPreview', token, {
      period: '2026-09',
      declarations: parsed.declarations,
      importedGoodsVat: '8000000',
    });
    expect(xmlOverride.status).toBe(200);
    expect(xmlOverride.body.ct24a).toBe('8000000');
    expect(xmlOverride.body.ct24aSource).toBe('edited');
    expect(xmlOverride.body.xml).toContain('<ct24a>8000000</ct24a>');

    // Stage GNT 1702 payments across TWO payment dates alongside the pending accrual proposal,
    // verify mismatched date fails with 422, duplicate same-date fails with 409, and approving
    // accrual (Cr 33312) plus BOTH dated payments (Dr 33312) succeeds without false staleness.
    const mfaToken = await tokenFor(owner, { mfa: true });
    const gntDay1 = {
      id: 'gnt-1702-a',
      orgId: org.orgId,
      legalEntityId: parsed.legalEntityId,
      period: '2026-09',
      receiptNo: 'GNT-1702-A',
      paymentDate: '2026-09-19',
      taxType: 'VAT' as const,
      budgetSubCode: '1702',
      amount: '5000000',
    };
    const gntDay2 = {
      id: 'gnt-1702-b',
      orgId: org.orgId,
      legalEntityId: parsed.legalEntityId,
      period: '2026-09',
      receiptNo: 'GNT-1702-B',
      paymentDate: '2026-09-20',
      taxType: 'VAT' as const,
      budgetSubCode: '1702',
      amount: '5500000',
    };
    const wrongDateStage = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_payment',
      entryDate: '2026-09-30',
      declarations: parsed.declarations,
      gntReceipts: [gntDay1, gntDay2],
    });
    expect(wrongDateStage.status).toBe(422);

    const payStage1 = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_payment',
      entryDate: '2026-09-19',
      declarations: parsed.declarations,
      gntReceipts: [gntDay1, gntDay2],
    });
    expect(payStage1.status).toBe(200);
    expect(payStage1.body.total).toBe('5000000');
    expect(payStage1.body.description).toContain('[CUSTOMS:GNT1702:2026-09:2026-09-19]');

    const dupDay1 = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_payment',
      entryDate: '2026-09-19',
      declarations: parsed.declarations,
      gntReceipts: [gntDay1, gntDay2],
    });
    expect(dupDay1.status).toBe(409);

    const payStage2 = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-09',
      draftKind: 'import_vat_payment',
      entryDate: '2026-09-20',
      declarations: parsed.declarations,
      gntReceipts: [gntDay1, gntDay2],
    });
    expect(payStage2.status).toBe(200);
    expect(payStage2.body.total).toBe('5500000');
    expect(payStage2.body.description).toContain('[CUSTOMS:GNT1702:2026-09:2026-09-20]');

    const approveAccrual = await rpc('inbox/approve', mfaToken, {
      id: staged.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(approveAccrual.status).toBe(200);

    const approvePayment1 = await rpc('inbox/approve', mfaToken, {
      id: payStage1.body.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(approvePayment1.status).toBe(200);

    const approvePayment2 = await rpc('inbox/approve', mfaToken, {
      id: payStage2.body.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(approvePayment2.status).toBe(200);

    // For a fresh period (2026-10), stage an accrual, post a manual same-side Cr 33312 entry,
    // and verify approving the stale proposal is refused with 409 STALE_CUSTOMS_PROPOSAL.
    const octXml = xml.replace('105008887770', '105008887771').replace('2026-09-18', '2026-10-12');
    const octParsed = await rpc('financeCustoms/parse', token, {
      period: '2026-10',
      file: {
        filename: 'vnaccs-2026-10.xml',
        contentBase64: Buffer.from(octXml, 'utf8').toString('base64'),
      },
    });
    expect(octParsed.status).toBe(200);
    const octStage = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-10',
      draftKind: 'import_vat_accrual',
      entryDate: '2026-10-31',
      declarations: octParsed.body.declarations,
    });
    expect(octStage.status).toBe(200);

    const manualReq = await rpc('inbox/request', token, {
      command: 'finance.journal_voucher.record',
      input: {
        date: '2026-10-20',
        description: 'Manual import VAT entry',
        legalEntityId: octParsed.body.legalEntityId,
        lines: [
          { account: '1331', partyId: null, debit: '1000000', credit: '0' },
          { account: '33312', partyId: null, debit: '0', credit: '1000000' },
        ],
      },
      idempotencyKey: randomUUID(),
    });
    expect(manualReq.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: manualReq.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status,
    ).toBe(200);

    const staleApprove = await rpc('inbox/approve', mfaToken, {
      id: octStage.body.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(staleApprove.status).toBe(409);

    // 2026-11: manual Dr 33312 posted on a different bank-statement date BEFORE staging refuses duplicate draft (409).
    const novXml = xml.replace('105008887770', '105008887772').replace('2026-09-18', '2026-11-08');
    const novParsed = await rpc('financeCustoms/parse', token, {
      period: '2026-11',
      file: { filename: 'vnaccs-2026-11.xml', contentBase64: Buffer.from(novXml, 'utf8').toString('base64') },
    });
    expect(novParsed.status).toBe(200);
    const novManualPay = await rpc('inbox/request', token, {
      command: 'finance.journal_voucher.record',
      input: {
        date: '2026-11-15',
        description: 'Manual bank statement import VAT payment',
        legalEntityId: novParsed.body.legalEntityId,
        lines: [
          { account: '33312', partyId: null, debit: '10500000', credit: '0' },
          { account: '1121', partyId: null, debit: '0', credit: '10500000' },
        ],
      },
      idempotencyKey: randomUUID(),
    });
    expect(novManualPay.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: novManualPay.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status,
    ).toBe(200);
    const novAlreadyBooked = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-11',
      draftKind: 'import_vat_payment',
      entryDate: '2026-11-10',
      declarations: novParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-nov',
          orgId: org.orgId,
          legalEntityId: novParsed.body.legalEntityId,
          period: '2026-11',
          receiptNo: 'GNT-NOV-1',
          paymentDate: '2026-11-10',
          taxType: 'VAT',
          budgetSubCode: '1702',
          amount: '10500000',
        },
      ],
    });
    expect(novAlreadyBooked.status).toBe(409);

    // 2026-12: manual Dr 33312 posted on a different bank-statement date AFTER staging triggers 409 STALE_CUSTOMS_PROPOSAL.
    const decXml = xml.replace('105008887770', '105008887773').replace('2026-09-18', '2026-12-08');
    const decParsed = await rpc('financeCustoms/parse', token, {
      period: '2026-12',
      file: { filename: 'vnaccs-2026-12.xml', contentBase64: Buffer.from(decXml, 'utf8').toString('base64') },
    });
    expect(decParsed.status).toBe(200);
    const decStagePay = await rpc('financeCustoms/stageProposal', token, {
      period: '2026-12',
      draftKind: 'import_vat_payment',
      entryDate: '2026-12-10',
      declarations: decParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-dec',
          orgId: org.orgId,
          legalEntityId: decParsed.body.legalEntityId,
          period: '2026-12',
          receiptNo: 'GNT-DEC-1',
          paymentDate: '2026-12-10',
          taxType: 'VAT',
          budgetSubCode: '1702',
          amount: '10500000',
        },
      ],
    });
    expect(decStagePay.status).toBe(200);
    const decManualPay = await rpc('inbox/request', token, {
      command: 'finance.journal_voucher.record',
      input: {
        date: '2026-12-15',
        description: 'Manual bank statement import VAT payment',
        legalEntityId: decParsed.body.legalEntityId,
        lines: [
          { account: '33312', partyId: null, debit: '10500000', credit: '0' },
          { account: '1121', partyId: null, debit: '0', credit: '10500000' },
        ],
      },
      idempotencyKey: randomUUID(),
    });
    expect(decManualPay.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: decManualPay.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status,
    ).toBe(200);
    const decStaleApprove = await rpc('inbox/approve', mfaToken, {
      id: decStagePay.body.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(decStaleApprove.status).toBe(409);

    // Malformed reserved [CUSTOMS:...] tag on a plain journal voucher request must fail closed (403).
    const malformedTagReq = await rpc('inbox/request', token, {
      command: 'finance.journal_voucher.record',
      input: {
        date: '2026-12-16',
        description: 'Manual spoof [CUSTOMS:GNT1702:x]',
        legalEntityId: decParsed.body.legalEntityId,
        lines: [
          { account: '33312', partyId: null, debit: '1000000', credit: '0' },
          { account: '1121', partyId: null, debit: '0', credit: '1000000' },
        ],
      },
      idempotencyKey: randomUUID(),
    });
    expect(malformedTagReq.status).toBe(403);

    // 2027-01 reload scenario: stage and approve day 1 (5,000,000 on 2027-01-10),
    // then submit ONLY day 2 (5,500,000 on 2027-01-20) and verify full 5,500,000 is staged.
    const janXml = xml.replace('105008887770', '105008887774').replace('2026-09-18', '2027-01-05');
    const janParsed = await rpc('financeCustoms/parse', token, {
      period: '2027-01',
      file: { filename: 'vnaccs-2027-01.xml', contentBase64: Buffer.from(janXml, 'utf8').toString('base64') },
    });
    expect(janParsed.status).toBe(200);
    const janDay1 = await rpc('financeCustoms/stageProposal', token, {
      period: '2027-01',
      draftKind: 'import_vat_payment',
      entryDate: '2027-01-10',
      declarations: janParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-jan-1',
          orgId: org.orgId,
          legalEntityId: janParsed.body.legalEntityId,
          period: '2027-01',
          receiptNo: 'GNT-JAN-1',
          paymentDate: '2027-01-10',
          taxType: 'VAT',
          budgetSubCode: '1702',
          amount: '5000000',
        },
      ],
    });
    expect(janDay1.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: janDay1.body.proposalId, revision: 1, acceptFailedChecks: false, idempotencyKey: randomUUID() })).status,
    ).toBe(200);

    const janDay2 = await rpc('financeCustoms/stageProposal', token, {
      period: '2027-01',
      draftKind: 'import_vat_payment',
      entryDate: '2027-01-20',
      declarations: janParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-jan-2',
          orgId: org.orgId,
          legalEntityId: janParsed.body.legalEntityId,
          period: '2027-01',
          receiptNo: 'GNT-JAN-2',
          paymentDate: '2027-01-20',
          taxType: 'VAT',
          budgetSubCode: '1702',
          amount: '5500000',
        },
      ],
    });
    expect(janDay2.status).toBe(200);
    expect(janDay2.body.total).toBe('5500000');

    // 2027-02 (Batch 109 P1 #1): reversing a pre-existing manual Cr 33312 entry AFTER staging
    // must trigger 409 STALE_CUSTOMS_PROPOSAL at approval time.
    const febXml = xml.replace('105008887770', '105008887775').replace('2026-09-18', '2027-02-05');
    const febParsed = await rpc('financeCustoms/parse', token, {
      period: '2027-02',
      file: { filename: 'vnaccs-2027-02.xml', contentBase64: Buffer.from(febXml, 'utf8').toString('base64') },
    });
    expect(febParsed.status).toBe(200);
    const febManualDesc = 'Partial manual import VAT accrual 2027-02';
    const febManualReq = await rpc('inbox/request', token, {
      command: 'finance.journal_voucher.record',
      input: {
        date: '2027-02-10',
        description: febManualDesc,
        legalEntityId: febParsed.body.legalEntityId,
        lines: [
          { account: '1331', partyId: null, debit: '4000000', credit: '0' },
          { account: '33312', partyId: null, debit: '0', credit: '4000000' },
        ],
      },
      idempotencyKey: randomUUID(),
    });
    expect(febManualReq.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: febManualReq.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status,
    ).toBe(200);
    const febManualEntryId = await admin(async (c) => {
      const r = await c.query(
        `SELECT id FROM ludy_finance.journal_entry
         WHERE org_id = $1
           AND right(description, length($2::text)) = $2::text
           AND reverses_entry_id IS NULL
         LIMIT 1`,
        [org.orgId, febManualDesc],
      );
      return String(r.rows[0]?.id ?? '');
    });
    expect(febManualEntryId).toBeTruthy();

    const febStage = await rpc('financeCustoms/stageProposal', token, {
      period: '2027-02',
      draftKind: 'import_vat_accrual',
      entryDate: '2027-02-28',
      declarations: febParsed.body.declarations,
    });
    expect(febStage.status).toBe(200);
    expect(febStage.body.total).toBe('6500000');

    const febRevReq = await rpc('inbox/request', token, {
      command: 'finance.journal.reverse',
      input: {
        entryId: febManualEntryId,
        entryDate: '2027-02-20',
        reason: 'Reverse partial manual accrual',
      },
      idempotencyKey: randomUUID(),
    });
    expect(febRevReq.status).toBe(200);
    expect(
      (await rpc('inbox/approve', mfaToken, { id: febRevReq.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status,
    ).toBe(200);

    const febStaleApprove = await rpc('inbox/approve', mfaToken, {
      id: febStage.body.proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(febStaleApprove.status).toBe(409);
    expect(febStaleApprove.body?.code).toBe('STALE_CUSTOMS_PROPOSAL');

    // Batch 109 P1 #2: contradictory domestic budgetSubCode 1701 + customsTaxKind import_vat fails closed (422).
    const contradictoryRec = await rpc('financeCustoms/reconcile', token, {
      period: '2027-02',
      declarations: febParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-bad-kind',
          orgId: org.orgId,
          legalEntityId: febParsed.body.legalEntityId,
          period: '2027-02',
          receiptNo: 'GNT-DOM-BAD',
          paymentDate: '2027-02-15',
          taxType: 'VAT',
          budgetSubCode: '1701',
          customsTaxKind: 'import_vat',
          amount: '5000000',
        },
      ],
    });
    expect(contradictoryRec.status).toBe(422);
    expect(contradictoryRec.body?.code).toBe('INVALID_INPUT');

    // Batch 109 P1 #3: duplicate GNT receipt on original vs amended 12-digit declaration key fails closed (409).
    const dupAmendedGntRec = await rpc('financeCustoms/reconcile', token, {
      period: '2027-02',
      declarations: febParsed.body.declarations,
      gntReceipts: [
        {
          id: 'gnt-am-1',
          orgId: org.orgId,
          legalEntityId: febParsed.body.legalEntityId,
          period: '2027-02',
          receiptNo: 'GNT-AM-DUP',
          paymentDate: '2027-02-15',
          taxType: 'VAT',
          budgetSubCode: '1702',
          declarationNo: '105008887775',
          amount: '5000000',
        },
        {
          id: 'gnt-am-2',
          orgId: org.orgId,
          legalEntityId: febParsed.body.legalEntityId,
          period: '2027-02',
          receiptNo: 'GNT-AM-DUP',
          paymentDate: '2027-02-15',
          taxType: 'VAT',
          budgetSubCode: '1702',
          declarationNo: '105008887776',
          amount: '5000000',
        },
      ],
    });
    expect(dupAmendedGntRec.status).toBe(409);
    expect(dupAmendedGntRec.body?.code).toBe('DUPLICATE_RECORD');
  });
});
