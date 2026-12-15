// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC simplified books S1-DNSN..S3b-DNSN, streaming Excel export, and
// year-end / CIT estimate / Owner Tax Brief awareness DB tests (issue #8907, TT58-3; parent #8461).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  TT58_BOOK_NOT_APPLICABLE_REASON,
  TT58_NOT_ACTIVE_REASON,
  XLSX_CONTENT_TYPE,
  type Tt58BookExportXlsxOutput,
  type Tt58BooksView,
  type YearEnd,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import {
  TT58_DRAFT_WATERMARK,
  financeCommands,
  financeQueries,
  type OwnerTaxBriefPeriodResult,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Circular 58/2026 simplified books & year-end/tax-brief awareness (#8907)', () => {
  const dbName = `ludy_test_tt58_books_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@tt58-books.test`,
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
    const { orgId } = await createOrg(rt, asUser(owner), `Micro Books ${randomUUID().slice(0, 6)}`);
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
          description: `TT58 books entry ${entryDate}`,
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

  it('serves Group 1 books, streaming xlsx export, year-end B01/B02-DNSN guidance, and legal-entity isolation', async () => {
    const o = await makeOrg();

    await exec(o, 'finance.tt58.profile_set', {
      legalEntityId: o.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'income',
    });

    // Inactive before 2027
    const inactive = await qry<Tt58BooksView>(o, 'finance.tt58.books', {
      year: 2026,
      legalEntityId: o.company,
    });
    expect(inactive.active).toBe(false);
    expect(inactive.reason).toBe(TT58_NOT_ACTIVE_REASON);
    expect(inactive.applicableBooks).toEqual([]);
    expect(inactive.selectedBook).toBeNull();

    // Post revenue + expense + cash entries in 2027
    await postEntry(o, o.company, '2027-02-15', [
      { accountCode: '1111', debit: '45000000' },
      { accountCode: '5111', credit: '45000000' },
    ]);
    await postEntry(o, o.company, '2027-03-01', [
      { accountCode: '6422', debit: '10000000' },
      { accountCode: '1111', credit: '10000000' },
    ]);

    // Viewer can read S1-DNSN and S2b-DNSN and export .xlsx
    const s1 = await qry<Tt58BooksView>(
      o,
      'finance.tt58.books',
      { year: 2027, book: 'S1-DNSN', legalEntityId: o.company },
      o.viewer,
    );
    expect(s1.active).toBe(true);
    expect(s1.group).toBe(1);
    expect(s1.draftPreview).toBe(true);
    expect(s1.watermark).toBe(TT58_DRAFT_WATERMARK);
    expect(s1.applicableBooks).toHaveLength(7);
    expect(s1.selectedBook?.code).toBe('S1-DNSN');
    expect(s1.selectedBook?.totals.netTotal).toBe('45000000');

    const s2b = await qry<Tt58BooksView>(
      o,
      'finance.tt58.books',
      { year: 2027, book: 'S2b-DNSN', legalEntityId: o.company },
      o.viewer,
    );
    expect(s2b.selectedBook?.totals.netTotal).toBe('10000000');

    const xlsx = await qry<Tt58BookExportXlsxOutput>(
      o,
      'finance.tt58.export_book_xlsx',
      { year: 2027, book: 'S1-DNSN', legalEntityId: o.company },
      o.viewer,
    );
    expect(xlsx.filename).toBe('so-s1-dnsn-tt58-draft-2027.xlsx');
    expect(xlsx.mimeType).toBe(XLSX_CONTENT_TYPE);
    expect(xlsx.book).toBe('S1-DNSN');
    expect(xlsx.rowCount).toBe(1);
    expect(xlsx.draftPreview).toBe(true);
    const bytes = Buffer.from(xlsx.xlsxBase64, 'base64');
    expect(bytes.length).toBeGreaterThan(1000);
    expect(bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    // Register financial_statements obligation on o's tax_profile
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tax_profile (org_id, obligations, fiscal_year_end_month, created_by) VALUES ($1, ARRAY['financial_statements']::text[], 12, $2)",
        [o.orgId, o.owner],
      ),
    );

    // Reject period outside requested fiscal year
    await expectCode(
      qry(o, 'finance.tt58.books', { year: 2027, period: '2026-03', book: 'S1-DNSN', legalEntityId: o.company }),
      'TT58_PERIOD_OUTSIDE_YEAR',
    );

    // Year-End checklist shows 90-day B01-DNSN / B02-DNSN guidance for Group 1 (cit_method = income)
    const yearEnd = await qry<YearEnd>(o, 'finance.year_end', {
      year: 2027,
      legalEntityId: o.company,
    });
    expect(yearEnd.tt58).toEqual({
      group: 1,
      vatMethod: 'deduction',
      citMethod: 'income',
      statementsExempt: false,
      statementsForms: ['B01-DNSN', 'B02-DNSN'],
      statementsDueDays: 90,
      draftPreview: true,
    });
    expect(yearEnd.items.find((i) => i.key === 'statements')?.state).toBe('open');

    // Legal entity isolation: secondCompany has no TT58 profile
    const secondView = await qry<Tt58BooksView>(o, 'finance.tt58.books', {
      year: 2027,
      legalEntityId: o.secondCompany,
    });
    expect(secondView.active).toBe(false);
  });

  it('enforces Group 4 book restrictions, year-end BCTC exemption, CIT percentage awareness, and cross-org isolation', async () => {
    const [orgA, orgB] = await Promise.all([makeOrg(), makeOrg()]);

    // Enable financial_statements on orgA's tax_profile with fiscal_year_end_month = 6 so FY 2027 starts 2026-07-01
    // (on the TT58 effective floor and already started relative to current DB date, allowing 2026-Q3 CIT estimate testing).
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tax_profile (org_id, obligations, fiscal_year_end_month, created_by) VALUES ($1, ARRAY['financial_statements', 'cit_finalization']::text[], 6, $2)",
        [orgA.orgId, orgA.owner],
      ),
    );

    await exec(orgA, 'finance.tt58.profile_set', {
      legalEntityId: orgA.company,
      effectiveFrom: '2026-07-01',
      enabled: true,
      vatMethod: 'percentage',
      citMethod: 'percentage',
    });

    // Post revenue and booked 3334 tax liability in 2026-08 (inside FY 2027 and 2026-Q3)
    await postEntry(orgA, orgA.company, '2026-08-10', [
      { accountCode: '1111', debit: '30000000' },
      { accountCode: '5111', credit: '30000000' },
    ]);
    await postEntry(orgA, orgA.company, '2026-08-20', [
      { accountCode: '8211', debit: '300000' },
      { accountCode: '3334', credit: '300000' },
    ]);

    // Group 4 applicable books: only S1-DNSN, S2c-DNSN, S2d-DNSN
    const g4 = await qry<Tt58BooksView>(orgA, 'finance.tt58.books', {
      year: 2027,
      legalEntityId: orgA.company,
    });
    expect(g4.active).toBe(true);
    expect(g4.group).toBe(4);
    expect(g4.applicableBooks.map((b) => b.code)).toEqual(['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN']);
    expect(g4.selectedBook?.code).toBe('S1-DNSN');

    await expectCode(
      qry(orgA, 'finance.tt58.books', { year: 2027, book: 'S2b-DNSN', legalEntityId: orgA.company }),
      TT58_BOOK_NOT_APPLICABLE_REASON,
    );
    await expectCode(
      qry(orgA, 'finance.tt58.export_book_xlsx', { year: 2027, book: 'S3a-DNSN', legalEntityId: orgA.company }),
      TT58_BOOK_NOT_APPLICABLE_REASON,
    );

    // Year-End checklist marks BCTC filing obligation as 'na' for cit_method = percentage
    const yearEnd = await qry<YearEnd>(orgA, 'finance.year_end', {
      year: 2027,
      legalEntityId: orgA.company,
    });
    expect(yearEnd.items.find((i) => i.key === 'statements')?.state).toBe('na');
    expect(yearEnd.tt58?.statementsExempt).toBe(true);

    // Profit-based CIT estimate refuses TT58 cit_method = percentage with CIT_TT58_PERCENTAGE_METHOD
    await expectCode(
      qry(orgA, 'finance.cit.estimate', { quarter: '2026-Q3', legalEntityId: orgA.company }),
      'CIT_TT58_PERCENTAGE_METHOD',
    );

    // Owner Tax Brief recognizes TT58 cit_method = percentage without conflicting profit-based CIT
    const brief = await qry<OwnerTaxBriefPeriodResult>(orgA, 'finance.tax_brief.period', {
      period: '2026-08',
      legalEntityId: orgA.company,
    });
    expect(brief.cit.householdExempt).toBe(false);
    expect(brief.cit.tt58PercentageMethod).toBe(true);
    expect(brief.cit.estimatedQuarter).toBe('0');
    expect(brief.cit.ratePercent).toBeNull();
    expect(brief.cit.ledger3334Balance).toBe('300000');
    expect(brief.cit.payable).toBe('300000');

    // Cross-org isolation
    await expectCode(
      qry(orgB, 'finance.tt58.books', { year: 2027, legalEntityId: orgA.company }),
      'LEGAL_ENTITY_NOT_ALLOWED',
    );
  });
});
