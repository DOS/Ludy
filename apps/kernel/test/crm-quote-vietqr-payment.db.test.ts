// SPDX-License-Identifier: AGPL-3.0-only
// CRM quote VietQR payment code on public quote, deterministic bank-feed exact match proposal,
// strictly human-only paid confirmation, and zero-PII Dy wake on paid/overdue (#6822) on PostgreSQL 17.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  QUOTE_PAYMENT_CODE_PATTERN,
  vietnamToday,
  type Deal,
  type EngageWakeCrm,
  type PipelineStage,
  type Quote,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
  type QuoteSyncPaymentMatchesResult,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { wakeBody } from '../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { quoteAcceptPublic, quoteView } from '../src/quote-link.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'test.crm.quote_vietqr' };
const BUYER_CANARY = 'Công ty Bí Mật Khách Hàng 6822';
const SELLER_CANARY = 'Công ty Người Bán Nội Bộ 6822';

const pricedLine = (over: Record<string, unknown> = {}) => ({
  kind: 'item' as const,
  description: 'Dịch vụ tư vấn định kỳ',
  unit: 'gói',
  quantity: '2',
  unitPrice: '1500000',
  vatRate: '10%',
  ...over,
});

suite('crm quote VietQR payment code, deterministic bank-feed proposal, human-only paid & Dy wake (#6822)', () => {
  const dbName = `ludy_test_crm_quote_vietqr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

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
      email: `${name}-${randomUUID().slice(0, 8)}@quote-vietqr.test`,
      name: null,
    });

  async function setupOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), SELLER_CANARY);
    const member = await person('member');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [orgId])
        .then((r) => r.rows[0]!.id),
    );
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, $2, 'organization', 'buyer6822@example.com', '0312345678', '99 Nguyễn Huệ, Q1') RETURNING id",
          [orgId, BUYER_CANARY],
        )
        .then((r) => r.rows[0]!.id),
    );
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) => rt.query<T>(name, input, { actor: asUser(user), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const deal = await exec<Deal>(member, 'crm.deal.create', {
      partyId,
      title: 'Hợp đồng tư vấn 6822',
      amount: '3300000',
      expectedClose: '2026-12-31',
    });

    const createAndSendQuote = async (currency: 'VND' | 'USD', validUntil?: string) => {
      const draft0 = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, currency, lines: [] });
      const draft = await exec<Quote>(member, 'crm.quote.save', {
        quoteId: draft0.id,
        version: draft0.version,
        currency,
        ...(validUntil ? { validUntil } : {}),
        lines: [pricedLine()],
      });
      const sent = await exec<QuoteSent>(member, 'crm.quote.send', {
        quoteId: draft.id,
        version: draft.version,
        via: 'link',
      });
      const link = await exec<QuoteLinkCreated>(member, 'crm.quote.create_link', { quoteId: sent.quote.id });
      return { quote: sent.quote, link };
    };

    const addBankAccount = (bankCode: string, accountNumber = '0071001234567', bankAccount = '1121') =>
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
           VALUES ($1, $2, $5, $3, $4)`,
          [orgId, legalEntityId, accountNumber, bankCode, bankAccount],
        ),
      );

    const addBankLine = (description: string, amount: string, valueDate = vietnamToday(), ambiguous = false) =>
      admin((c) =>
        c
          .query<{ id: string }>(
            `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, ambiguous)
             VALUES ($1, $2, '1121', $3, 1, $4, $5, $6, $7)
             RETURNING id`,
            [orgId, legalEntityId, randomUUID(), valueDate, description, amount, ambiguous],
          )
          .then((r) => r.rows[0]!.id),
      );

    const companyGrant = async (scopes: string[] = ['ludy.read', 'ludy.engage.write']) => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
          [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes],
        ),
      );
      return grantId;
    };

    return { orgId, owner, member, legalEntityId, partyId, deal, exec, query, createAndSendQuote, addBankAccount, addBankLine, companyGrant };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const commands = [...kernelCommands, ...crmCommands, ...financeCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({ commands, queries });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('shows verified zero-PII VietQR for VND quotes when Finance is configured, and hides VietQR for non-VND or when Finance is off', async () => {
    const o = await setupOrg();
    const vnd = await o.createAndSendQuote('VND');
    const usd = await o.createAndSendQuote('USD');

    expect(vnd.quote.paymentCode).toMatch(QUOTE_PAYMENT_CODE_PATTERN);
    expect(vnd.quote.paymentStatus).toBe('unpaid');
    expect(usd.quote.paymentCode).toBeNull();

    // Without a Finance bank account configured, quoteView omits vietQr cleanly.
    const noBankDoc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(noBankDoc.vietQr).toBeUndefined();

    // Foreign-currency 1122 account and unverified-BIN bank are skipped in favor of a verified VND 1121 account.
    await o.addBankAccount('VCB', '999988887777', '1122');
    await o.addBankAccount('CIMB', '555544443333', '1121');
    const skippedDoc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(skippedDoc.vietQr).toBeUndefined();

    // Configure verified VCB 1121 account -> VND quote shows valid EMVCo VietQR with ONLY transfer code in memo (zero PII).
    await o.addBankAccount('VCB', '0071001234567', '1121');
    const vndDoc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(vndDoc.vietQr).toBeDefined();
    expect(vndDoc.vietQr?.status).toBe('pending');
    expect(vndDoc.vietQr?.currency).toBe('VND');
    expect(vndDoc.vietQr?.amount).toBe('3300000');
    expect(vndDoc.vietQr?.bankCode).toBe('VCB');
    expect(vndDoc.vietQr?.accountNumber).toBe('0071001234567');
    expect(vndDoc.vietQr?.transferCode).toBe(vnd.quote.paymentCode);
    expect(vndDoc.vietQr?.qrData).toContain(vnd.quote.paymentCode as string);
    expect(vndDoc.vietQr?.qrData).toContain('A000000727');
    expect(vndDoc.vietQr?.qrData).toContain('970436'); // verified VCB NAPAS BIN
    expect(vndDoc.vietQr?.qrData).not.toContain(BUYER_CANARY);
    expect(vndDoc.vietQr?.qrData).not.toContain(SELLER_CANARY);
    expect(vndDoc.vietQr?.qrData).not.toContain('buyer6822@example.com');
    expect(vndDoc.vietQr?.qrData).not.toContain('0312345678');

    // Non-VND (USD) quote NEVER shows VietQR even when Finance bank account is configured.
    const usdDoc = (await quoteView(rt, { token: usd.link.token })) as QuoteDocument;
    expect(usdDoc.currency).toBe('USD');
    expect(usdDoc.vietQr).toBeUndefined();

    // When Finance app is turned off for the org, public quote hides VietQR cleanly.
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'finance', enabled: false });
    const financeOffDoc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(financeOffDoc.vietQr).toBeUndefined();
  });

  it('stages deterministic bank-feed exact match as proposed, rejects partial/ambiguous matches, and enforces human-only paid confirmation', async () => {
    const o = await setupOrg();
    await o.addBankAccount('VCB', '0071009998887');
    const { quote, link } = await o.createAndSendQuote('VND');
    const code = quote.paymentCode as string;

    // 1. Partial payment with exact code -> proposes nothing (works with AI off).
    await o.addBankLine(`Chuyen khoan dat coc ${code}`, '1000000');
    const partialSync = await worker.execute<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(partialSync).toEqual({ checked: 1, proposed: 0, proposedQuoteIds: [] });

    // 2. Ambiguous bank line with exact amount + exact code -> proposes nothing.
    await o.addBankLine(`Chuyen khoan ${code}`, '3300000', vietnamToday(), true);
    const ambSync = await worker.execute<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(ambSync).toEqual({ checked: 1, proposed: 0, proposedQuoteIds: [] });

    // 3. Exact decimal amount + exact unique transfer code -> stages `proposed` ONLY (never `paid`).
    await o.addBankLine(`MBVCB thanh toan bao gia ${code}`, '3300000');
    const exactSync = await worker.execute<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(exactSync).toEqual({ checked: 1, proposed: 1, proposedQuoteIds: [quote.id] });

    const proposedQuote = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: quote.id });
    expect(proposedQuote.paymentStatus).toBe('proposed');
    expect(proposedQuote.paymentProposedSource).toBe('bank_feed');
    expect(proposedQuote.paymentProposedAmount).toBe('3300000');
    expect(proposedQuote.paymentPaidAt).toBeNull();
    // While an exact payment match is pending human confirmation (`proposed`), public page hides both live VietQR and pending paymentCollection so customer is not asked to pay twice.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.payment_collection_intent
          (org_id, id, legal_entity_id, provider, reference_kind, reference_id, amount, currency, status, description, virtual_account_number, bank_code, qr_data)
         VALUES ($1, $2, $3, 'sandbox', 'quote', $4, 3300000, 'VND', 'pending', 'Thu tien bao gia', '8888111222', 'MB', 'SANDBOX-QR-6822')`,
        [o.orgId, randomUUID(), o.legalEntityId, quote.id],
      ),
    );
    const proposedDoc = (await quoteView(rt, { token: link.token })) as QuoteDocument;
    expect(proposedDoc.vietQr).toBeUndefined();
    expect(proposedDoc.paymentCollection).toBeUndefined();

    // 4. Non-human actors (system, MCP grant) CANNOT confirm paid at command level OR SQL trigger level.
    await expect(
      worker.execute('crm.quote.confirm_payment', { quoteId: quote.id, version: proposedQuote.version, mode: 'confirm_proposal' }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const grantId = await o.companyGrant(['ludy.read', 'ludy.engage.write']);
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'test', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'] },
    };
    await expect(
      rt.execute('crm.quote.confirm_payment', { quoteId: quote.id, version: proposedQuote.version, mode: 'confirm_proposal' }, { actor: mcpActor, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Direct SQL attempt under system context is blocked by ludy_crm.quote_guard trigger (`QUOTE_PAYMENT_HUMAN_ONLY`).
    const sysClient = await workerPool.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      await expect(
        sysClient.query(
          "UPDATE ludy_crm.quote SET payment_status = 'paid', payment_paid_at = now(), payment_paid_source = 'bank_feed', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [o.orgId, quote.id],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_HUMAN_ONLY/);
    } finally {
      await sysClient.query('ROLLBACK').catch(() => undefined);
      sysClient.release();
    }

    // 5. Human dismisses proposal -> returns cleanly to unpaid; automatic system sync respects dismissal and skips the rejected credit, while an explicit human sync can still re-propose it.
    const dismissed = await o.exec<Quote>(o.member, 'crm.quote.dismiss_payment_proposal', {
      quoteId: quote.id,
      version: proposedQuote.version,
    });
    expect(dismissed.paymentStatus).toBe('unpaid');
    expect(dismissed.paymentProposedSource).toBeNull();

    const sysAfterDismiss = await worker.execute<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', {}, { actor: SYSTEM, orgId: o.orgId });
    expect(sysAfterDismiss.proposed).toBe(0);
    const stillUnpaid = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: quote.id });
    expect(stillUnpaid.paymentStatus).toBe('unpaid');

    const reSynced = await o.exec<QuoteSyncPaymentMatchesResult>(o.member, 'crm.quote.sync_payment_matches', { quoteId: quote.id });
    expect(reSynced.proposed).toBe(1);
    const reProposed = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: quote.id });

    const paid = await o.exec<Quote>(o.member, 'crm.quote.confirm_payment', {
      quoteId: quote.id,
      version: reProposed.version,
      mode: 'confirm_proposal',
    });
    expect(paid.paymentStatus).toBe('paid');
    expect(paid.paymentPaidSource).toBe('bank_feed');
    expect(paid.paymentPaidAmount).toBe('3300000');
    expect(paid.paymentPaidAt).not.toBeNull();

    // Confirming paid NEVER auto-posts Finance journal entries (#61).
    const journalCount = await admin((c) =>
      c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [o.orgId]).then((r) => Number(r.rows[0]!.n)),
    );
    expect(journalCount).toBe(0);

    // Public quote page reflects paid state and hides pending QR data.
    const paidDoc = (await quoteView(rt, { token: link.token })) as QuoteDocument;
    expect(paidDoc.paymentStatus).toBe('paid');
    expect(paidDoc.vietQr).toMatchObject({ status: 'paid', transferCode: code, qrData: null });

    // Paid quote refuses revise and decline at command level, while still allowing staff to record acceptance & create the sales order.
    await expect(o.exec(o.member, 'crm.quote.revise', { quoteId: quote.id })).rejects.toMatchObject({ code: 'QUOTE_ALREADY_PAID' });
    await expect(
      o.exec(o.member, 'crm.quote.decline', { quoteId: quote.id, version: paid.version, reason: 'Khách đổi ý' }),
    ).rejects.toMatchObject({ code: 'QUOTE_ALREADY_PAID' });
    const acceptedPaid = await o.exec<{ quoteId: string; status: string; orderId: string; orderNumber: string }>(
      o.member,
      'crm.quote.accept',
      { quoteId: quote.id, version: paid.version },
    );
    expect(acceptedPaid.status).toBe('accepted');
    expect(acceptedPaid.orderId).toBeTruthy();
    const afterAcceptPaid = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: quote.id });
    expect(afterAcceptPaid.status).toBe('accepted');
    expect(afterAcceptPaid.paymentStatus).toBe('paid');
    expect(afterAcceptPaid.paymentPaidAmount).toBe('3300000');

    // A sent quote with a `proposed` payment match can also be accepted by staff without losing its staged proposal.
    const propAcceptQuote = await o.createAndSendQuote('VND');
    await o.addBankLine(`CK ${propAcceptQuote.quote.paymentCode}`, '3300000');
    await worker.execute<QuoteSyncPaymentMatchesResult>(
      'crm.quote.sync_payment_matches',
      { quoteId: propAcceptQuote.quote.id },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const propBeforeAccept = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: propAcceptQuote.quote.id });
    expect(propBeforeAccept.paymentStatus).toBe('proposed');
    const acceptedProp = await o.exec<{ quoteId: string; status: string; orderId: string }>(
      o.member,
      'crm.quote.accept',
      { quoteId: propAcceptQuote.quote.id, version: propBeforeAccept.version },
    );
    expect(acceptedProp.status).toBe('accepted');
    expect(acceptedProp.orderId).toBeTruthy();
    const propAfterAccept = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: propAcceptQuote.quote.id });
    expect(propAfterAccept.paymentStatus).toBe('proposed');
    expect(propAfterAccept.paymentProposedAmount).toBe('3300000');

    // Direct SQL as human user trying to tamper with another column while marking paid is refused.
    const humanClient = await pool.connect();
    try {
      await humanClient.query('BEGIN');
      await enterUser(humanClient, o.member, o.orgId);
      await expect(
        humanClient.query('UPDATE ludy_crm.quote SET total = 1 WHERE org_id = $1 AND id = $2', [o.orgId, quote.id]),
      ).rejects.toThrow(/QUOTE_FROZEN/);
    } finally {
      await humanClient.query('ROLLBACK').catch(() => undefined);
      humanClient.release();
    }
  });

  it('emits zero-PII engage.quote_paid and engage.quote_overdue wakes via crm.wake.facts and engageWakeFeed', async () => {
    const o = await setupOrg();
    const paidCase = await o.createAndSendQuote('VND');
    const overdueCase = await o.createAndSendQuote('VND');

    // Confirm first quote paid manually by a human.
    await o.exec<Quote>(o.member, 'crm.quote.confirm_payment', {
      quoteId: paidCase.quote.id,
      version: paidCase.quote.version,
      mode: 'manual',
    });

    // Move second quote's valid_until to 2 days ago (unpaid + overdue within 7-day lookback).
    await admin((c) =>
      c.query(
        "UPDATE ludy_crm.quote SET valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2 WHERE org_id = $1 AND id = $2",
        [o.orgId, overdueCase.quote.id],
      ),
    );

    const grantId = await o.companyGrant(['ludy.read', 'ludy.engage.write']);
    const wakeVault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const madeWake = makeWakeSecret(wakeVault, o.orgId, grantId);
    await o.exec(o.owner, 'kernel.mcp.wake.set', {
      grantId,
      url: 'https://hooks.example.com/ludy',
      credential: madeWake.credential,
      schedule: 'off',
      enabled: true,
    });
    const grantActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: ['ludy.read', 'ludy.engage.write'] },
    };

    const facts = await worker.query<EngageWakeCrm>('crm.wake.facts', {}, { actor: grantActor, orgId: o.orgId });
    expect(facts.quotesPaid?.map((q) => q.quoteId)).toContain(paidCase.quote.id);
    expect(facts.quotesOverdue?.map((q) => q.quoteId)).toContain(overdueCase.quote.id);
    // Paid quote never appears in quotesOverdue.
    expect(facts.quotesOverdue?.map((q) => q.quoteId)).not.toContain(paidCase.quote.id);

    const feed = engageWakeFeed(worker);
    const items = await feed.read(
      { grantId, orgId: o.orgId, userId: o.owner },
      { kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'], appsOff: [], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 },
    );
    const paidEvent = items.find((item) => item.type === 'engage.quote_paid' && item.data.quote_id === paidCase.quote.id);
    const overdueEvent = items.find((item) => item.type === 'engage.quote_overdue' && item.data.quote_id === overdueCase.quote.id);
    expect(paidEvent).toBeDefined();
    expect(overdueEvent).toBeDefined();

    const paidSerialized = wakeBody({
      id: randomUUID(),
      type: paidEvent!.type,
      created_at: new Date().toISOString(),
      org: o.orgId,
      grant: grantId,
      data: paidEvent!.data,
    });
    const overdueSerialized = wakeBody({
      id: randomUUID(),
      type: overdueEvent!.type,
      created_at: new Date().toISOString(),
      org: o.orgId,
      grant: grantId,
      data: overdueEvent!.data,
    });
    // Zero PII in wake bodies.
    for (const serialized of [paidSerialized, overdueSerialized]) {
      expect(serialized).not.toContain(BUYER_CANARY);
      expect(serialized).not.toContain(SELLER_CANARY);
      expect(serialized).not.toContain('buyer6822@example.com');
    }
  });

  it('protects paid and proposed quotes during public optional-line self-accept (#6822)', async () => {
    const o = await setupOrg();
    await o.addBankAccount('VCB', '0071005556667', '1121');

    // Quote with mandatory line (3.3M) + optional unselected line (+1.1M).
    const makeOptionalQuote = async () => {
      const d0 = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: o.deal.id, currency: 'VND', lines: [] });
      const d1 = await o.exec<Quote>(o.member, 'crm.quote.save', {
        quoteId: d0.id,
        version: d0.version,
        currency: 'VND',
        lines: [
          pricedLine(),
          {
            kind: 'item',
            description: 'Gói mở rộng tùy chọn',
            unit: 'gói',
            quantity: '1',
            unitPrice: '1000000',
            vatRate: '10%',
            optional: true,
            selected: false,
          },
        ],
      });
      const sent = await o.exec<QuoteSent>(o.member, 'crm.quote.send', { quoteId: d1.id, version: d1.version, via: 'link' });
      const link = await o.exec<QuoteLinkCreated>(o.member, 'crm.quote.create_link', { quoteId: sent.quote.id });
      return { quote: sent.quote, link };
    };

    // Case 1: Paid quote refuses self-accept that changes total.
    const paidQ = await makeOptionalQuote();
    await o.exec<Quote>(o.member, 'crm.quote.confirm_payment', { quoteId: paidQ.quote.id, version: paidQ.quote.version, mode: 'manual' });
    await expect(
      quoteAcceptPublic(rt, { token: paidQ.link.token, selectedLineNos: [1, 2], acceptedByName: 'Khách A' }),
    ).rejects.toMatchObject({ code: 'QUOTE_ALREADY_PAID', status: 409 });

    // Case 2: Proposed quote whose total changes during self-accept clears stale proposal back to unpaid.
    const propQ = await makeOptionalQuote();
    await o.addBankLine(`CK ${propQ.quote.paymentCode}`, '3300000');
    await worker.execute<QuoteSyncPaymentMatchesResult>('crm.quote.sync_payment_matches', { quoteId: propQ.quote.id }, { actor: SYSTEM, orgId: o.orgId });
    const staged = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: propQ.quote.id });
    expect(staged.paymentStatus).toBe('proposed');

    const accepted = await quoteAcceptPublic(rt, { token: propQ.link.token, selectedLineNos: [1, 2], acceptedByName: 'Khách B' });
    expect(accepted?.total).toBe('4400000');
    const afterAccept = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: propQ.quote.id });
    expect(afterAccept.paymentStatus).toBe('unpaid');
    expect(afterAccept.paymentProposedAmount).toBeNull();
  });
});
