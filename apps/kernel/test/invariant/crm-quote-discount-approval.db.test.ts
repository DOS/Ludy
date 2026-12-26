// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security invariants of the quote discount threshold (#11936): only an owner or an admin approves a discount, in their own name and for the draft as it stands; a member's send
// above the threshold is refused by the database without that approval, also when a line changed after it; and an eSign envelope of the draft is held as the send is.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, Quote } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM quote discount approval security invariants (#11936)', () => {
  const dbName = `ludy_test_inv_quote_discount_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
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

    const commands = [...kernelCommands, ...crmCommands, ...signCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...signQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function org() {
    const person = (name: string) => upsertIdentity(db, { issuer: 'inv-quote-discount', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@inv-discount.test`, name: null });
    const owner = await person('owner');
    const member = await person('member');
    const adminUser = await person('admin');
    const { orgId } = await createOrg(rt, asUser(owner), 'Công ty Bán');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin')", [orgId, member, adminUser]));
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    // A member's draft at 15% off, in an org whose threshold is 10%.
    const discounted = async () => {
      const partyId = await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Mua', 'organization') RETURNING id", [orgId]).then((r) => r.rows[0]!.id));
      await exec(owner, 'crm.pipeline.setup', {});
      await exec(owner, 'crm.quote_setting.set', { validDays: 14, defaultVat: '10%', defaultTerms: null, discountApprovalThresholdPct: '10' });
      const deal = await exec<Deal>(member, 'crm.deal.create', { partyId, title: 'Gói năm', amount: '15000000', expectedClose: null });
      return exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines: [{ kind: 'item', description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', discountPercent: '15' }] });
    };
    return { orgId, owner, member, adminUser, exec, discounted };
  }

  async function as<T>(orgId: string, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool!.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, user, orgId);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  it('is held by the database: a member cannot write an approval, an approver only their own for the current version, and a member\'s send straight to the table is refused', async () => {
    const o = await org();
    const draft = await o.discounted();
    const approve = (user: string, by: string, version: number) =>
      as(o.orgId, user, (c) => c.query('UPDATE ludy_crm.quote SET discount_approved_version = $3, discount_approved_by = $4, discount_approved_at = now(), discount_approved_pct = 15 WHERE org_id = $1 AND id = $2', [o.orgId, draft.id, version, by]));
    await expect(approve(o.member, o.member, draft.version)).rejects.toThrow('QUOTE_DISCOUNT_MANAGER_ONLY');
    await expect(approve(o.member, o.owner, draft.version)).rejects.toThrow('QUOTE_DISCOUNT_MANAGER_ONLY');
    await expect(approve(o.owner, o.adminUser, draft.version)).rejects.toThrow('QUOTE_FORBIDDEN');
    await expect(approve(o.owner, o.owner, draft.version + 1)).rejects.toThrow('QUOTE_FORBIDDEN');
    expect((await approve(o.owner, o.owner, draft.version)).rowCount).toBe(1);
    // An approval never rides on an edit.
    await expect(
      as(o.orgId, o.owner, (c) => c.query('UPDATE ludy_crm.quote SET version = version + 1, discount_approved_version = version + 1, discount_approved_by = $3, discount_approved_at = now(), discount_approved_pct = 15 WHERE org_id = $1 AND id = $2', [o.orgId, draft.id, o.owner])),
    ).rejects.toThrow('QUOTE_FORBIDDEN');
    await expect(as(o.orgId, o.member, (c) => c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]))).rejects.toThrow('QUOTE_DISCOUNT_APPROVAL_REQUIRED');
    // For an owner this guard steps aside: the send's own checks answer.
    await expect(as(o.orgId, o.owner, (c) => c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]))).rejects.toThrow('QUOTE_FORBIDDEN');
    // A member cannot turn the threshold off either: the row is not theirs to update.
    const off = await as(o.orgId, o.member, (c) => c.query('UPDATE ludy_crm.quote_setting SET discount_approval_threshold_pct = NULL WHERE org_id = $1', [o.orgId]));
    expect(off.rowCount).toBe(0);
    // Approved, then a line added or promo_discount_amount raised with the version left as it was: the digest of what was approved no longer matches.
    const promo = await o.exec<{ id: string }>(o.owner, 'crm.promo_code.create', { code: 'TAMPER10', name: 'Giảm 10%', discountKind: 'percent', discountValue: '10', currency: 'VND' });
    await o.exec(o.owner, 'crm.quote.decide_discount', { quoteId: draft.id, version: draft.version, approve: true });
    await expect(
      as(o.orgId, o.member, async (c) => {
        await c.query("INSERT INTO ludy_crm.quote_line (org_id, quote_id, line_no, kind, description, quantity, unit_price, discount_percent, vat_rate) VALUES ($1, $2, 99, 'item', 'Thêm', 1, 1000000, 90, '10%')", [o.orgId, draft.id]);
        await c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]);
      }),
    ).rejects.toThrow('QUOTE_DISCOUNT_APPROVAL_REQUIRED');
    await expect(
      as(o.orgId, o.member, async (c) => {
        await c.query("UPDATE ludy_crm.quote SET promo_code_id = $3, promo_code = 'TAMPER10', promo_discount_amount = 500000, total = subtotal + vat_amount - 500000 WHERE org_id = $1 AND id = $2", [o.orgId, draft.id, promo.id]);
        await c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]);
      }),
    ).rejects.toThrow('QUOTE_DISCOUNT_APPROVAL_REQUIRED');
    // Optional line off + 10% promo (17.29% when customer enables the 9% option) is also refused directly by the DB guard.
    const optPromoDraft = await o.exec<Quote>(o.member, 'crm.quote.save', {
      dealId: draft.dealId,
      lines: [
        { kind: 'item', description: 'Mục chính', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%', discountPercent: '0' },
        { kind: 'item', description: 'Tùy chọn', unit: 'gói', quantity: '1', unitPrice: '9000000', vatRate: '10%', discountPercent: '9', optional: true, selected: false },
      ],
    });
    const optPromoApplied = await o.exec<Quote>(o.member, 'crm.quote.apply_promo', { quoteId: optPromoDraft.id, version: optPromoDraft.version, code: 'TAMPER10' });
    await expect(as(o.orgId, o.member, (c) => c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, optPromoApplied.id]))).rejects.toThrow('QUOTE_DISCOUNT_APPROVAL_REQUIRED');
    // Even after owner approves a promo-backed draft, raising the promo code's discount_value invalidates the digest and blocks send.
    await o.exec(o.owner, 'crm.quote.decide_discount', { quoteId: optPromoApplied.id, version: optPromoApplied.version, approve: true });
    await expect(
      as(o.orgId, o.member, async (c) => {
        await c.query("UPDATE ludy_crm.promo_code SET discount_value = 50 WHERE org_id = $1 AND id = $2", [o.orgId, promo.id]);
        await c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, optPromoApplied.id]);
      }),
    ).rejects.toThrow('QUOTE_DISCOUNT_APPROVAL_REQUIRED');
    // Untouched, the approval holds and the send's own checks answer.
    await expect(as(o.orgId, o.member, (c) => c.query("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]))).rejects.toThrow('QUOTE_FORBIDDEN');
    // Nobody writes the digest.
    await expect(as(o.orgId, o.owner, (c) => c.query("UPDATE ludy_crm.quote SET discount_approved_digest = 'x' WHERE org_id = $1 AND id = $2", [o.orgId, draft.id]))).rejects.toMatchObject({ code: '42501' });
  });

  it('holds an eSign envelope of the draft as it holds the send, with or without the quote version named', async () => {
    const o = await org();
    const draft = await o.discounted();
    const create = (user: string, over: Record<string, unknown> = {}) => o.exec(user, 'sign.envelope.create', { title: 'Báo giá', sourceKind: 'crm_quote', sourceId: draft.id, sourceFileId: randomUUID(), ...over });
    const REQUIRED = { code: 'QUOTE_DISCOUNT_APPROVAL_REQUIRED' };
    await expect(create(o.member)).rejects.toMatchObject(REQUIRED);
    await expect(create(o.member, { expectedQuoteVersion: draft.version })).rejects.toMatchObject(REQUIRED);
    // An envelope made before the discount was raised is held when it is sent.
    const envelopeId = await admin(async (c) => {
      const fileId = randomUUID();
      const id = randomUUID();
      const sha = randomUUID().replaceAll('-', '').repeat(2);
      await c.query("INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, generation) VALUES ($1, $2, $3, $4, 'quote.pdf', 'application/pdf', '100', 'sign_document', $5)", [o.orgId, fileId, sha, `org/${o.orgId}/${sha}`, `content:${sha}`]);
      await c.query(
        "INSERT INTO ludy_sign.envelope (org_id, id, title, status, source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256, created_by) VALUES ($1, $2, 'Báo giá', 'draft', 'crm_quote', $3, $4, $5, $6, $7, $8)",
        [o.orgId, id, draft.id, fileId, `org/${o.orgId}/${sha}`, `content:${sha}`, sha, o.member],
      );
      return id;
    });
    await expect(o.exec(o.member, 'sign.envelope.send', { envelopeId })).rejects.toMatchObject(REQUIRED);
    await expect(o.exec(o.member, 'sign.envelope.schedule_send', { envelopeId, sendAt: new Date(Date.now() + 86_400_000).toISOString() })).rejects.toMatchObject(REQUIRED);
    // The other ways to make an envelope of the quote: from a template, as a revision of one, and as a copy of one.
    await expect(o.exec(o.member, 'sign.template.instantiate', { templateId: randomUUID(), sourceKind: 'crm_quote', sourceId: draft.id, recipients: [] })).rejects.toMatchObject(REQUIRED);
    await expect(o.exec(o.member, 'sign.envelope.create_revision', { parentEnvelopeId: envelopeId })).rejects.toMatchObject(REQUIRED);
    await expect(o.exec(o.member, 'sign.envelope.duplicate', { envelopeId })).rejects.toMatchObject(REQUIRED);
    // Approved, or for an owner, the discount no longer answers: the envelope's own checks do.
    const other = (e: unknown) => (e as { code?: string }).code;
    expect(await create(o.owner).then(() => 'ok', other)).not.toBe(REQUIRED.code);
    await o.exec(o.owner, 'crm.quote.decide_discount', { quoteId: draft.id, version: draft.version, approve: true });
    expect(await create(o.member).then(() => 'ok', other)).not.toBe(REQUIRED.code);
    expect(await o.exec(o.member, 'sign.envelope.send', { envelopeId }).then(() => 'ok', other)).not.toBe(REQUIRED.code);
  });
});
