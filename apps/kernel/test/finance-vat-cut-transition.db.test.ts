// SPDX-License-Identifier: AGPL-3.0-only
// DB tests of the VAT-cut transition screening in finance.tax_risk_audit.period (#14427): the late spike, the 8% invoice after the end and its exceptions, the dates across the end, the missing
// payment or document, and the isolation of a tenant and of a legal entity.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries, type TaxRiskAuditReport } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('VAT-cut transition screening (#14427)', () => {
  const dbName = `ludy_test_vat_cut_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  interface Org {
    orgId: string;
    owner: string;
    entity: string;
    customer: string;
  }

  async function makeOrg(): Promise<Org> {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@vat-cut.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `VAT Cut ${randomUUID().slice(0, 6)}`, randomUUID());
    const customer = randomUUID();
    const entity = await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Khach hang A')`, [orgId, customer]);
      const { rows } = await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]);
      return rows[0]?.id as string;
    });
    return { orgId, owner, entity, customer };
  }

  async function addEntity(o: Org): Promise<Org> {
    const entity = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Cong ty thu hai', 'company', $3)`, [o.orgId, entity, o.owner]),
    );
    return { ...o, entity };
  }

  // A posted sales invoice of one line, its receivable, revenue and output VAT.
  async function sale(
    o: Org,
    input: {
      number: string;
      date: string;
      subtotal: string;
      rate?: '8' | '10';
      series?: string;
      orderId?: string;
      correction?: { kind: 'adjustment' | 'replacement'; number: string; date: string };
    },
  ): Promise<string> {
    const id = randomUUID();
    const entryId = randomUUID();
    const rate = input.rate ?? '10';
    const vat = money(input.subtotal).times(rate).dividedBy(100).toFixed(0);
    const total = money(input.subtotal).plus(vat).toFixed(0);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, correction_kind, corrected_series, corrected_number, corrected_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sale', $11, $12, $13, $14)`,
        [
          o.orgId, id, o.entity, o.customer, input.series ?? 'C26TAA', input.number, input.date, input.subtotal, vat, total,
          input.correction?.kind ?? null, input.correction ? 'C26TAA' : null, input.correction?.number ?? null, input.correction?.date ?? null,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_line
           (org_id, legal_entity_id, document_id, line_no, description, unit, quantity, unit_price, amount, vat_rate, vat_amount, credit_account, source_kind, source_id, source_line_no)
         VALUES ($1, $2, $3, 1, 'Hang hoa', 'cai', 1, $4, $4, $5, $6, '5111', $7, $8, $9)`,
        [o.orgId, o.entity, id, input.subtotal, `${rate}%`, vat, input.orderId ? 'crm.sales_order' : null, input.orderId ?? null, input.orderId ? 1 : null],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3, $4, 'Ban hang', 'finance.purchase_document', $5)`,
        [o.orgId, entryId, o.entity, input.date, id],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', $3, 0, $6, $7), ($1, $2, 2, '5111', 0, $4, NULL, $7), ($1, $2, 3, '33311', 0, $5, NULL, $7)`,
        [o.orgId, entryId, total, input.subtotal, vat, o.customer, o.entity],
      );
      await c.query('COMMIT');
    });
    return id;
  }

  // The stock a delivered order line took out.
  const deliver = (o: Org, orderId: string, date: string) =>
    admin(async (c) => {
      const item = randomUUID();
      await c.query(`INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account) VALUES ($1, $2, $3, $4, 'Hang hoa', 'cai', '156')`, [
        o.orgId, item, o.entity, `H-${item.slice(0, 8)}`,
      ]);
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, crm_order_id, crm_order_line_no) VALUES ($1, $2, $3, $4, -1, 'crm_order_line', $5, 1)`,
        [o.orgId, o.entity, item, date, orderId],
      );
    });

  // The stock an invoice's own line took out, for a sale with no order.
  const shipLine = (o: Org, documentId: string, date: string) =>
    admin(async (c) => {
      const item = randomUUID();
      await c.query(`INSERT INTO ludy_finance.stock_item (org_id, id, legal_entity_id, code, name, unit, stock_account) VALUES ($1, $2, $3, $4, 'Hang hoa', 'cai', '156')`, [
        o.orgId, item, o.entity, `H-${item.slice(0, 8)}`,
      ]);
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt) VALUES ($1, $2, $3, $4, -1, 'document_line', $5, 1, 1)`,
        [o.orgId, o.entity, item, date, documentId],
      );
    });

  // An issued e-invoice draft with a sale date of its own. The states a draft goes through are not under test, so the fixture is written with the triggers off.
  const issuedDraft = (o: Org, input: { symbol: string; number: string; date: string; saleDate: string; total: string }) =>
    admin(async (c) => {
      const series = randomUUID();
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`INSERT INTO ludy_finance.einvoice_series (org_id, id, legal_entity_id, provider, template_no, symbol) VALUES ($1, $2, $3, 'sandbox', '1', $4)`, [
        o.orgId, series, o.entity, input.symbol,
      ]);
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft
           (org_id, legal_entity_id, state, series_id, invoice_date, sale_date, late_reason, buyer_kind, subtotal, vat_amount, total, provider_ref, issued_number, issued_at, submitted_at)
         VALUES ($1, $2, 'issued', $3, $4, $5, 'Lap hoa don tre', 'business', $6, 0, $6, 'ref-1', $7, pg_catalog.now(), pg_catalog.now())`,
        [o.orgId, o.entity, series, input.date, input.saleDate, input.total, input.number.padStart(8, '0')],
      );
      await c.query('COMMIT');
    });

  // A supporting file a person routed to the invoice from the intake screen.
  const attachDocument = (o: Org, documentId: string) =>
    admin(async (c) => {
      const [file, batch] = [randomUUID(), randomUUID()];
      const sha = createHash('sha256').update(file).digest('hex');
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by) VALUES ($1, $2, $3, $4, 'nghiem-thu.pdf', 'application/pdf', 1024, 'upload', $5)`,
        [o.orgId, file, sha, `org/${o.orgId}/${sha}`, o.owner],
      );
      await c.query(`INSERT INTO ludy_finance.intake_batch (org_id, id, legal_entity_id, status, created_by) VALUES ($1, $2, $3, 'completed', $4)`, [o.orgId, batch, o.entity, o.owner]);
      await c.query(
        `INSERT INTO ludy_finance.intake_item (org_id, legal_entity_id, batch_id, file_id, filename, content_type, status, target_kind, routed_entity_id, created_by)
         VALUES ($1, $2, $3, $4, 'nghiem-thu.pdf', 'application/pdf', 'routed', 'supporting_doc', $5, $6)`,
        [o.orgId, o.entity, batch, file, documentId, o.owner],
      );
    });

  // A receipt that names the invoice it pays, through the real proposal and approval.
  async function receive(o: Org, documentId: string, date: string, amount: string): Promise<void> {
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${randomUUID().slice(0, 8)}@vat-cut.test`, name: null });
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, member]));
    const ctx = (userId: string) => ({ actor: asUser(userId), orgId: o.orgId, idempotencyKey: randomUUID() });
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_receipt',
          date,
          cashAccount: '1111',
          partyId: o.customer,
          description: 'Khach tra tien hoa don',
          lines: [{ account: '131', amount }],
          invoiceAllocations: [{ documentId, amount }],
          legalEntityId: o.entity,
        },
      },
      ctx(member),
    );
    const { revision } = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id: proposalId, revision }, ctx(o.owner));
  }

  const audit = (o: Org, month: string) =>
    rt.query<TaxRiskAuditReport>('finance.tax_risk_audit.period', { month, legalEntityId: o.entity }, { actor: asUser(o.owner), orgId: o.orgId });
  const finding = (r: TaxRiskAuditReport, code: string) => r.findings.find((f) => f.code === code);
  const listed = (r: TaxRiskAuditReport, code: string) => (r.vatCutTransition?.invoices ?? []).filter((i) => i.findingCode === code).map((i) => i.id);

  // An ordinary autumn: 10 million a month in the second half.
  async function ordinaryAutumn(o: Org): Promise<void> {
    for (const [i, month] of ['2026-09', '2026-10', '2026-11'].entries()) await sale(o, { number: String(i + 1), date: `${month}-20`, subtotal: '10000000', rate: '8' });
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
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('flags a late December spike against the same days of the months before, as a low finding', async () => {
    const o = await makeOrg();
    await ordinaryAutumn(o);
    await sale(o, { number: '10', date: '2026-12-05', subtotal: '500000000', rate: '8' });
    expect(finding(await audit(o, '2026-12'), 'vat_cut_late_spike')).toBeUndefined();

    await sale(o, { number: '11', date: '2026-12-28', subtotal: '90000000', rate: '8' });
    const report = await audit(o, '2026-12');
    expect(finding(report, 'vat_cut_late_spike')).toMatchObject({ pair: 'invoices_vat', severity: 'low', hardBlocker: false, count: 1 });
    expect(report.vatCutTransition).toMatchObject({ stage: 'before', endDate: '2026-12-31', truncated: false });
    expect(report.vatCutTransition?.spike).toMatchObject({ lateCount: 1, baselineMonths: 3, baselineCount: '1' });
    expect(money(report.vatCutTransition?.spike?.lateValue ?? '0').toFixed(0)).toBe('90000000');
    expect(money(report.vatCutTransition?.spike?.baselineValue ?? '0').toFixed(0)).toBe('10000000');
    // An ordinary month before the last one of the rate has no such block.
    expect((await audit(o, '2026-11')).vatCutTransition).toBeUndefined();
  });

  it('flags a new 8% invoice dated in January, and not the corrections of a December one or a late invoice of a December sale', async () => {
    const o = await makeOrg();
    const fresh = await sale(o, { series: 'C27TAA', number: '1', date: '2027-01-01', subtotal: '1000000', rate: '8' });
    await sale(o, { series: 'C27TAA', number: '2', date: '2027-01-05', subtotal: '200000', rate: '8', correction: { kind: 'adjustment', number: '900', date: '2026-12-20' } });
    await sale(o, { series: 'C27TAA', number: '3', date: '2027-01-06', subtotal: '3000000', rate: '8', correction: { kind: 'replacement', number: '901', date: '2026-12-21' } });
    await sale(o, { series: 'C27TAA', number: '4', date: '2027-01-06', subtotal: '4000000', rate: '10' });
    const late = await sale(o, { series: 'C27TAA', number: '5', date: '2027-01-04', subtotal: '5000000', rate: '8' });
    await issuedDraft(o, { symbol: 'C27TAA', number: '5', date: '2027-01-04', saleDate: '2026-12-30', total: '5400000' });

    const january = await audit(o, '2027-01');
    expect(finding(january, 'vat_cut_rate_after_end')).toMatchObject({ severity: 'high', hardBlocker: false, count: 1 });
    expect(listed(january, 'vat_cut_rate_after_end')).toEqual([fresh]);
    // The late invoice keeps its rate, and its two dates are shown for a person to check.
    expect(listed(january, 'vat_cut_timing_mismatch')).toEqual([late]);
    expect(january.vatCutTransition?.invoices.find((i) => i.id === late)).toMatchObject({ reference: 'C27TAA 5', invoiceDate: '2027-01-04', relatedDate: '2026-12-30' });

    // The rate is still checked once the month after has passed.
    const february = await sale(o, { series: 'C27TAA', number: '6', date: '2027-02-10', subtotal: '1000000', rate: '8' });
    const after = await audit(o, '2027-02');
    expect(after.vatCutTransition?.stage).toBe('later');
    expect(listed(after, 'vat_cut_rate_after_end')).toEqual([february]);
  });

  it('flags an invoice whose delivery is on the other side of the end', async () => {
    const o = await makeOrg();
    const [across, same] = [randomUUID(), randomUUID()];
    await deliver(o, across, '2027-01-02');
    await deliver(o, same, '2026-12-29');
    const early = await sale(o, { number: '1', date: '2026-12-30', subtotal: '1000000', rate: '8', orderId: across });
    await sale(o, { number: '2', date: '2026-12-30', subtotal: '1000000', rate: '8', orderId: same });
    // At 10% the end of the reduction changes nothing for a December invoice.
    const standard = randomUUID();
    await deliver(o, standard, '2027-01-02');
    await sale(o, { number: '3', date: '2026-12-30', subtotal: '1000000', rate: '10', orderId: standard });
    const report = await audit(o, '2026-12');
    expect(finding(report, 'vat_cut_timing_mismatch')).toMatchObject({ severity: 'medium', hardBlocker: false, count: 1 });
    expect(listed(report, 'vat_cut_timing_mismatch')).toEqual([early]);
    expect(report.vatCutTransition?.invoices[0]?.relatedDate).toBe('2027-01-02');
  });

  it('asks for a payment or a document on a high-value invoice near the end, until one is linked', async () => {
    const o = await makeOrg();
    const order = randomUUID();
    await deliver(o, order, '2026-12-20');
    const bare = await sale(o, { number: '1', date: '2026-12-20', subtotal: '30000000', rate: '8' });
    const paid = await sale(o, { number: '2', date: '2026-12-21', subtotal: '40000000', rate: '8' });
    const filed = await sale(o, { number: '3', date: '2026-12-22', subtotal: '50000000', rate: '8' });
    await sale(o, { number: '4', date: '2026-12-22', subtotal: '60000000', rate: '8', orderId: order });
    await sale(o, { number: '5', date: '2026-12-22', subtotal: '10000000', rate: '8' });
    await sale(o, { number: '6', date: '2026-12-10', subtotal: '70000000', rate: '8' });
    const shipped = await sale(o, { number: '7', date: '2026-12-23', subtotal: '80000000', rate: '8' });
    await shipLine(o, shipped, '2026-12-23');
    expect(new Set(listed(await audit(o, '2026-12'), 'vat_cut_missing_evidence'))).toEqual(new Set([bare, paid, filed]));

    await receive(o, paid, '2026-12-25', '43200000');
    await attachDocument(o, filed);
    const report = await audit(o, '2026-12');
    expect(finding(report, 'vat_cut_missing_evidence')).toMatchObject({ severity: 'medium', hardBlocker: false, count: 1 });
    expect(listed(report, 'vat_cut_missing_evidence')).toEqual([bare]);
  });

  it('reads only the legal entity asked for, and never another tenant', async () => {
    const mine = await makeOrg();
    const second = await addEntity(mine);
    const other = await makeOrg();
    const ids = new Map<Org, string>();
    for (const o of [second, other]) ids.set(o, await sale(o, { series: 'C27TAA', number: '1', date: '2027-01-08', subtotal: '90000000', rate: '8' }));

    const clean = await audit(mine, '2027-01');
    expect(clean.findings.filter((f) => f.code.startsWith('vat_cut_'))).toEqual([]);
    expect(clean.vatCutTransition?.invoices).toEqual([]);
    for (const o of [second, other]) expect(listed(await audit(o, '2027-01'), 'vat_cut_rate_after_end')).toEqual([ids.get(o)]);
    // A member of one tenant cannot name the other's entity.
    const foreign = await rt
      .query<TaxRiskAuditReport>('finance.tax_risk_audit.period', { month: '2027-01', legalEntityId: other.entity }, { actor: asUser(mine.owner), orgId: mine.orgId })
      .then((r) => listed(r, 'vat_cut_rate_after_end'), () => []);
    expect(foreign).toEqual([]);
  });
});
