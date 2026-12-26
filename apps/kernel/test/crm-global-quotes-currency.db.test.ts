// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode multi-currency Quotes, Sales Orders, and bilingual Quote PDF (#11194) on PostgreSQL 17:
// - USD / global org defaults quotes to USD and 0% VAT, computes cent-accurate Decimal line totals,
//   freezes currency after send via ludy_crm.quote_guard, exposes currency + localizationPack in
//   quote_link_view, stamps deterministic English PDF sha256, enqueues English USD quote email,
//   propagates USD to accepted Sales Orders, converts Global USD orders into USD sales invoice drafts while
//   rejecting cross-currency handoffs cleanly, and groups mixed-currency reports without ever summing across currencies.
// - VND / vn org preserves default VND currency, 10% VAT, zero-decimal rounding, Vietnamese PDF sha256,
//   and single-currency report output.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type Deal,
  type EInvoiceDraft,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteDefaults,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteReport,
  type QuoteSent,
  type SalesOrder,
  type SalesOrderHandoff,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { crmCommands, crmQueries, renderQuotePdf, type QuoteDocumentData } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { quoteView } from '../src/quote-link.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('crm global mode multi-currency quotes and sales orders on PostgreSQL (#11194)', () => {
  const dbName = `ludy_test_crm_global_quotes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@global-quote.test`,
      name: null,
    });

  async function setupOrg(opts: { baseCurrency: string; localizationPack: 'vn' | 'global'; name: string }) {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), opts.name);
    await admin((c) =>
      c.query('UPDATE ludy_kernel.tenant SET base_currency = $2, localization_pack = $3 WHERE org_id = $1', [
        orgId,
        opts.baseCurrency,
        opts.localizationPack,
      ]),
    );
    const member = await person('member');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    const party = (name: string, email: string | null = null) =>
      admin((c) =>
        c
          .query<{ id: string }>(
            "INSERT INTO ludy_kernel.party (org_id, name, kind, email, address) VALUES ($1, $2, 'organization', $3, '100 Main St') RETURNING id",
            [orgId, name, email],
          )
          .then((r) => r.rows[0]!.id),
      );
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) => rt.query<T>(command, input, { actor: asUser(user), orgId });
    const newDeal = async (partyId: string, title: string) => {
      await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
      return exec<Deal>(member, 'crm.deal.create', { partyId, title, amount: '5000', expectedClose: '2027-12-31' });
    };
    return { orgId, owner, member, party, exec, query, newDeal };
  }

  async function asTenant<T>(orgId: string, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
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
      commands: [...kernelCommands, ...crmCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('defaults to USD / 0% VAT on global orgs, stamps English PDF sha256, freezes currency, propagates USD to Sales Orders, and groups mixed reports', async () => {
    const o = await setupOrg({ baseCurrency: 'USD', localizationPack: 'global', name: 'Acme Global LLC' });
    const partyId = await o.party('Northwind Inc.', 'buyer@northwind.test');
    const deal = await o.newDeal(partyId, 'Annual Advisory Plan');

    // 1. Defaults reflect org baseCurrency and global 0% VAT.
    const defaults = await o.query<QuoteDefaults>(o.member, 'crm.quote.defaults', { partyId });
    expect(defaults).toMatchObject({
      defaultVat: '0%',
      baseCurrency: 'USD',
      localizationPack: 'global',
    });

    // 2. Creating a draft defaults currency to USD and computes cent-accurate Decimal totals.
    const created = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: deal.id, lines: [] });
    expect(created.currency).toBe('USD');
    const saved = await o.exec<Quote>(o.member, 'crm.quote.save', {
      quoteId: created.id,
      version: created.version,
      lines: [
        {
          kind: 'item',
          description: 'Pro seats',
          unit: 'seat',
          quantity: '2',
          unitPrice: '49.99',
          vatRate: '0%',
        },
      ],
    });
    expect(saved.currency).toBe('USD');
    expect(saved.subtotal).toBe('99.98');
    expect(saved.vatAmount).toBe('0');
    expect(saved.total).toBe('99.98');

    // 3. Sending by link stamps sent_pdf_sha256 and sent_localization_pack matching renderQuotePdf for USD / global and exposes metadata on public view.
    const sent = await o.exec<QuoteSent>(o.member, 'crm.quote.send', {
      quoteId: saved.id,
      version: saved.version,
      via: 'link',
    });
    expect(sent.quote.currency).toBe('USD');
    const createdLink = await o.exec<QuoteLinkCreated>(o.member, 'crm.quote.create_link', { quoteId: saved.id });
    expect(createdLink.token).toBeTruthy();

    const docData = await o.query<QuoteDocumentData>(o.member, 'crm.quote.document', { quoteId: saved.id });
    expect(docData.currency).toBe('USD');
    expect(docData.localizationPack).toBe('global');
    const renderedSha = sha256Hex(renderQuotePdf(docData));
    const dbSha = await admin((c) =>
      c.query<{ sent_pdf_sha256: string | null; currency: string; sent_localization_pack: string | null }>(
        'SELECT sent_pdf_sha256, currency, sent_localization_pack FROM ludy_crm.quote WHERE org_id = $1 AND id = $2',
        [o.orgId, saved.id],
      ),
    );
    expect(dbSha.rows[0]).toEqual({ sent_pdf_sha256: renderedSha, currency: 'USD', sent_localization_pack: 'global' });

    const publicView = (await quoteView(rt, { token: createdLink.token })) as QuoteDocument;
    expect(publicView).toMatchObject({
      currency: 'USD',
      localizationPack: 'global',
    });
    expect(money(publicView.total).toFixed()).toBe('99.98');

    // 4. ludy_crm.quote_guard freezes currency after send even via direct tenant UPDATE.
    await expect(
      asTenant(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_crm.quote SET currency = 'EUR' WHERE org_id = $1 AND id = $2", [o.orgId, saved.id]),
      ),
    ).rejects.toThrow();

    // 5. Accepting the USD quote produces a USD Sales Order and valid USD handoff; Global USD org drafts a USD sales invoice
    // with exact cent rounding while rejecting cross-currency handoffs cleanly (#12740).
    const decided = await o.exec<QuoteDecided>(o.member, 'crm.quote.accept', {
      quoteId: saved.id,
      version: sent.quote.version,
      acceptedOn: vietnamToday(),
      acceptedVia: 'email',
    });
    expect(decided.orderId).toBeTruthy();
    const order = await o.query<SalesOrder>(o.member, 'crm.sales_order.get', { orderId: decided.orderId! });
    expect(order.currency).toBe('USD');
    expect(order.total).toBe('99.98');

    const handoff = await o.query<SalesOrderHandoff>(o.member, 'crm.sales_order.handoff', { orderId: decided.orderId! });
    expect(handoff.currency).toBe('USD');
    const usdDraft = await o.exec<EInvoiceDraft>(o.owner, 'finance.einvoice.draft_from_order', { handoff });
    expect(usdDraft.currency).toBe('USD');
    expect(usdDraft.subtotal).toBe('99.98');
    expect(usdDraft.vatAmount).toBe('0');
    expect(usdDraft.total).toBe('99.98');
    expect(usdDraft.issues).toEqual([]);
    await expect(
      o.exec(o.owner, 'finance.einvoice.draft_from_order', { handoff: { ...handoff, currency: 'EUR' } }),
    ).rejects.toMatchObject({ code: 'EINVOICE_CURRENCY_UNSUPPORTED', status: 422 });

    // 6. Second quote in EUR sent by email enqueues English EUR email and revises preserving EUR.
    const eurDraft = await o.exec<Quote>(o.member, 'crm.quote.save', {
      dealId: deal.id,
      currency: 'EUR',
      lines: [
        {
          kind: 'item',
          description: 'EU onboarding',
          unit: 'day',
          quantity: '1',
          unitPrice: '500.00',
          vatRate: '0%',
        },
      ],
    });
    expect(eurDraft.currency).toBe('EUR');
    const eurSent = await o.exec<QuoteSent>(o.member, 'crm.quote.send', {
      quoteId: eurDraft.id,
      version: eurDraft.version,
      via: 'email',
      to: 'buyer@northwind.test',
    });
    const mailRow = await admin((c) =>
      c.query<{ subject: string; payload: Record<string, unknown> }>(
        "SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'crm.quote.send' AND source_id = $2",
        [o.orgId, eurDraft.id],
      ),
    );
    expect(mailRow.rows[0]?.subject).toBe(`Quote ${eurSent.quote.number} from Acme Global LLC`);
    expect(mailRow.rows[0]?.payload).toMatchObject({ lang: 'en', currency: 'EUR', total: '500' });

    const revised = await o.exec<Quote>(o.member, 'crm.quote.revise', { quoteId: eurDraft.id });
    expect(revised.currency).toBe('EUR');

    // 7. Mixed-currency report groups USD first (org baseCurrency) then EUR without summing across currencies,
    // and keeps top-level counts/totals consistently scoped to USD while `byCurrency` carries all currencies.
    const report = await o.query<QuoteReport>(o.member, 'crm.quote.report', { days: null });
    expect(report.mixedCurrencies).toBe(true);
    expect(report.currency).toBeNull();
    expect(report.sent).toEqual({ count: 1, total: '99.98' });
    expect(report.byCurrency?.map((g) => g.currency)).toEqual(['USD', 'EUR']);
    expect(report.byCurrency?.[0]).toMatchObject({
      currency: 'USD',
      sent: { count: 1, total: '99.98' },
    });
    expect(report.byCurrency?.[1]).toMatchObject({
      currency: 'EUR',
      sent: { count: 1, total: '500' },
    });

    // 8. Legacy sent quotes with NULL sent_localization_pack stay locked to 'vn' on global orgs
    // so historical sent_pdf_sha256 digests and public pages never flip after switching packs.
    await admin((c) =>
      c.query('UPDATE ludy_crm.quote SET sent_localization_pack = NULL WHERE org_id = $1 AND id = $2', [o.orgId, saved.id]),
    );
    const legacyDoc = await o.query<QuoteDocumentData>(o.member, 'crm.quote.document', { quoteId: saved.id });
    expect(legacyDoc.localizationPack).toBe('vn');
    const legacyPublicView = (await quoteView(rt, { token: createdLink.token })) as QuoteDocument;
    expect(legacyPublicView.localizationPack).toBe('vn');

    // 9. Quote suggest_source passes the deal amount when quote currency matches the deal's currency,
    // and omits it when the quote currency differs so cross-currency amounts never leak into AI grounding.
    const suggestUsd = await o.query<{ currency?: string; dealAmount: string | null }>(o.member, 'crm.quote.suggest_source', {
      dealId: deal.id,
      currency: 'USD',
    });
    expect(suggestUsd.currency).toBe('USD');
    expect(suggestUsd.dealAmount).toBe('5000');

    const suggestEur = await o.query<{ currency?: string; dealAmount: string | null }>(o.member, 'crm.quote.suggest_source', {
      dealId: deal.id,
      currency: 'EUR',
    });
    expect(suggestEur.currency).toBe('EUR');
    expect(suggestEur.dealAmount).toBeNull();

    // 10. Explicit VND deal on a USD Global org must keep VND on new quotes and default suggest_source (#11549).
    const vndDeal = await o.exec<Deal>(o.member, 'crm.deal.create', {
      partyId,
      title: 'Vietnam Local Implementation',
      amount: '5000000',
      currency: 'VND',
      expectedClose: '2027-12-31',
    });
    expect(vndDeal.currency).toBe('VND');

    const vndQuote = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: vndDeal.id, lines: [] });
    expect(vndQuote.currency).toBe('VND');

    const vndSaved = await o.exec<Quote>(o.member, 'crm.quote.save', {
      quoteId: vndQuote.id,
      version: vndQuote.version,
      lines: [
        {
          kind: 'item',
          description: 'Local onboarding',
          unit: 'pkg',
          quantity: '3',
          unitPrice: '333.5',
          vatRate: '10%',
        },
      ],
    });
    expect(vndSaved.currency).toBe('VND');
    expect(vndSaved.subtotal).toBe('1001');
    expect(vndSaved.vatAmount).toBe('100');
    expect(vndSaved.total).toBe('1101');

    // Explicit input.currency still overrides deal.currency when caller chooses another currency.
    const overrideEur = await o.exec<Quote>(o.member, 'crm.quote.save', {
      dealId: vndDeal.id,
      currency: 'EUR',
      lines: [],
    });
    expect(overrideEur.currency).toBe('EUR');

    // Default suggest_source on the explicit VND deal preserves VND currency and grounds the VND dealAmount.
    const suggestVndDefault = await o.query<{ currency?: string; dealAmount: string | null }>(o.member, 'crm.quote.suggest_source', {
      dealId: vndDeal.id,
    });
    expect(suggestVndDefault.currency).toBe('VND');
    expect(suggestVndDefault.dealAmount).toBe('5000000');
  });

  it('preserves VND / 10% VAT / Vietnamese PDF and single-currency reports for vn orgs', async () => {
    const o = await setupOrg({ baseCurrency: 'VND', localizationPack: 'vn', name: 'Công ty Ánh Dương' });
    const partyId = await o.party('Công ty Minh Khang');
    const deal = await o.newDeal(partyId, 'Gói kế toán năm');

    const defaults = await o.query<QuoteDefaults>(o.member, 'crm.quote.defaults', { partyId });
    expect(defaults).toMatchObject({
      defaultVat: '10%',
      baseCurrency: 'VND',
      localizationPack: 'vn',
    });

    const created = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: deal.id, lines: [] });
    expect(created.currency).toBe('VND');
    const saved = await o.exec<Quote>(o.member, 'crm.quote.save', {
      quoteId: created.id,
      version: created.version,
      lines: [
        {
          kind: 'item',
          description: 'Dịch vụ kế toán',
          unit: 'gói',
          quantity: '3',
          unitPrice: '333.5',
          vatRate: '10%',
        },
      ],
    });
    // Zero-decimal VND rounding: 3 * 333.5 = 1000.5 -> 1001, 10% VAT -> 100, total -> 1101.
    expect(saved.currency).toBe('VND');
    expect(saved.subtotal).toBe('1001');
    expect(saved.vatAmount).toBe('100');
    expect(saved.total).toBe('1101');

    const sent = await o.exec<QuoteSent>(o.member, 'crm.quote.send', {
      quoteId: saved.id,
      version: saved.version,
      via: 'link',
    });
    const createdLink = await o.exec<QuoteLinkCreated>(o.member, 'crm.quote.create_link', { quoteId: saved.id });
    const publicView = (await quoteView(rt, { token: createdLink.token })) as QuoteDocument;
    expect(publicView).toMatchObject({ currency: 'VND', localizationPack: 'vn' });
    expect(money(publicView.total).toFixed()).toBe('1101');

    const decided = await o.exec<QuoteDecided>(o.member, 'crm.quote.accept', {
      quoteId: saved.id,
      version: sent.quote.version,
      acceptedOn: vietnamToday(),
      acceptedVia: 'phone',
    });
    const order = await o.query<SalesOrder>(o.member, 'crm.sales_order.get', { orderId: decided.orderId! });
    expect(order.currency).toBe('VND');
    const vnHandoff = await o.query<SalesOrderHandoff>(o.member, 'crm.sales_order.handoff', { orderId: decided.orderId! });
    const usdCrossCurrencyHandoff: SalesOrderHandoff = {
      ...vnHandoff,
      currency: 'USD',
      lines: vnHandoff.lines.map((line) => ({
        ...line,
        amount: '1000.5',
        vatAmount: '100.05',
      })),
      subtotal: '1000.5',
      vatAmount: '100.05',
      total: '1100.55',
    };
    await expect(
      o.exec(o.owner, 'finance.einvoice.draft_from_order', { handoff: usdCrossCurrencyHandoff }),
    ).rejects.toMatchObject({ code: 'EINVOICE_CURRENCY_UNSUPPORTED', status: 422 });

    const report = await o.query<QuoteReport>(o.member, 'crm.quote.report', { days: null });
    expect(report.mixedCurrencies).toBe(false);
    expect(report.currency).toBe('VND');
    expect(report.sent).toEqual({ count: 1, total: '1101' });
  });
});
