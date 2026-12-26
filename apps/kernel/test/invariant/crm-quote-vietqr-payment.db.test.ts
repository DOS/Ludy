// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants for CRM quote VietQR payment & human-only paid confirmation (#6822):
//   - Only a human user session (`ctx_actor_type() = 'user'`) may mark a quote paid: system, agent, and MCP actors
//     are refused at BOTH command level (`crm.quote.confirm_payment`) and database trigger level (`QUOTE_PAYMENT_HUMAN_ONLY`).
//   - Direct SQL INSERT as paid or forged human payment_paid_by / mismatched payment_paid_amount is refused (`QUOTE_PAYMENT_HUMAN_ONLY` / `QUOTE_PAYMENT_INVALID`).
//   - Public quote VietQR (`quoteView`) is emitted ONLY for VND quotes when Finance is enabled, and carries zero PII
//     (no buyer/seller name, email, tax code, or address) beyond the unique `LDYQ` transfer code.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  QUOTE_PAYMENT_CODE_PATTERN,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { quoteView } from '../../src/quote-link.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM = { type: 'system' as const, component: 'invariant.crm.quote_vietqr' };
const BUYER_CANARY = 'BuyerSecretInvariant6822';
const SELLER_CANARY = 'SellerSecretInvariant6822';

suite('CRM quote VietQR & human-only paid confirmation security invariants (#6822)', () => {
  const dbName = `ludy_test_inv_quote_vietqr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let worker!: Runtime;
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

    const commands = [...kernelCommands, ...crmCommands, ...financeCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedQuote(currency: 'VND' | 'USD') {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-quote-vietqr',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@inv-quote.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-quote-vietqr',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@inv-quote.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), SELLER_CANARY);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    const legalEntityId = await admin((c) =>
      c
        .query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [orgId])
        .then((r) => r.rows[0]!.id),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, '1121', '0071009998888', 'VCB')`,
        [orgId, legalEntityId],
      ),
    );
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, $2, 'organization', 'buyer-inv@example.com', '0319998887', '12 Le Loi, Q1') RETURNING id",
          [orgId, BUYER_CANARY],
        )
        .then((r) => r.rows[0]!.id),
    );
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId, title: 'Inv Deal 6822', amount: '2200000', expectedClose: '2026-12-31' },
      { actor: asUser(member), orgId },
    );
    const draft0 = await rt.execute<Quote>('crm.quote.save', { dealId: deal.id, currency, lines: [] }, { actor: asUser(member), orgId });
    const draft = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draft0.id,
        version: draft0.version,
        currency,
        lines: [{ kind: 'item', description: 'Goi tu van', unit: 'goi', quantity: '2', unitPrice: '1000000', vatRate: '10%' }],
      },
      { actor: asUser(member), orgId },
    );
    const sent = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: draft.id, version: draft.version, via: 'link' },
      { actor: asUser(member), orgId },
    );
    const link = await rt.execute<QuoteLinkCreated>('crm.quote.create_link', { quoteId: sent.quote.id }, { actor: asUser(member), orgId });
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`],
      ),
    );
    return { orgId, owner, member, legalEntityId, partyId, deal, quote: sent.quote, link, grantId };
  }

  it('refuses system and MCP paid confirmation at command level and SQL trigger level, and rejects forged paid attributes', async () => {
    const s = await seedQuote('VND');

    // Command-level refusal for system actor and MCP actor.
    await expect(
      worker.execute('crm.quote.confirm_payment', { quoteId: s.quote.id, version: s.quote.version, mode: 'manual' }, { actor: SYSTEM, orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const mcpActor: UserActor = {
      type: 'user',
      userId: s.owner,
      aal: 'aal1',
      mcp: { grantId: s.grantId, clientId: 'inv-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'] },
    };
    await expect(
      rt.execute('crm.quote.confirm_payment', { quoteId: s.quote.id, version: s.quote.version, mode: 'manual' }, { actor: mcpActor, orgId: s.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Direct SQL under system context is refused by ludy_crm.quote_guard trigger.
    const sysClient = await workerPool!.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [s.orgId]);
      await expect(
        sysClient.query(
          "UPDATE ludy_crm.quote SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [s.orgId, s.quote.id, s.owner],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_HUMAN_ONLY/);
      await sysClient.query('ROLLBACK');

      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [s.orgId]);
      await expect(
        sysClient.query(
          `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, payment_status)
           VALUES ($1, $2, $3, $4, '2031-01-31', $5, 'paid')`,
          [s.orgId, randomUUID(), s.deal.id, s.partyId, s.owner],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_HUMAN_ONLY/);
    } finally {
      await sysClient.query('ROLLBACK').catch(() => undefined);
      sysClient.release();
    }

    // Direct SQL under sealed MCP company write context is refused.
    const mcpClient = await pool!.connect();
    try {
      await mcpClient.query('BEGIN');
      await mcpClient.query("SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, 'ludy.engage.write')", [s.orgId, s.grantId]);
      await expect(
        mcpClient.query(
          "UPDATE ludy_crm.quote SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [s.orgId, s.quote.id, s.owner],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_HUMAN_ONLY|AGENT_FORBIDDEN/);
    } finally {
      await mcpClient.query('ROLLBACK').catch(() => undefined);
      mcpClient.release();
    }

    // Direct SQL under human context rejects spoofed payment_paid_by or mismatched amount (`QUOTE_PAYMENT_INVALID`).
    const userClient = await pool!.connect();
    try {
      await userClient.query('BEGIN');
      await enterUser(userClient, s.member, s.orgId);
      await expect(
        userClient.query(
          "UPDATE ludy_crm.quote SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = total WHERE org_id = $1 AND id = $2",
          [s.orgId, s.quote.id, s.owner],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_INVALID/);
      await userClient.query('ROLLBACK');

      await userClient.query('BEGIN');
      await enterUser(userClient, s.member, s.orgId);
      await expect(
        userClient.query(
          "UPDATE ludy_crm.quote SET payment_status = 'paid', payment_paid_at = now(), payment_paid_by = $3, payment_paid_source = 'manual', payment_paid_amount = 1 WHERE org_id = $1 AND id = $2",
          [s.orgId, s.quote.id, s.member],
        ),
      ).rejects.toThrow(/QUOTE_PAYMENT_INVALID/);
    } finally {
      await userClient.query('ROLLBACK').catch(() => undefined);
      userClient.release();
    }
  });

  it('emits zero-PII public VietQR strictly for VND quotes when Finance is on and suppresses it for non-VND or Finance-off orgs', async () => {
    const vnd = await seedQuote('VND');
    const doc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(doc.vietQr).toBeDefined();
    expect(doc.vietQr?.currency).toBe('VND');
    expect(doc.vietQr?.transferCode).toMatch(QUOTE_PAYMENT_CODE_PATTERN);
    const qrPayload = doc.vietQr?.qrData ?? '';
    expect(qrPayload).toContain(doc.vietQr!.transferCode);
    for (const pii of [BUYER_CANARY, SELLER_CANARY, 'buyer-inv@example.com', '0319998887', 'Le Loi']) {
      expect(qrPayload).not.toContain(pii);
    }

    // Turning Finance off immediately strips VietQR from the public quote page.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1", [vnd.orgId]));
    const financeOffDoc = (await quoteView(rt, { token: vnd.link.token })) as QuoteDocument;
    expect(financeOffDoc.vietQr).toBeUndefined();

    // Non-VND quote never emits VND VietQR even with Finance on and bank account configured.
    const usd = await seedQuote('USD');
    const usdDoc = (await quoteView(rt, { token: usd.link.token })) as QuoteDocument;
    expect(usdDoc.vietQr).toBeUndefined();
    expect(usd.quote.paymentCode).toBeNull();
  });
});
