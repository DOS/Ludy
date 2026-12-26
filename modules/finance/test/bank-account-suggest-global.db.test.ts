// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Global Bank-Line Account Suggestions and Learned Rules (#12569):
// - Global orgs (us_gaap, uk_gaap, ifrs_sme) receive canonical 4-digit candidate options, deterministic
//   English keyword suggestions, and decimal book-currency support (USD/GBP/EUR) with AI off.
// - Approving a single-line Global bank voucher (no party) via Runtime.execute() teaches a keyed-hash
//   rule in ludy_finance.bank_account_rule, which takes precedence over built-in keywords and survives
//   across statements while respecting legal_entity_id, org_id, RLS, and reversal invalidation.
// - Vietnam TT133 and TT99 orgs preserve 100% existing bank-line suggestion and rule-learning behavior.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BankAccountRule, BankAccountSuggestRead } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { BANK_LINE_ACCOUNT_CODES } from '@ludy/l10n-vn';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

interface OrgCtx {
  orgId: string;
  owner: string;
  member: string;
  viewer: string;
  entity: string;
}

suite('Global bank-line account suggestions and learned rules (#12569)', () => {
  const dbName = `ludy_test_bank_suggest_global_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'bank-suggest-global-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@bank-suggest-global.test`,
      name: null,
    });

  async function makeOrg(
    label: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
    regime?: 'us_gaap' | 'uk_gaap' | 'ifrs_sme' | 'tt99',
  ): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asMfa(owner), `Bank Suggest ${label}`, randomUUID(), 'team', locale);
    const member = await identity(`member-${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
      [orgId, member, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');

    if (regime === 'us_gaap' || regime === 'uk_gaap' || regime === 'ifrs_sme') {
      await rt.execute(
        'finance.books.configure_global',
        { legalEntityId: entity, regime, fiscalYearEndMonth: 12 },
        { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
      );
    } else if (regime === 'tt99') {
      await adminQuery(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1::uuid, $2::uuid, 'tt99', '2026.1', '2026-01-01')`,
        [orgId, entity],
      );
    }
    return { orgId, owner, member, viewer, entity };
  }

  async function seedBankLine(
    org: OrgCtx,
    opts: { bankAccount: string; description: string; amount: string; date?: string; entityId?: string },
  ): Promise<string> {
    const rows = await adminQuery<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line
         (org_id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
       VALUES ($1::uuid, $2, $3::uuid, 1, $4::date, $5, $6::numeric, $7::uuid)
       RETURNING id`,
      [
        org.orgId,
        opts.bankAccount,
        randomUUID(),
        opts.date ?? '2026-11-05',
        opts.description,
        opts.amount,
        opts.entityId ?? org.entity,
      ],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('failed to insert bank_line');
    return id;
  }

  const suggest = (org: OrgCtx, bankLineId: string, actorId = org.member) =>
    rt.query<BankAccountSuggestRead>(
      'finance.bank.account_suggestion',
      { bankLineId },
      { actor: asUser(actorId), orgId: org.orgId },
    );

  async function approveBankVoucher(
    org: OrgCtx,
    opts: {
      bankLineId: string;
      type: 'bank_debit' | 'bank_credit';
      cashAccount: string;
      account: string;
      amount: string;
      description: string;
      date?: string;
      legalEntityId?: string;
    },
  ) {
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: opts.type,
          date: opts.date ?? '2026-11-05',
          cashAccount: opts.cashAccount,
          description: opts.description,
          lines: [{ account: opts.account, amount: opts.amount }],
          bankLineId: opts.bankLineId,
          ...(opts.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
        },
      },
      { actor: asUser(org.member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    return rt.execute<{ voucherId: string; code: string; journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: req.proposalId, revision: 1 },
      { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'banksug-app-pw', ludy_worker: 'banksug-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'banksug-app-pw';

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
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('suggests canonical 4-digit accounts, matches English keywords, learns recurring rules, and enforces tenant RLS on US GAAP', async () => {
    const usOrg = await makeOrg(
      'US-GAAP',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );
    const otherUsOrg = await makeOrg(
      'Other-US',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );

    // 1. Deterministic English keyword suggestions for outflow and inflow with decimal USD amounts.
    const wireFeeLine = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'WIRE TRANSFER FEE REF 20261105',
      amount: '-25.50',
    });
    const wireRead = await suggest(usOrg, wireFeeLine);
    expect(wireRead.eligible).toBe(true);
    expect(wireRead.direction).toBe('out');
    expect(wireRead.amount).toBe('25.5');
    expect(wireRead.options.map((o) => o.code)).toEqual([...BANK_LINE_ACCOUNT_CODES.us_gaap.out]);
    expect(wireRead.keyword).toEqual({ code: '6300', name: 'Other Operating Expenses' });
    expect(wireRead.learned).toBeNull();
    expect(wireRead.confidenceTier).toBe('medium');

    const saasLine = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'CLOUD HOSTING AUTOPAY NOV 2026',
      amount: '-149.99',
    });
    const saasRead = await suggest(usOrg, saasLine);
    expect(saasRead.eligible).toBe(true);
    expect(saasRead.keyword).toEqual({ code: '6200', name: 'General and Administrative Expenses' });

    const interestInLine = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'SAVINGS INTEREST CREDITED NOV 2026',
      amount: '18.75',
    });
    const interestInRead = await suggest(usOrg, interestInLine);
    expect(interestInRead.eligible).toBe(true);
    expect(interestInRead.direction).toBe('in');
    expect(interestInRead.options.map((o) => o.code)).toEqual([...BANK_LINE_ACCOUNT_CODES.us_gaap.in]);
    expect(interestInRead.keyword).toEqual({ code: '7000', name: 'Interest and Finance Income' });

    // Excessive precision beyond USD minor units (2) is ineligible.
    const subCentLine = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'WIRE TRANSFER FEE FRACTION',
      amount: '-25.505',
    });
    expect((await suggest(usOrg, subCentLine)).eligible).toBe(false);

    // 2. Approving a single-line bank voucher teaches a keyed-hash learned rule that overrides keywords.
    const learnLine1 = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'ACME STUDIO COWORKING SPACE 11/2026 REF 9001',
      amount: '-850.00',
    });
    const learnLine2 = await seedBankLine(usOrg, {
      bankAccount: '1010',
      description: 'ACME STUDIO COWORKING SPACE 12/2026 REF 9002',
      amount: '-850.00',
      date: '2026-12-05',
    });
    // Before learning: keyword 'coworking space' points at 6200.
    expect((await suggest(usOrg, learnLine2)).keyword?.code).toBe('6200');
    expect((await suggest(usOrg, learnLine2)).learned).toBeNull();

    // User approves learnLine1 to 6300 via Runtime.execute() (four-eyes + MFA).
    const voucher = await approveBankVoucher(usOrg, {
      bankLineId: learnLine1,
      type: 'bank_debit',
      cashAccount: '1010',
      account: '6300',
      amount: '850.00',
      description: 'Acme coworking space fee',
    });

    // Learned rule is stored hashed (no plaintext) and takes precedence over built-in keyword.
    const storedRules = await adminQuery<{ account_code: string; key_hash: string; source_voucher_id: string }>(
      `SELECT account_code, key_hash, source_voucher_id FROM ludy_finance.bank_account_rule WHERE org_id = $1::uuid`,
      [usOrg.orgId],
    );
    expect(storedRules).toHaveLength(1);
    expect(storedRules[0]).toMatchObject({ account_code: '6300', source_voucher_id: voucher.voucherId });
    expect(storedRules[0]?.key_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(JSON.stringify(storedRules).toLowerCase()).not.toContain('acme');

    const afterLearn = await suggest(usOrg, learnLine2);
    expect(afterLearn.learned).toEqual({ code: '6300', name: 'Other Operating Expenses' });
    expect(afterLearn.keyword).toEqual({ code: '6200', name: 'General and Administrative Expenses' });
    expect(afterLearn.confidenceReasons).toContain('bank_account_learned');

    // Settings list returns the localized US GAAP account name.
    const listed = await rt.query<BankAccountRule[]>(
      'finance.bank_account_rules.list',
      {},
      { actor: asUser(usOrg.member), orgId: usOrg.orgId },
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      accountCode: '6300',
      accountName: 'Other Operating Expenses',
      voucher: { voucherId: voucher.voucherId },
    });

    // 3. Cross-org tenant RLS isolation and viewer access enforcement.
    const otherSameLine = await seedBankLine(otherUsOrg, {
      bankAccount: '1010',
      description: 'ACME STUDIO COWORKING SPACE 12/2026 REF 9003',
      amount: '-850.00',
    });
    expect((await suggest(otherUsOrg, otherSameLine)).learned).toBeNull();
    await expect(
      rt.query<BankAccountSuggestRead>(
        'finance.bank.account_suggestion',
        { bankLineId: learnLine2 },
        { actor: asUser(otherUsOrg.owner), orgId: otherUsOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND' });
    await expect(suggest(usOrg, learnLine2, usOrg.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 4. Reversing the teaching voucher stops the learned rule at read time.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: voucher.journalEntryId, entryDate: '2026-11-30', reason: 'Reclassify expense' },
      },
      { actor: asUser(usOrg.member), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: revReq.proposalId, revision: 1 },
      { actor: asMfa(usOrg.owner), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
    );
    expect((await suggest(usOrg, learnLine2)).learned).toBeNull();
  });

  it('supports UK GAAP and IFRS for SMEs charts with localized account names and money-in learning', async () => {
    const ukOrg = await makeOrg(
      'UK-GAAP',
      { countryCode: 'GB', localizationPack: 'global', baseCurrency: 'GBP' },
      'uk_gaap',
    );
    const ifrsOrg = await makeOrg(
      'IFRS-SME',
      { countryCode: 'SG', localizationPack: 'global', baseCurrency: 'SGD' },
      'ifrs_sme',
    );

    const ukLoanInterest = await seedBankLine(ukOrg, {
      bankAccount: '1010',
      description: 'OVERDRAFT INTEREST CHARGE OCT 2026',
      amount: '-42.10',
    });
    const ukRead = await suggest(ukOrg, ukLoanInterest);
    expect(ukRead.eligible).toBe(true);
    expect(ukRead.keyword).toEqual({ code: '7100', name: 'Interest Payable and Similar Expenses' });
    expect(ukRead.options.find((o) => o.code === '6100')?.name).toBe('Distribution Costs');

    const ifrsRefund1 = await seedBankLine(ifrsOrg, {
      bankAccount: '1010',
      description: 'MERCHANT REBATE SETTLEMENT 10/2026 REF 4001',
      amount: '120.00',
    });
    const ifrsRefund2 = await seedBankLine(ifrsOrg, {
      bankAccount: '1010',
      description: 'MERCHANT REBATE SETTLEMENT 11/2026 REF 4002',
      amount: '120.00',
      date: '2026-11-15',
    });
    await approveBankVoucher(ifrsOrg, {
      bankLineId: ifrsRefund1,
      type: 'bank_credit',
      cashAccount: '1010',
      account: '4900',
      amount: '120.00',
      description: 'Merchant rebate income',
    });
    const ifrsAfter = await suggest(ifrsOrg, ifrsRefund2);
    expect(ifrsAfter.eligible).toBe(true);
    expect(ifrsAfter.direction).toBe('in');
    expect(ifrsAfter.learned).toEqual({ code: '4900', name: 'Other Income' });
  });

  it('preserves 100% Vietnam TT133 and TT99 bank-line suggestion and learning zero-regression', async () => {
    const vnTt133 = await makeOrg('VN-TT133');
    const vnTt99 = await makeOrg('VN-TT99', undefined, 'tt99');

    const line133 = await seedBankLine(vnTt133, {
      bankAccount: '1121',
      description: 'PHI DUY TRI TAI KHOAN T11/2026',
      amount: '-55000',
    });
    const read133 = await suggest(vnTt133, line133);
    expect(read133.eligible).toBe(true);
    expect(read133.keyword?.code).toBe('6422');
    expect(read133.options.map((o) => o.code)).toEqual(expect.arrayContaining(['6422', '635']));
    expect(read133.options.map((o) => o.code)).not.toContain('6200');

    // English keyword rules must NOT trigger on Vietnam TT133.
    const vnEnglishLine = await seedBankLine(vnTt133, {
      bankAccount: '1121',
      description: 'WIRE TRANSFER FEE USD',
      amount: '-55000',
    });
    expect((await suggest(vnTt133, vnEnglishLine)).keyword).toBeNull();

    const line99a = await seedBankLine(vnTt99, {
      bankAccount: '112',
      description: 'PHI DUY TRI TAI KHOAN T11/2026',
      amount: '-66000',
    });
    const line99b = await seedBankLine(vnTt99, {
      bankAccount: '112',
      description: 'PHI DUY TRI TAI KHOAN T12/2026',
      amount: '-66000',
      date: '2026-12-05',
    });
    const read99 = await suggest(vnTt99, line99a);
    expect(read99.eligible).toBe(true);
    expect(read99.keyword?.code).toBe('6427');
    expect(read99.options.map((o) => o.code)).not.toContain('6422');

    await approveBankVoucher(vnTt99, {
      bankLineId: line99a,
      type: 'bank_debit',
      cashAccount: '112',
      account: '6428',
      amount: '66000',
      description: 'Phi duy tri tai khoan TT99',
    });
    expect((await suggest(vnTt99, line99b)).learned?.code).toBe('6428');
  });
});
