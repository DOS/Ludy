// SPDX-License-Identifier: AGPL-3.0-only
// The optional discount threshold of an org's quotes (#11936, docs/plan/crm-quotes.md question O2) on PostgreSQL 17: off by default, a member's send held above it until an owner or an admin approves the
// draft as it stands, an edit after the approval asking again, who may set the threshold and approve, what the audit keeps, and Home's item for the managers. What
// the database itself refuses, and the eSign path, are in invariant/crm-quote-discount-approval.db.test.ts. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteDiscountApproval, QuoteSent, QuoteSetting, TodayItem } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const item = (over: Record<string, unknown> = {}) => ({ kind: 'item' as const, description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });
const REQUIRED = { code: 'QUOTE_DISCOUNT_APPROVAL_REQUIRED' };

suite('crm quote discount approval on PostgreSQL (#11936)', () => {
  const dbName = `ludy_test_crm_quote_discount_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@quote-discount.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    const adminUser = await person('admin');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer'), ($1, $4, 'admin')", [orgId, member, viewer, adminUser]));
    const party = (name: string, email: string | null = null, taxCode = '0312345678') =>
      admin((c) =>
        c
          .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, $2, 'organization', $3, $4, '12 Lê Lợi, Quận 1') RETURNING id", [orgId, name, email, taxCode])
          .then((r) => r.rows[0]!.id),
      );
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) => rt.query<T>(command, input, { actor: asUser(user), orgId });
    const newDeal = async (partyId: string) => {
      await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
      return exec<Deal>(member, 'crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' });
    };
    // A draft with one priced line, ready to send.
    const readyDraft = async (dealId: string, lines: unknown[] = [item()]) => {
      const q = await exec<Quote>(member, 'crm.quote.save', { dealId, lines: [] });
      return exec<Quote>(member, 'crm.quote.save', { quoteId: q.id, version: q.version, lines });
    };
    const send = (user: string, quote: Quote, via: 'link' | 'email', to?: string) => exec<QuoteSent>(user, 'crm.quote.send', { quoteId: quote.id, version: quote.version, via, ...(to ? { to } : {}) });
    const threshold = (user: string, value: string | null) => exec<QuoteSetting>(user, 'crm.quote_setting.set', { validDays: 14, defaultVat: '10%', defaultTerms: null, discountApprovalThresholdPct: value });
    const at = (quote: Quote) => ({ quoteId: quote.id, version: quote.version });
    const audits = (command: string) =>
      admin((c) => c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY id", [orgId, command]).then((r) => r.rows.map((x) => x.detail)));
    return { orgId, owner, member, viewer, adminUser, party, exec, query, newDeal, readyDraft, send, threshold, at, audits };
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is off by default: a member sends any discount, and nothing is flagged', async () => {
    const o = await org();
    const deal = await o.newDeal(await o.party('Công ty ABC'));
    expect((await o.query<QuoteSetting>(o.owner, 'crm.quote_setting.get', {})).discountApprovalThresholdPct).toBeNull();
    const draft = await o.readyDraft(deal.id, [item({ discountPercent: '90' })]);
    expect(draft.discountApproval).toBeNull();
    expect(await o.query(o.member, 'crm.quote.discount_check', { quoteId: draft.id })).toBeNull();
    await expect(o.exec(o.member, 'crm.quote.request_discount_approval', o.at(draft))).rejects.toMatchObject({ code: 'QUOTE_DISCOUNT_APPROVAL_NOT_NEEDED' });
    expect((await o.send(o.member, draft, 'link')).quote.status).toBe('sent');
  });

  it('is set by an owner or an admin only, kept by a save that does not name it, turned off with null, and audited', async () => {
    const o = await org();
    await expect(o.threshold(o.member, '10')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await o.threshold(o.adminUser, '12.50')).discountApprovalThresholdPct).toBe('12.5');
    // An older client's save has no such field: what is set stays.
    expect(await o.exec<QuoteSetting>(o.owner, 'crm.quote_setting.set', { validDays: 30, defaultVat: '10%', defaultTerms: null })).toMatchObject({ validDays: 30, discountApprovalThresholdPct: '12.5' });
    for (const bad of ['-1', '100.01', '10.001', 'abc', '']) await expect(o.threshold(o.owner, bad), bad).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await o.threshold(o.owner, null)).discountApprovalThresholdPct).toBeNull();
    expect((await o.audits('crm.quote_setting.set')).map((d) => d.discountApprovalThresholdPct)).toEqual(['12.50', undefined, null]);
  });

  it('lets a member send at the threshold and holds a quote above it, by its lines together, in any currency', async () => {
    const o = await org();
    const deal = await o.newDeal(await o.party('Công ty ABC'));
    await o.threshold(o.owner, '10');
    const exact = await o.readyDraft(deal.id, [item({ discountPercent: '10' })]);
    expect(exact.discountApproval).toBeNull();
    expect((await o.send(o.member, exact, 'link')).quote.status).toBe('sent');
    // 12% and 9% of equal prices are 10.5% together.
    const mixed = await o.readyDraft(deal.id, [item({ discountPercent: '12' }), item({ discountPercent: '9' })]);
    expect(mixed.discountApproval).toEqual({ percent: '10.5', thresholdPercent: '10', state: 'needed' });
    await expect(o.send(o.member, mixed, 'link')).rejects.toMatchObject(REQUIRED);
    await expect(o.send(o.member, mixed, 'email', 'khach@example.test')).rejects.toMatchObject(REQUIRED);
    const usd = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: deal.id, currency: 'USD', lines: [item({ unitPrice: '19.99', discountPercent: '10.01' })] });
    expect(usd.discountApproval).toMatchObject({ percent: '10.01', state: 'needed' });
    await expect(o.send(o.member, usd, 'link')).rejects.toMatchObject(REQUIRED);
    // An optional line the customer can take counts, also when it starts switched off.
    const optional = await o.readyDraft(deal.id, [item(), item({ discountPercent: '60', optional: true, selected: false })]);
    expect(optional.discountApproval).toMatchObject({ state: 'needed' });
    // Combining a below-threshold line discount (5%) with a quote-level promo code (10%) exceeds 10% and holds send until approved.
    await o.exec(o.member, 'crm.promo_code.create', { code: 'SAVE10PCT', name: 'Giảm 10%', discountKind: 'percent', discountValue: '10', currency: 'VND' });
    await o.exec(o.member, 'crm.promo_code.create', { code: 'SAVE5PCT', name: 'Giảm 5%', discountKind: 'percent', discountValue: '5', currency: 'VND' });
    const withPromoBase = await o.readyDraft(deal.id, [item({ quantity: '1', unitPrice: '1000000', discountPercent: '5' })]);
    expect(withPromoBase.discountApproval).toBeNull();
    const withPromo = await o.exec<Quote>(o.member, 'crm.quote.apply_promo', { quoteId: withPromoBase.id, version: withPromoBase.version, code: 'SAVE10PCT' });
    expect(withPromo.discountApproval).toMatchObject({ percent: '14.5', thresholdPercent: '10', state: 'needed' });
    await expect(o.send(o.member, withPromo, 'link')).rejects.toMatchObject(REQUIRED);
    await o.exec(o.owner, 'crm.quote.decide_discount', { ...o.at(withPromo), approve: true });
    expect((await o.send(o.member, withPromo, 'link')).quote.status).toBe('sent');
    // Optional line switched off + 10% promo recalculates to 17.29% if customer enables the 9%-off option: held until approved.
    const optPromoBypassBase = await o.readyDraft(deal.id, [
      item({ quantity: '1', unitPrice: '1000000', discountPercent: '0' }),
      item({ quantity: '1', unitPrice: '9000000', discountPercent: '9', optional: true, selected: false }),
    ]);
    const optPromoBypass = await o.exec<Quote>(o.member, 'crm.quote.apply_promo', { quoteId: optPromoBypassBase.id, version: optPromoBypassBase.version, code: 'SAVE10PCT' });
    expect(optPromoBypass.discountApproval).toMatchObject({ percent: '17.29', thresholdPercent: '10', state: 'needed' });
    await expect(o.send(o.member, optPromoBypass, 'link')).rejects.toMatchObject(REQUIRED);
    // Optional line switched on + 5% promo is always 5% for any selection: never falsely held.
    const optPromoSafeBase = await o.readyDraft(deal.id, [
      item({ quantity: '1', unitPrice: '1000000', discountPercent: '0' }),
      item({ quantity: '1', unitPrice: '9000000', discountPercent: '0', optional: true, selected: true }),
    ]);
    const optPromoSafe = await o.exec<Quote>(o.member, 'crm.quote.apply_promo', { quoteId: optPromoSafeBase.id, version: optPromoSafeBase.version, code: 'SAVE5PCT' });
    expect(optPromoSafe.discountApproval).toBeNull();
    expect((await o.send(o.member, optPromoSafe, 'link')).quote.status).toBe('sent');
  });

  it('goes from the request to the approval to the send, and an edit after the approval asks again', async () => {
    const o = await org();
    const deal = await o.newDeal(await o.party('Công ty ABC'));
    await o.threshold(o.owner, '10');
    const draft = await o.readyDraft(deal.id, [item({ discountPercent: '15' })]);
    await expect(o.exec(o.viewer, 'crm.quote.request_discount_approval', o.at(draft))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const asked = await o.exec<Quote>(o.member, 'crm.quote.request_discount_approval', o.at(draft));
    expect(asked).toMatchObject({ version: draft.version, discountApproval: { percent: '15', state: 'requested' } });
    await expect(o.send(o.member, asked, 'link')).rejects.toMatchObject(REQUIRED);

    // The managers see it on Home, the member does not.
    const mine = async (user: string) => (await o.query<TodayItem[]>(user, 'crm.today', {})).filter((i) => i.title.key === 'crm.quoteDiscountApproval');
    expect(await mine(o.adminUser)).toEqual([expect.objectContaining({ id: `quote-discount:${draft.id}`, kind: 'flag', href: `/deals/${deal.id}?quote=${draft.id}` })]);
    expect(await mine(o.member)).toEqual([]);

    await expect(o.exec(o.member, 'crm.quote.decide_discount', { ...o.at(draft), approve: true })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(o.exec(o.adminUser, 'crm.quote.decide_discount', { quoteId: draft.id, version: draft.version - 1, approve: true })).rejects.toMatchObject({ code: 'STALE_VERSION' });
    const approved = await o.exec<Quote>(o.adminUser, 'crm.quote.decide_discount', { ...o.at(draft), approve: true });
    expect(approved).toMatchObject({ version: draft.version, discountApproval: { state: 'approved' } });
    expect(await mine(o.adminUser)).toEqual([]);

    // Edited after the approval, even to the same discount: the approval was of the draft as it stood.
    const edited = await o.exec<Quote>(o.member, 'crm.quote.save', { ...o.at(draft), lines: [item({ discountPercent: '40' })] });
    expect(edited.discountApproval).toMatchObject({ percent: '40', state: 'needed' });
    await expect(o.send(o.member, edited, 'link')).rejects.toMatchObject(REQUIRED);
    await o.exec(o.owner, 'crm.quote.decide_discount', { ...o.at(edited), approve: true });
    const sent = await o.send(o.member, edited, 'link');
    expect(sent.quote).toMatchObject({ status: 'sent', discountApproval: null });

    expect(await o.audits('crm.quote.decide_discount')).toEqual([
      expect.objectContaining({ approved: true, discountPercent: '15', thresholdPercent: '10', version: draft.version }),
      expect.objectContaining({ approved: true, discountPercent: '40', version: edited.version }),
    ]);
    expect(await o.audits('crm.quote.send')).toEqual([expect.objectContaining({ discountPercent: '40', discountThresholdPercent: '10', discountApproved: true })]);
    const stored = await admin((c) => c.query('SELECT discount_approved_by, discount_approved_pct::text AS pct FROM ludy_crm.quote WHERE org_id = $1 AND id = $2', [o.orgId, draft.id]));
    expect(stored.rows[0]).toEqual({ discount_approved_by: o.owner, pct: '40.00' });
  });

  it('turns a request down and leaves the draft held', async () => {
    const o = await org();
    const deal = await o.newDeal(await o.party('Công ty ABC'));
    await o.threshold(o.owner, '10');
    const draft = await o.readyDraft(deal.id, [item({ discountPercent: '15' })]);
    await o.exec(o.member, 'crm.quote.request_discount_approval', o.at(draft));
    expect((await o.exec<Quote>(o.owner, 'crm.quote.decide_discount', { ...o.at(draft), approve: false })).discountApproval).toMatchObject({ state: 'needed' });
    await expect(o.send(o.member, draft, 'link')).rejects.toMatchObject(REQUIRED);
    // Asked again under a threshold that is then raised above the discount: nothing is left to answer, on the quote or on Home.
    const mine = async () => (await o.query<TodayItem[]>(o.owner, 'crm.today', {})).filter((i) => i.title.key === 'crm.quoteDiscountApproval').length;
    await o.exec(o.member, 'crm.quote.request_discount_approval', o.at(draft));
    expect(await mine()).toBe(1);
    await o.threshold(o.owner, '20');
    expect(await mine()).toBe(0);
    expect((await o.send(o.member, draft, 'link')).quote.status).toBe('sent');
  });

  it('lets an owner or an admin send above the threshold directly, and the audit says it had no approval', async () => {
    const o = await org();
    const deal = await o.newDeal(await o.party('Công ty ABC'));
    await o.threshold(o.owner, '10');
    for (const user of [o.owner, o.adminUser]) {
      const draft = await o.readyDraft(deal.id, [item({ discountPercent: '15' })]);
      expect((await o.send(user, draft, 'link')).quote.status).toBe('sent');
    }
    expect(await o.audits('crm.quote.send')).toEqual([1, 2].map(() => expect.objectContaining({ discountPercent: '15', discountThresholdPercent: '10', discountApproved: false })));
  });

  it('keeps one org\'s threshold and quotes from another\'s', async () => {
    const a = await org();
    const b = await org();
    await a.threshold(a.owner, '10');
    const deal = await b.newDeal(await b.party('Công ty B'));
    const draft = await b.readyDraft(deal.id, [item({ discountPercent: '50' })]);
    expect(draft.discountApproval).toBeNull();
    await expect(a.exec(a.owner, 'crm.quote.decide_discount', { ...a.at(draft), approve: true })).rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND' });
    expect(await a.query<QuoteDiscountApproval | null>(a.owner, 'crm.quote.discount_check', { quoteId: draft.id })).toBeNull();
    expect((await b.send(b.member, draft, 'link')).quote.status).toBe('sent');
  });
});
