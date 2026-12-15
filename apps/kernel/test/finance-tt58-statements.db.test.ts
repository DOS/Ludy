// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC financial statements (B01-DNSN & B02-DNSN) DB tests (issue #8906, TT58-2; parent #8461).
// Covers active vs inactive fiscal year, cit_method = 'income' B01/B02 + prior-year comparison + unmapped surfacing +
// streaming .xlsx export, cit_method = 'percentage' exemption, viewer read access, and org/entity isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  TT58_NOT_ACTIVE_REASON,
  XLSX_CONTENT_TYPE,
  type Tt58StatementsExportXlsxOutput,
  type Tt58StatementsView,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { TT58_DRAFT_WATERMARK, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Circular 58/2026 B01-DNSN & B02-DNSN statements (#8906)', () => {
  const dbName = `ludy_test_tt58_stmt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@tt58-stmt.test`,
      name: null,
    });

  type TestOrg = {
    orgId: string;
    owner: string;
    member: string;
    viewer: string;
    company: string;
    secondCompany: string;
  };

  async function makeOrg(): Promise<TestOrg> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Micro Stmt ${randomUUID().slice(0, 6)}`);
    const [member, viewer] = await Promise.all([identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
        [orgId, member, viewer],
      ),
    );
    const company = (
      await admin((c) =>
        c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]),
      )
    ).rows[0]?.id as string;
    const secondCompany = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Branch Two LLC', 'company', $3)",
        [orgId, secondCompany, owner],
      ),
    );
    return { orgId, owner, member, viewer, company, secondCompany };
  }

  async function postEntry(
    o: TestOrg,
    legalEntityId: string,
    entryDate: string,
    lines: Array<{ accountCode: string; debit?: string; credit?: string }>,
  ) {
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          legalEntityId,
          date: entryDate,
          description: `TT58 test entry ${entryDate}`,
          lines: lines.map((l) => ({
            account: l.accountCode,
            debit: l.debit ?? '0',
            credit: l.credit ?? '0',
          })),
        },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
  }

  const exec = <T>(o: TestOrg, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const qry = <T>(o: TestOrg, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function expectCode(promise: Promise<unknown>, code: string) {
    try {
      await promise;
      expect.unreachable(`expected DomainError ${code}`);
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe(code);
    }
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns active: false before TT58 effective year and builds B01-DNSN/B02-DNSN + streaming xlsx when active on cit_method = income', async () => {
    const o = await makeOrg();

    // Opt into TT58 Group 1 (deduction + income) from 2027-01-01
    await exec(o, 'finance.tt58.profile_set', {
      legalEntityId: o.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'income',
    });

    // 2026 is before effective_from -> inactive
    const inactive = await qry<Tt58StatementsView>(o, 'finance.tt58.statements', {
      year: 2026,
      legalEntityId: o.company,
    });
    expect(inactive.active).toBe(false);
    expect(inactive.exempt).toBe(false);
    expect(inactive.reason).toBe(TT58_NOT_ACTIVE_REASON);
    expect(inactive.b01).toBeNull();
    expect(inactive.b02).toBeNull();
    expect(inactive.draftPreview).toBe(true);
    await expectCode(
      qry(o, 'finance.tt58.export_statements_xlsx', { year: 2026, legalEntityId: o.company }),
      TT58_NOT_ACTIVE_REASON,
    );

    // Post prior-year (2026) and current-year (2027) entries
    await postEntry(o, o.company, '2026-06-15', [
      { accountCode: '1111', debit: '80000000' },
      { accountCode: '4111', credit: '80000000' },
    ]);
    await postEntry(o, o.company, '2027-03-10', [
      { accountCode: '1121', debit: '50000000' },
      { accountCode: '5111', credit: '50000000' },
    ]);
    await postEntry(o, o.company, '2027-04-20', [
      { accountCode: '6422', debit: '12000000' },
      { accountCode: '1121', credit: '12000000' },
    ]);

    // Viewer role can read statements and download .xlsx
    const view = await qry<Tt58StatementsView>(
      o,
      'finance.tt58.statements',
      { year: 2027, legalEntityId: o.company },
      o.viewer,
    );
    expect(view.active).toBe(true);
    expect(view.exempt).toBe(false);
    expect(view.group).toBe(1);
    expect(view.draftPreview).toBe(true);
    expect(view.watermark).toBe(TT58_DRAFT_WATERMARK);
    expect(view.b01?.balanced).toBe(true);
    expect(view.b01?.totalAssets).toBe('118000000');
    expect(view.b01?.totalSources).toBe('118000000');
    expect(view.b01?.unmappedCount).toBe(0);

    const b01Cash = view.b01?.lines.find((l) => l.code === '110');
    expect(b01Cash?.amount).toBe('118000000');
    expect(b01Cash?.priorAmount).toBe('80000000');

    const b02Rev = view.b02?.lines.find((l) => l.code === '01');
    const b02Profit = view.b02?.lines.find((l) => l.code === '60');
    expect(b02Rev?.amount).toBe('50000000');
    expect(b02Profit?.amount).toBe('38000000');

    const xlsx = await qry<Tt58StatementsExportXlsxOutput>(
      o,
      'finance.tt58.export_statements_xlsx',
      { year: 2027, legalEntityId: o.company },
      o.viewer,
    );
    expect(xlsx.filename).toBe('bctc-tt58-draft-2027.xlsx');
    expect(xlsx.mimeType).toBe(XLSX_CONTENT_TYPE);
    expect(xlsx.draftPreview).toBe(true);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(xlsx.xlsxBase64, 'base64') as unknown as ExcelJS.Buffer);
    expect(wb.getWorksheet('B01-DNSN')?.getRow(1).getCell(1).value).toBe(TT58_DRAFT_WATERMARK);
    expect(wb.getWorksheet('B02-DNSN')?.getRow(1).getCell(1).value).toBe(TT58_DRAFT_WATERMARK);

    // Legal-entity isolation: secondCompany in same org is NOT active for TT58
    const secondView = await qry<Tt58StatementsView>(o, 'finance.tt58.statements', {
      year: 2027,
      legalEntityId: o.secondCompany,
    });
    expect(secondView.active).toBe(false);
    expect(secondView.reason).toBe(TT58_NOT_ACTIVE_REASON);
  });

  it('enforces cit_method = percentage exemption and cross-org isolation', async () => {
    const [orgA, orgB] = await Promise.all([makeOrg(), makeOrg()]);

    await exec(orgA, 'finance.tt58.profile_set', {
      legalEntityId: orgA.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'percentage',
      citMethod: 'percentage',
    });

    const exempt = await qry<Tt58StatementsView>(orgA, 'finance.tt58.statements', {
      year: 2027,
      legalEntityId: orgA.company,
    });
    expect(exempt.active).toBe(true);
    expect(exempt.exempt).toBe(true);
    expect(exempt.reason).toBe(TT58_CIT_PERCENTAGE_EXEMPT_REASON);
    expect(exempt.group).toBe(4);
    expect(exempt.b01).toBeNull();
    expect(exempt.b02).toBeNull();

    await expectCode(
      qry(orgA, 'finance.tt58.export_statements_xlsx', { year: 2027, legalEntityId: orgA.company }),
      TT58_CIT_PERCENTAGE_EXEMPT_REASON,
    );

    // Cross-org isolation: Org B cannot read Org A's legal entity or see its TT58 profile
    const orgBView = await qry<Tt58StatementsView>(orgB, 'finance.tt58.statements', {
      year: 2027,
      legalEntityId: orgB.company,
    });
    expect(orgBView.active).toBe(false);
    await expectCode(
      qry(orgB, 'finance.tt58.statements', { year: 2027, legalEntityId: orgA.company }),
      'LEGAL_ENTITY_NOT_FOUND',
    );
  });
});
