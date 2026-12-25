// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Customer Invoice Templates & Idempotent Draft Generator (Wave 25-5; Refs #12904) on PostgreSQL 17:
// - Template CRUD (set create/update, list, remove), RBAC (owner/admin write, member/viewer read), user-only guard,
//   PII safety (label never in audit_event or save receipt), multi-currency decimal.js totals (VND + USD), and
//   cross-tenant / legal-entity isolation.
// - finance.recurring_invoice.generate_drafts: creates UNISSUED sales invoice drafts (state = 'draft') and optional
//   pending payment-collection intent drafts (status = 'pending'); NEVER auto-issues e-invoices or posts journal entries.
//   Verifies idempotency per (org_id, template_id, period_ym) and quarterly period eligibility.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  FinanceRecurringInvoiceGenerateDraftsResult,
  FinanceRecurringInvoiceTemplateRemoved,
  FinanceRecurringInvoiceTemplateSaved,
  FinanceRecurringInvoiceTemplatesList,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('recurring customer invoice templates & draft generator (Wave 25-5)', () => {
  const dbName = `ludy_test_recurring_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@recurring-inv.test`,
      name: null,
    });

  type Org = {
    orgId: string;
    owner: string;
    adminUser: string;
    member: string;
    viewer: string;
    entity: string;
    partyId: string;
    personPartyId: string;
  };

  async function makeOrg(baseCurrency = 'VND', countryCode = 'VN'): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Hoa don Dinh ky ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    const partyId = randomUUID();
    const personPartyId = randomUUID();
    await admin(async (c) => {
      if (baseCurrency !== 'VND' || countryCode !== 'VN') {
        const localizationPack = countryCode === 'VN' ? 'vn' : 'global';
        await c.query(
          'UPDATE ludy_kernel.tenant SET base_currency = $2, country_code = $3, localization_pack = $4 WHERE org_id = $1',
          [orgId, baseCurrency, countryCode, localizationPack],
        );
      }
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email) VALUES
          ($1, $2, 'organization', 'Khach hang A', '0312345678', 'billing@khachhang-a.test'),
          ($1, $3, 'person', 'Nguyen Van B', NULL, 'person-b@khachhang.test')`,
        [orgId, partyId, personPartyId],
      );
    });
    const entity = await admin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
          .rows[0]?.id as string,
    );
    return { orgId, owner, adminUser, member, viewer, entity, partyId, personPartyId };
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
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('supports template CRUD, multi-currency decimal.js totals, structural-only audit, and RBAC', async () => {
    const org = await makeOrg();

    // Member cannot create templates (owner/admin only).
    await expect(
      rt.execute(
        'finance.recurring_invoice_template.set',
        {
          partyId: org.partyId,
          label: 'Blocked member template',
          frequency: 'monthly',
          dayOfMonth: 5,
          currency: 'VND',
          lines: [{ description: 'Retainer', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
        },
        { actor: asUser(org.member), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // VN org rejects foreign currency template that cannot be issued under VN e-invoice rules.
    await expect(
      rt.execute(
        'finance.recurring_invoice_template.set',
        {
          partyId: org.partyId,
          label: 'Foreign USD template in VND org',
          frequency: 'monthly',
          dayOfMonth: 5,
          currency: 'USD',
          lines: [{ description: 'SaaS seat', quantity: '1', unitPrice: '49.95', vatRate: '0%' }],
        },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'UNSUPPORTED_CURRENCY' });

    // Owner creates VND monthly template.
    const vndSaved = await rt.execute<FinanceRecurringInvoiceTemplateSaved>(
      'finance.recurring_invoice_template.set',
      {
        partyId: org.partyId,
        label: 'Phi bao tri hang thang - Nguyen Van Secret',
        frequency: 'monthly',
        dayOfMonth: 31,
        currency: 'VND',
        autoPaymentLink: true,
        lines: [{ description: 'Dich vu bao tri', quantity: '1', unitPrice: '5000000', vatRate: '10%' }],
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(vndSaved.id).toBeTruthy();
    expect(vndSaved.legalEntityId).toBe(org.entity);

    // Viewer can list templates and see clamped invoiceDate + exact decimal.js totals.
    const listed = await rt.query<FinanceRecurringInvoiceTemplatesList>(
      'finance.recurring_invoice_templates.list',
      { month: '2026-02' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(listed.templates).toHaveLength(1);
    const vndRow = listed.templates[0];
    expect(vndRow?.total).toBe('5500000');
    expect(vndRow?.invoiceDate).toBe('2026-02-28');
    expect(vndRow?.dueInPeriod).toBe(true);

    // Structural-only audit event: PII label must NEVER appear in audit_event detail.
    const audits = await admin((c) =>
      c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.recurring_invoice_template.set' AND outcome = 'ok'`,
        [org.orgId],
      ),
    );
    expect(audits.rows.length).toBe(1);
    expect(JSON.stringify(audits.rows)).not.toContain('Nguyen Van Secret');

    // Global USD org supports USD quarterly template at 9% international tax rate with decimal.js rounding and off-quarter skip.
    const usdOrg = await makeOrg('USD', 'US');
    const usdSaved = await rt.execute<FinanceRecurringInvoiceTemplateSaved>(
      'finance.recurring_invoice_template.set',
      {
        partyId: usdOrg.partyId,
        label: 'Quarterly SaaS Subscription',
        frequency: 'quarterly',
        dayOfMonth: 15,
        currency: 'USD',
        autoPaymentLink: false,
        lines: [{ description: 'SaaS seat', quantity: '3', unitPrice: '49.95', vatRate: '9%' }],
      },
      { actor: asUser(usdOrg.adminUser), orgId: usdOrg.orgId },
    );
    const usdList = await rt.query<FinanceRecurringInvoiceTemplatesList>(
      'finance.recurring_invoice_templates.list',
      { month: '2026-02' },
      { actor: asUser(usdOrg.viewer), orgId: usdOrg.orgId },
    );
    expect(usdList.templates[0]?.subtotal).toBe('149.85');
    expect(usdList.templates[0]?.vatAmount).toBe('13.49');
    expect(usdList.templates[0]?.total).toBe('163.34');
    expect(usdList.templates[0]?.dueInPeriod).toBe(false);

    // Explicit templateIds in an off-quarter month is still skipped with not_due_in_period.
    const offQuarterRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-02', templateIds: [usdSaved.id] },
      { actor: asUser(usdOrg.member), orgId: usdOrg.orgId },
    );
    expect(offQuarterRun.created).toHaveLength(0);
    expect(offQuarterRun.skipped).toEqual([
      { templateId: usdSaved.id, reason: 'not_due_in_period', einvoiceDraftId: null },
    ]);

    // Quarter-start month (2026-04) generates the USD 9%-tax draft cleanly.
    const onQuarterRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-04', templateIds: [usdSaved.id] },
      { actor: asUser(usdOrg.member), orgId: usdOrg.orgId },
    );
    expect(onQuarterRun.created).toHaveLength(1);
    expect(onQuarterRun.created[0]?.total).toBe('163.34');

    // Remove works for admin.
    const removed = await rt.execute<FinanceRecurringInvoiceTemplateRemoved>(
      'finance.recurring_invoice_template.remove',
      { id: usdSaved.id },
      { actor: asUser(usdOrg.adminUser), orgId: usdOrg.orgId },
    );
    expect(removed.id).toBe(usdSaved.id);
  });

  it('generates idempotent unissued drafts + pending payment links, never auto-issues or posts, and enforces tenant isolation', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();

    const tplA = await rt.execute<FinanceRecurringInvoiceTemplateSaved>(
      'finance.recurring_invoice_template.set',
      {
        partyId: orgA.partyId,
        label: 'Monthly Advisory',
        frequency: 'monthly',
        dayOfMonth: 10,
        currency: 'VND',
        autoPaymentLink: true,
        lines: [{ description: 'Tu van ke toan', quantity: '1', unitPrice: '10000000', vatRate: '8%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Cross-tenant isolation: Org B cannot list or remove Org A's template.
    const orgBList = await rt.query<FinanceRecurringInvoiceTemplatesList>(
      'finance.recurring_invoice_templates.list',
      { month: '2026-04' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(orgBList.templates).toHaveLength(0);
    await expect(
      rt.execute(
        'finance.recurring_invoice_template.remove',
        { id: tplA.id },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Generate drafts for 2026-04 as member.
    const firstRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-04' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(firstRun.created).toHaveLength(1);
    expect(firstRun.skipped).toHaveLength(0);
    expect(firstRun.failed).toHaveLength(0);
    const createdItem = firstRun.created[0]!;
    expect(createdItem.total).toBe('10800000');
    expect(createdItem.paymentCollectionIntentId).toBeTruthy();

    // HARD SAFETY INVARIANT: draft must remain 'draft' (NEVER 'issued'), payment intent 'pending', and 0 journal_entry rows.
    const safety = await admin(async (c) => {
      const draft = await c.query<{ state: string; total: string }>(
        'SELECT state, total::text FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2',
        [orgA.orgId, createdItem.einvoiceDraftId],
      );
      const intent = await c.query<{ status: string; amount: string }>(
        'SELECT status, amount::text FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2',
        [orgA.orgId, createdItem.paymentCollectionIntentId],
      );
      const journals = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1',
        [orgA.orgId],
      );
      return { draft: draft.rows[0], intent: intent.rows[0], journalCount: Number(journals.rows[0]?.n ?? 0) };
    });
    expect(safety.draft?.state).toBe('draft');
    expect(safety.intent?.status).toBe('pending');
    expect(safety.journalCount).toBe(0);

    // Second run for the same month is idempotent (skips with already_generated).
    const secondRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-04' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(secondRun.created).toHaveLength(0);
    expect(secondRun.skipped).toEqual([
      { templateId: tplA.id, reason: 'already_generated', einvoiceDraftId: createdItem.einvoiceDraftId },
    ]);

    // Deleting the generated draft allows regenerating for the same period while keeping generation table append-only.
    await admin((c) =>
      c.query('DELETE FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        createdItem.einvoiceDraftId,
      ]),
    );
    const listAfterDelete = await rt.query<FinanceRecurringInvoiceTemplatesList>(
      'finance.recurring_invoice_templates.list',
      { month: '2026-04' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(listAfterDelete.templates[0]?.generationStatus).toBe('not_generated');
    expect(listAfterDelete.templates[0]?.einvoiceDraftId).toBeNull();

    const regenRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-04' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(regenRun.created).toHaveLength(1);
    expect(regenRun.created[0]?.einvoiceDraftId).not.toBe(createdItem.einvoiceDraftId);
    const oldIntentStatus = await admin((c) =>
      c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2',
        [orgA.orgId, createdItem.paymentCollectionIntentId],
      ),
    );
    expect(oldIntentStatus.rows[0]?.status).toBe('cancelled');

    // Person party maps to buyer_kind = 'individual'.
    const personTpl = await rt.execute<FinanceRecurringInvoiceTemplateSaved>(
      'finance.recurring_invoice_template.set',
      {
        partyId: orgA.personPartyId,
        label: 'Personal Retainer',
        frequency: 'monthly',
        dayOfMonth: 12,
        currency: 'VND',
        autoPaymentLink: false,
        lines: [{ description: 'Tu van ca nhan', quantity: '1', unitPrice: '2000000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const personRun = await rt.execute<FinanceRecurringInvoiceGenerateDraftsResult>(
      'finance.recurring_invoice.generate_drafts',
      { month: '2026-05', templateIds: [personTpl.id] },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(personRun.created).toHaveLength(1);
    const personDraft = await admin((c) =>
      c.query<{ buyer_kind: string }>('SELECT buyer_kind FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        personRun.created[0]!.einvoiceDraftId,
      ]),
    );
    expect(personDraft.rows[0]?.buyer_kind).toBe('individual');
  });
});
