// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for VNACCS customs & TK 33312 tie-out (#13901, Refs #13836):
//   1. Cross-tenant and cross-legal-entity isolation across parse, reconcile, xmlPreview, and stageProposal.
//   2. R3 zero auto-posting on stageProposal and reserved [CUSTOMS:...] tag refusal on plain journal vouchers,
//      partner journal proposals, and cash/bank vouchers (at both prepare and approval time).
//   3. Strict SQL provenance scoping to e.source_type = 'finance.journal_voucher' so forged [CUSTOMS:...]
//      tags on cash/bank vouchers cannot poison untagged FIFO allocation, block accrual staging, or bypass
//      STALE_CUSTOMS_PROPOSAL detection.
// Keep this directory self-contained: import only package/app code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { CustomsParseOut, CustomsReconcileOut, CustomsStageProposalOut } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-customs-invariant-13901-0123456';
const ISSUER = 'ludy-auth-customs-inv';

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

function buildVnaccsXml(declarationNo: string, clearanceDate: string, importVat = '10500000'): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <VNACCS>
      <ToKhai>
        <SoToKhai>${declarationNo}</SoToKhai>
        <MaLoaiHinh>A11</MaLoaiHinh>
        <NgayThongQuan>${clearanceDate}</NgayThongQuan>
        <LoaiTien>VND</LoaiTien>
        <TongTriGiaTinhThue>100000000</TongTriGiaTinhThue>
        <TongThueNK>5000000</TongThueNK>
        <TongThueGTGT>${importVat}</TongThueGTGT>
      </ToKhai>
    </VNACCS>`;
}

const suite = ADMIN ? describe : describe.skip;

suite('finance customs provenance & isolation invariants (#13901)', () => {
  const dbName = `ludy_test_customs_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;

  const owner: Account = { subject: randomUUID(), email: 'owner@customs-inv.test', session: randomUUID(), userId: '' };
  const entityAMember: Account = { subject: randomUUID(), email: 'entity-a@customs-inv.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@customs-inv.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let otherOrg = { slug: '', orgId: '' };
  let defaultEntityId = '';
  let branchEntityId = '';
  let partnerGrantId = '';
  let partnerClientId = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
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

  async function seedCashVoucherImportVatEntry(params: {
    legalEntityId: string;
    date: string;
    amount: string;
    description: string;
  }): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        const cv = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, created_by
           ) VALUES ($1, $2, 'bank_debit', 0, $3, '1121', $4, $5, $6) RETURNING id`,
          [org.orgId, params.legalEntityId, params.date, params.description, params.amount, owner.userId],
        );
        const voucherId = cv.rows[0]?.id as string;
        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, legal_entity_id, entry_date, source_type, source_id, description, created_by
           ) VALUES ($1, $2, $3, 'finance.cash_voucher', $4, $5, $6) RETURNING id`,
          [org.orgId, params.legalEntityId, params.date, voucherId, params.description, owner.userId],
        );
        const entryId = je.rows[0]?.id as string;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, memo
           ) VALUES ($1, $2, $3, 1, '33312', $4, '0', 'Forged import VAT payment'),
                    ($1, $2, $3, 2, '1121', '0', $4, 'Bank')`,
          [org.orgId, params.legalEntityId, entryId, params.amount],
        );
        await c.query('COMMIT');
        return entryId;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const db: Db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, entityAMember, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }

    const created = await rpc('org/create', await tokenFor(owner), { name: 'Cong ty Customs Invariant', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };

    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Cong ty Ngoai', idempotencyKey: randomUUID() }, null);
    expect(other.status).toBe(200);
    otherOrg = { slug: String(other.body?.slug), orgId: String(other.body?.orgId) };

    expect((await rpc('org/setTaxCode', await tokenFor(owner, { mfa: true }), { taxCode: '0101234564' })).status).toBe(200);
    expect((await rpc('org/setTaxCode', await tokenFor(outsider, { mfa: true }), { taxCode: '0312345670' }, otherOrg.slug)).status).toBe(200);

    await admin(async (c) => {
      const def = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
        [org.orgId],
      );
      defaultEntityId = def.rows[0]?.id as string;

      const branch = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, tax_code, created_by)
         VALUES ($1, 'Chi nhanh Khac MST', 'branch', '0312345670', $2) RETURNING id`,
        [org.orgId, owner.userId],
      );
      branchEntityId = branch.rows[0]?.id as string;

      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org.orgId, entityAMember.userId]);
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, entityAMember.userId, defaultEntityId, owner.userId],
      );

      partnerClientId = `customs-inv-partner-${randomUUID().slice(0, 8)}`;
      const grant = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.partner_grant (
           org_id, oauth_grant_id, client_id, client_name, consented_by, scopes, expires_at
         ) VALUES (
           $1, $2, $3, 'Customs Invariant Partner', $4,
           ARRAY['finance:partner:read', 'finance:partner:propose']::text[],
           now() + interval '1 day'
         ) RETURNING id`,
        [org.orgId, `oauth-${randomUUID()}`, partnerClientId, owner.userId],
      );
      partnerGrantId = grant.rows[0]?.id as string;
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces cross-tenant and cross-legal-entity isolation', async () => {
    const ownerToken = await tokenFor(owner);
    const outsiderToken = await tokenFor(outsider);
    const memberToken = await tokenFor(entityAMember);

    const parsedRes = await rpc('financeCustoms/parse', ownerToken, {
      period: '2026-09',
      legalEntityId: defaultEntityId,
      file: {
        filename: 'vnaccs-2026-09.xml',
        contentBase64: Buffer.from(buildVnaccsXml('105008887770', '2026-09-18'), 'utf8').toString('base64'),
      },
    });
    expect(parsedRes.status).toBe(200);
    const decls = (parsedRes.body as CustomsParseOut).declarations;

    // Cross-tenant isolation across reconcile, xmlPreview, and stageProposal.
    const crossReconcile = await rpc('financeCustoms/reconcile', outsiderToken, { period: '2026-09', declarations: decls }, otherOrg.slug);
    expect(crossReconcile.status).toBe(403);
    expect(crossReconcile.body?.code).toBe('TENANT_SCOPE_MISMATCH');

    const crossXml = await rpc('financeCustoms/xmlPreview', outsiderToken, { period: '2026-09', declarations: decls }, otherOrg.slug);
    expect(crossXml.status).toBe(403);
    expect(crossXml.body?.code).toBe('TENANT_SCOPE_MISMATCH');

    const crossStage = await rpc(
      'financeCustoms/stageProposal',
      outsiderToken,
      { period: '2026-09', draftKind: 'import_vat_accrual', entryDate: '2026-09-30', declarations: decls },
      otherOrg.slug,
    );
    expect(crossStage.status).toBe(403);
    expect(crossStage.body?.code).toBe('TENANT_SCOPE_MISMATCH');

    const emptyOtherOrg = await rpc('financeCustoms/reconcile', outsiderToken, { period: '2026-09', declarations: [] }, otherOrg.slug);
    expect(emptyOtherOrg.status).toBe(200);
    expect((emptyOtherOrg.body as CustomsReconcileOut).status).toBe('no_data');
    expect((emptyOtherOrg.body as CustomsReconcileOut).hasData).toBe(false);

    // Cross-legal-entity isolation: member scoped to defaultEntityId cannot access branchEntityId.
    const memberBranchReconcile = await rpc('financeCustoms/reconcile', memberToken, {
      period: '2026-09',
      legalEntityId: branchEntityId,
      declarations: [],
    });
    expect(memberBranchReconcile.status).toBe(403);
    expect(memberBranchReconcile.body?.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');

    const memberBranchStage = await rpc('financeCustoms/stageProposal', memberToken, {
      period: '2026-09',
      legalEntityId: branchEntityId,
      draftKind: 'import_vat_accrual',
      entryDate: '2026-09-30',
      declarations: decls,
    });
    expect(memberBranchStage.status).toBe(403);
    expect(memberBranchStage.body?.code).toBe('LEGAL_ENTITY_NOT_ALLOWED');

    // Cross-legal-entity MST mismatch: declarations parsed for Entity A (0101234564) cannot reconcile under Entity B (0312345678).
    const mismatchReconcile = await rpc('financeCustoms/reconcile', ownerToken, {
      period: '2026-09',
      legalEntityId: branchEntityId,
      declarations: decls.map((d) => ({ ...d, legalEntityId: branchEntityId, importerTaxCode: '0101234564' })),
    });
    expect(mismatchReconcile.status).toBe(403);
    expect(mismatchReconcile.body?.code).toBe('TENANT_TAX_CODE_MISMATCH');
  });

  it('rejects reserved [CUSTOMS:...] tags on journal vouchers, partner proposals, and cash/bank vouchers, and keeps R3 zero auto-posting', async () => {
    const ownerToken = await tokenFor(owner);
    const mfaToken = await tokenFor(owner, { mfa: true });

    const spoofs = [
      'Spoof [CUSTOMS:33312:2026-09]',
      'Spoof [CUSTOMS:GNT1702:2026-09:2026-09-25]',
      'Spoof [CUSTOMS:GNT1702:2026-09:2026-99-99]',
      'Spoof [CUSTOMS:GNT1702:x]',
    ];

    // Plain journal voucher prepare refuses well-formed and malformed [CUSTOMS:...] tags.
    for (const description of spoofs) {
      const res = await rpc('inbox/request', ownerToken, {
        command: 'finance.journal_voucher.record',
        input: {
          date: '2026-09-18',
          description,
          legalEntityId: defaultEntityId,
          lines: [
            { account: '33312', partyId: null, debit: '1000000', credit: '0' },
            { account: '1121', partyId: null, debit: '0', credit: '1000000' },
          ],
        },
        idempotencyKey: randomUUID(),
      });
      expect(res.status, description).toBe(403);
      expect(res.body?.code, description).toBe('CUSTOMS_KEY_RESERVED');
    }

    // Cash/bank voucher prepare refuses [CUSTOMS:...] tags.
    for (const description of spoofs) {
      const res = await rpc('inbox/request', ownerToken, {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2026-09-18',
          cashAccount: '1121',
          description,
          legalEntityId: defaultEntityId,
          lines: [{ account: '33312', amount: '1000000' }],
        },
        idempotencyKey: randomUUID(),
      });
      expect(res.status, description).toBe(403);
      expect(res.body?.code, description).toBe('CUSTOMS_KEY_RESERVED');
    }

    // Legacy/pre-existing pending finance.voucher.record proposal with [CUSTOMS:...] is rejected at approval time.
    const cleanVoucherReq = await rpc('inbox/request', ownerToken, {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2026-09-18',
        cashAccount: '1121',
        description: 'Clean voucher later poisoned',
        legalEntityId: defaultEntityId,
        lines: [{ account: '33312', amount: '1000000' }],
      },
      idempotencyKey: randomUUID(),
    });
    expect(cleanVoucherReq.status).toBe(200);
    const poisonedProposalId = String(cleanVoucherReq.body?.proposalId);

    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.proposal
         SET payload = jsonb_set(payload, '{description}', to_jsonb($2::text))
         WHERE org_id = $1 AND id = $3`,
        [org.orgId, 'Poisoned legacy [CUSTOMS:GNT1702:2026-09:2026-99-99]', poisonedProposalId],
      ),
    );

    const poisonedApprove = await rpc('inbox/approve', mfaToken, {
      id: poisonedProposalId,
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(poisonedApprove.status).toBe(403);
    expect(poisonedApprove.body?.code).toBe('CUSTOMS_KEY_RESERVED');

    // Partner journal proposal rejects reserved [CUSTOMS:...] tags.
    const partnerActor = {
      type: 'user' as const,
      userId: owner.userId,
      aal: 'aal1' as const,
      partner: {
        grantId: partnerGrantId,
        orgId: org.orgId,
        clientId: partnerClientId,
        scopes: ['finance:partner:read', 'finance:partner:propose'] as const,
      },
    };
    for (const description of ['Spoof [CUSTOMS:33312:2026-05]', 'Spoof [CUSTOMS:GNT1702:x]']) {
      await expect(
        runtime.execute(
          'finance.partner.proposal.journal.create',
          {
            idempotencyKey: `inv-${randomUUID()}`,
            legalEntityId: defaultEntityId,
            entryDate: '2026-09-18',
            currency: 'VND',
            description,
            lines: [
              { lineNo: 1, accountCode: '6422', debit: '1000000', credit: '0' },
              { lineNo: 2, accountCode: '335', debit: '0', credit: '1000000' },
            ],
          },
          { actor: partnerActor, orgId: org.orgId },
        ),
      ).rejects.toMatchObject({ code: 'CUSTOMS_KEY_RESERVED', status: 403 });
    }

    // Zero journal entries posted from any rejected attempt.
    const countAfterRefusals = await admin(async (c) => {
      const r = await c.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [org.orgId]);
      return r.rows[0]?.cnt ?? -1;
    });
    expect(countAfterRefusals).toBe(0);
  });

  it('scopes [CUSTOMS:...] provenance strictly to finance.journal_voucher and ignores forged tags on cash_voucher entries', async () => {
    const ownerToken = await tokenFor(owner);
    const mfaToken = await tokenFor(owner, { mfa: true });

    // Case A (2026-09): a cash_voucher entry carrying [CUSTOMS:33312:2026-09] must NOT block
    // staging a legitimate import_vat_accrual journal voucher proposal, and staging writes 0 ledger rows.
    await seedCashVoucherImportVatEntry({
      legalEntityId: defaultEntityId,
      date: '2026-09-12',
      amount: '1000000',
      description: 'BC00001 Forged accrual tag [CUSTOMS:33312:2026-09]',
    });
    const sepParsed = await rpc('financeCustoms/parse', ownerToken, {
      period: '2026-09',
      legalEntityId: defaultEntityId,
      file: {
        filename: 'vnaccs-2026-09.xml',
        contentBase64: Buffer.from(buildVnaccsXml('105008887780', '2026-09-18'), 'utf8').toString('base64'),
      },
    });
    expect(sepParsed.status).toBe(200);
    const sepCountBefore = await admin(async (c) => {
      const r = await c.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [org.orgId]);
      return r.rows[0]?.cnt ?? -1;
    });
    const sepStage = await rpc('financeCustoms/stageProposal', ownerToken, {
      period: '2026-09',
      legalEntityId: defaultEntityId,
      draftKind: 'import_vat_accrual',
      entryDate: '2026-09-30',
      declarations: (sepParsed.body as CustomsParseOut).declarations,
    });
    expect(sepStage.status).toBe(200);
    expect((sepStage.body as CustomsStageProposalOut).status).toBe('pending');
    const sepCountAfter = await admin(async (c) => {
      const r = await c.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [org.orgId]);
      return r.rows[0]?.cnt ?? -1;
    });
    expect(sepCountAfter).toBe(sepCountBefore);

    // Case B (2026-10): a cash_voucher debit carrying forged [CUSTOMS:GNT1702:2026-10:2026-99-99]
    // MUST be treated as untagged FIFO so stageProposal refuses a duplicate payment (409 ALREADY_BOOKED).
    await seedCashVoucherImportVatEntry({
      legalEntityId: defaultEntityId,
      date: '2026-10-15',
      amount: '10500000',
      description: 'BC00002 Forged invalid date [CUSTOMS:GNT1702:2026-10:2026-99-99]',
    });
    const octParsed = await rpc('financeCustoms/parse', ownerToken, {
      period: '2026-10',
      legalEntityId: defaultEntityId,
      file: {
        filename: 'vnaccs-2026-10.xml',
        contentBase64: Buffer.from(buildVnaccsXml('105008887781', '2026-10-10'), 'utf8').toString('base64'),
      },
    });
    expect(octParsed.status).toBe(200);
    const octDecls = (octParsed.body as CustomsParseOut).declarations;
    const octGnt = [
      {
        id: 'gnt-oct-inv',
        orgId: org.orgId,
        legalEntityId: defaultEntityId,
        period: '2026-10',
        receiptNo: 'GNT-OCT-INV',
        paymentDate: '2026-10-20',
        taxType: 'VAT' as const,
        budgetSubCode: '1702',
        amount: '10500000',
      },
    ];
    const octDupStage = await rpc('financeCustoms/stageProposal', ownerToken, {
      period: '2026-10',
      legalEntityId: defaultEntityId,
      draftKind: 'import_vat_payment',
      entryDate: '2026-10-20',
      declarations: octDecls,
      gntReceipts: octGnt,
    });
    expect(octDupStage.status).toBe(409);
    expect(octDupStage.body?.code).toBe('ALREADY_BOOKED');

    // Case C (2026-11): a cash_voucher debit carrying a forged sibling tag [CUSTOMS:GNT1702:2026-11:2026-11-25]
    // posted AFTER staging a 2026-11-10 GNT1702 draft MUST NOT be excluded as a sibling customs entry:
    // approving the draft must fail closed with 409 STALE_CUSTOMS_PROPOSAL.
    const novParsed = await rpc('financeCustoms/parse', ownerToken, {
      period: '2026-11',
      legalEntityId: defaultEntityId,
      file: {
        filename: 'vnaccs-2026-11.xml',
        contentBase64: Buffer.from(buildVnaccsXml('105008887782', '2026-11-05'), 'utf8').toString('base64'),
      },
    });
    expect(novParsed.status).toBe(200);
    const novDecls = (novParsed.body as CustomsParseOut).declarations;
    const novStage = await rpc('financeCustoms/stageProposal', ownerToken, {
      period: '2026-11',
      legalEntityId: defaultEntityId,
      draftKind: 'import_vat_payment',
      entryDate: '2026-11-10',
      declarations: novDecls,
      gntReceipts: [
        {
          id: 'gnt-nov-inv',
          orgId: org.orgId,
          legalEntityId: defaultEntityId,
          period: '2026-11',
          receiptNo: 'GNT-NOV-INV',
          paymentDate: '2026-11-10',
          taxType: 'VAT' as const,
          budgetSubCode: '1702',
          amount: '5000000',
        },
      ],
    });
    expect(novStage.status).toBe(200);

    await seedCashVoucherImportVatEntry({
      legalEntityId: defaultEntityId,
      date: '2026-11-20',
      amount: '5000000',
      description: 'BC00003 Forged sibling [CUSTOMS:GNT1702:2026-11:2026-11-25]',
    });

    const novStaleApprove = await rpc('inbox/approve', mfaToken, {
      id: (novStage.body as CustomsStageProposalOut).proposalId,
      revision: 1,
      acceptFailedChecks: false,
      idempotencyKey: randomUUID(),
    });
    expect(novStaleApprove.status).toBe(409);
    expect(novStaleApprove.body?.code).toBe('STALE_CUSTOMS_PROPOSAL');
  });
});
