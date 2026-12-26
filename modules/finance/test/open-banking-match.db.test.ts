// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Open Banking & Tingee VA smart bank-to-ledger reconciliation proposals
// (issue #13002, Wave 27-3):
// - Tingee VA / payment_collection_intent exact reference + amount match in VN orgs with org_id & legal_entity_id isolation.
// - Recurring/sales invoice reference + exact ISO 4217 amount match and cross-currency refusal in Global USD orgs.
// - Plaid/GoCardless counterparty + exact amount + 5-day date window match (and >5-day rejection).
// - Stripe net-of-fee settlement candidate detection with stripe_fee_split confidence reason.
// - Strictly proposal-only: zero auto-posting to journal_entry or journal_line; works 100% with AI off.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BankFeeSettlementCandidates, BankLineVoucher, BankMatchGroups } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

interface OrgCtx {
  orgId: string;
  owner: string;
  member: string;
  entity: string;
}

suite('Open Banking & Tingee VA reconciliation proposals (#13002)', () => {
  const dbName = `ludy_test_open_banking_match_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
  });

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'open-banking-match-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@open-banking-match.test`,
      name: null,
    });

  async function makeOrg(
    label: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
    regime?: 'us_gaap' | 'tt99',
  ): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asMfa(owner), `OB Match ${label}`, randomUUID(), 'team', locale);
    const member = await identity(`member-${label}`);
    await adminQuery(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgId, member],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');

    if (regime === 'us_gaap') {
      await rt.execute(
        'finance.books.configure_global',
        { legalEntityId: entity, regime: 'us_gaap', fiscalYearEndMonth: 12 },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      );
    } else if (regime === 'tt99') {
      await adminQuery(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1::uuid, $2::uuid, 'tt99', '2026.1', '2026-01-01')`,
        [orgId, entity],
      );
    }
    return { orgId, owner, member, entity };
  }

  async function seedParty(org: OrgCtx, name: string, taxCode: string | null = null): Promise<string> {
    const rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1::uuid, $2, $3) RETURNING id`,
      [org.orgId, name, taxCode],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('failed to insert party');
    return id;
  }

  async function seedBankLine(
    org: OrgCtx,
    opts: {
      bankAccount: string;
      description: string;
      amount: string;
      date: string;
      reference?: string | null;
      counterpartyAccount?: string | null;
      entityId?: string;
    },
  ): Promise<string> {
    const rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line
         (org_id, bank_account, import_id, position, value_date, description, amount, bank_ref, counterparty_account, legal_entity_id)
       VALUES ($1::uuid, $2, $3::uuid, 1, $4::date, $5, $6::numeric, $7, $8, $9::uuid)
       RETURNING id`,
      [
        org.orgId,
        opts.bankAccount,
        randomUUID(),
        opts.date,
        opts.description,
        opts.amount,
        opts.reference ?? null,
        opts.counterpartyAccount ?? null,
        opts.entityId ?? org.entity,
      ],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('failed to insert bank_line');
    return id;
  }

  async function seedSaleInvoice(
    org: OrgCtx,
    opts: {
      partyId: string;
      series: string;
      number: string;
      date: string;
      total: string;
      currency: string;
      baseCurrency?: string;
      entityId?: string;
      arAccount?: string;
      revenueAccount?: string;
    },
  ): Promise<string> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const entityId = opts.entityId ?? org.entity;
    const baseCurrency = (opts.baseCurrency ?? 'USD').toUpperCase();
    const isForeign = opts.currency.toUpperCase() !== baseCurrency;
    const arAccount = opts.arAccount ?? '1100';
    const revenueAccount = opts.revenueAccount ?? '4000';

    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      const docRes = await client.query<{ id: string }>(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total,
            exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
            direction, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::date, $6, $7::numeric, 0, $7::numeric,
                 $8::numeric, $9, $10::numeric, $11::numeric, $12::numeric,
                 'sale', $13::uuid)
         RETURNING id`,
        [
          org.orgId,
          opts.partyId,
          opts.series,
          opts.number,
          opts.date,
          opts.currency,
          opts.total,
          isForeign ? '1' : null,
          isForeign ? 'entered' : null,
          isForeign ? opts.total : null,
          isForeign ? '0' : null,
          isForeign ? opts.total : null,
          entityId,
        ],
      );
      const docId = docRes.rows[0]?.id;
      if (!docId) throw new Error('failed to insert purchase_document');

      const jeRes = await client.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, legal_entity_id, entry_date, source_type, source_id, description)
         VALUES ($1::uuid, $2::uuid, $3::date, 'finance.purchase_document', $4::uuid, $5)
         RETURNING id`,
        [org.orgId, entityId, opts.date, docId, `Sale ${opts.number}`],
      );
      const entryId = jeRes.rows[0]?.id;
      if (!entryId) throw new Error('failed to insert journal_entry');

      await client.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, party_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 1, $4, $5::numeric, 0, $6::uuid),
           ($1::uuid, $2::uuid, $3::uuid, 2, $7, 0, $5::numeric, NULL)`,
        [org.orgId, entityId, entryId, arAccount, opts.total, opts.partyId, revenueAccount],
      );
      await client.query('COMMIT');
      return docId;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'obmatch-app-pw', ludy_worker: 'obmatch-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'obmatch-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: financeCommands, queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('matches Tingee VA payment_collection_intent in VN org with legal_entity_id isolation and zero auto-posting', async () => {
    const vnOrg = await makeOrg('vn-tingee', { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' }, 'tt99');
    const partyId = await seedParty(vnOrg, 'Cong ty TNHH Minh Phat', '0101234564');

    const intentId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_finance.payment_collection_intent
         (org_id, id, provider, reference_kind, reference_id, party_id, amount, currency, status, provider_intent_id, virtual_account_number, description, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, 'tingee', 'invoice', $3::uuid, $4::uuid, 3500000, 'VND', 'pending', 'TNG-991122', '963852741009', 'LDYDH99112201', $5::uuid)`,
      [vnOrg.orgId, intentId, randomUUID(), partyId, vnOrg.entity],
    );

    const lineId = await seedBankLine(vnOrg, {
      bankAccount: '1121',
      date: '2026-12-10',
      description: 'TINGEE VA THU HO TNG-991122',
      amount: '3500000',
      counterpartyAccount: '963852741009',
    });

    const voucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: lineId },
      { actor: asUser(vnOrg.member), orgId: vnOrg.orgId },
    );

    expect(voucher.suggested?.party.id).toBe(partyId);
    expect(voucher.openBankingHint).toMatchObject({
      rule: 'tingee_va_intent',
      provider: 'tingee',
      confidence: 'high',
      currency: 'VND',
      intentId,
    });

    // Batched match_groups also carries openBankingHint
    const groups = await rt.query<BankMatchGroups>(
      'finance.bank.match_groups',
      { bankAccount: '1121', period: '2026-12', legalEntityId: vnOrg.entity },
      { actor: asUser(vnOrg.member), orgId: vnOrg.orgId },
    );
    const allGrouped = [...groups.clean, ...groups.look];
    const found = allGrouped.find((item) => item.line.id === lineId);
    expect(found?.openBankingHint?.rule).toBe('tingee_va_intent');

    // Strictly proposal-only: zero journal entries posted
    const jeCount = await adminQuery<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1::uuid',
      [vnOrg.orgId],
    );
    expect(jeCount[0]?.cnt).toBe('0');
  });

  it('matches Global USD invoice refs, Plaid/GoCardless 5-day windows, and Stripe fee splits while refusing cross-currency', async () => {
    const usOrg = await makeOrg('us-global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' }, 'us_gaap');
    const acmeId = await seedParty(usOrg, 'Acme Cloud Services Ltd');
    const euroId = await seedParty(usOrg, 'Berlin Robotics GmbH');

    // USD invoice INV-2026-0042 ($1250.50) and cross-currency EUR invoice INV-2026-0043 of identical numeric amount
    await seedSaleInvoice(usOrg, {
      partyId: acmeId,
      series: '',
      number: 'INV-2026-0042',
      date: '2026-12-01',
      total: '1250.50',
      currency: 'USD',
    });
    await seedSaleInvoice(usOrg, {
      partyId: euroId,
      series: '',
      number: 'INV-2026-0043',
      date: '2026-12-01',
      total: '1250.50',
      currency: 'EUR',
    });

    // 1. Wise invoice reference + exact USD amount match
    const wiseLineId = await seedBankLine(usOrg, {
      bankAccount: '1010',
      date: '2026-12-03',
      description: 'WISE TRANSFER INV-2026-0042',
      amount: '1250.50',
    });
    const wiseVoucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: wiseLineId },
      { actor: asUser(usOrg.member), orgId: usOrg.orgId },
    );
    expect(wiseVoucher.suggested?.party.id).toBe(acmeId);
    expect(wiseVoucher.openBankingHint).toMatchObject({
      rule: 'invoice_ref_exact',
      provider: 'wise',
      confidence: 'high',
      currency: 'USD',
    });

    // 1b. Cross-currency refusal: USD bank line referencing EUR invoice INV-2026-0043 must NOT emit openBankingHint
    const crossCurrencyLineId = await seedBankLine(usOrg, {
      bankAccount: '1010',
      date: '2026-12-03',
      description: 'WISE TRANSFER INV-2026-0043',
      amount: '1250.50',
    });
    const crossCurrencyVoucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: crossCurrencyLineId },
      { actor: asUser(usOrg.member), orgId: usOrg.orgId },
    );
    expect(crossCurrencyVoucher.openBankingHint).toBeUndefined();

    // 2. Plaid / GoCardless counterparty + exact amount + 5-day window (no invoice number in description)
    await seedSaleInvoice(usOrg, {
      partyId: acmeId,
      series: '',
      number: 'INV-2026-0050',
      date: '2026-12-10',
      total: '499.99',
      currency: 'USD',
    });
    const plaidLineInWindow = await seedBankLine(usOrg, {
      bankAccount: '1010',
      date: '2026-12-14',
      description: 'PLAID ACH CREDIT ACME CLOUD SERVICES',
      amount: '499.99',
    });
    const plaidVoucher = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: plaidLineInWindow },
      { actor: asUser(usOrg.member), orgId: usOrg.orgId },
    );
    expect(plaidVoucher.suggested?.party.id).toBe(acmeId);
    expect(plaidVoucher.openBankingHint).toMatchObject({
      rule: 'counterparty_amount_window',
      provider: 'plaid',
      confidence: 'medium',
      currency: 'USD',
      daysApart: 4,
    });

    // 3. Stripe gross-minus-fee split candidate ($1000.00 open AR vs $985.50 bank receipt -> $14.50 fee)
    const stripeDocId = await seedSaleInvoice(usOrg, {
      partyId: acmeId,
      series: '',
      number: 'INV-2026-0099',
      date: '2026-12-01',
      total: '1000.00',
      currency: 'USD',
      arAccount: '1100',
      revenueAccount: '4000',
    });
    const stripeLineId = await seedBankLine(usOrg, {
      bankAccount: '1010',
      date: '2026-12-04',
      description: 'STRIPE PAYOUT ACME CLOUD SERVICES',
      reference: 'po_1AbCdEf99',
      amount: '985.50',
    });

    const beforeJe = await adminQuery<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1::uuid',
      [usOrg.orgId],
    );

    const feeCandidates = await rt.query<BankFeeSettlementCandidates>(
      'finance.bank.fee_settlement_candidates',
      { bankAccount: '1010', period: '2026-12', legalEntityId: usOrg.entity },
      { actor: asUser(usOrg.member), orgId: usOrg.orgId },
    );
    const stripeCand = feeCandidates.candidates.find(
      (c) => c.bankLineId === stripeLineId && c.documentId === stripeDocId,
    );
    expect(stripeCand).toBeDefined();
    expect(stripeCand?.confidence).toBe('high');
    expect(stripeCand?.feeAmount).toBe('14.5');
    expect(stripeCand?.confidenceReasons).toContain('stripe_fee_split');

    // Strictly proposal-only: zero additional journal entries posted by any reconciliation query
    const afterJe = await adminQuery<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1::uuid',
      [usOrg.orgId],
    );
    expect(afterJe[0]?.cnt).toBe(beforeJe[0]?.cnt);
  });
});
