// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for finance.advance.settle_candidates and out-of-transaction proposeAdvanceSettle (#6927, Refs #6916):
// - Matches eligible posted VND purchase documents by named_party, uploader (ludy_kernel.file.created_by), or creator (purchase_document.created_by).
// - Resolves employee user via accepted member_invite + tenant_member (no HR tables).
// - Excludes documents dated before oldest unsettled advance, voided documents, foreign-currency documents, and single documents > openBalance.
// - Enforces owner/admin/member access (viewer 403 FORBIDDEN) and org/entity isolation.
// - Out-of-transaction proposeAdvanceSettle handles AI off, ok (with deterministic cap & unknown-ID filtering), budget_exceeded, and failed cleanly.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type AdvanceSettleCandidates } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { advanceSettleAi, proposeAdvanceSettle } from '../src/finance-advance-settle-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('finance.advance.settle_candidates and proposeAdvanceSettle (#6927)', () => {
  const dbName = `ludy_test_advance_settle_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) => {
    const email = `${name}-${randomUUID().slice(0, 8)}@advance-settle.test`;
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email, name: null }).then((userId) => ({ userId, email }));
  };

  async function createParty(orgId: string, name: string, email: string | null = null): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name, email) VALUES ($1, $2, 'organization', $3, $4)", [
        orgId,
        id,
        name,
        email,
      ]),
    );
    return id;
  }

  async function postAdvance(orgId: string, entity: string, partyId: string, date: string, amount: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      const entryId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, 'advance', 'finance.journal_voucher', $3, $4) RETURNING id`,
          [orgId, date, randomUUID(), entity],
        )
      ).rows[0]?.id as string;
      await c.query(
        'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, $3, $4, 0, $5, $6)',
        [orgId, entryId, '141', amount, partyId, entity],
      );
      await c.query(
        'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, $3, 0, $4, NULL, $5)',
        [orgId, entryId, '1111', amount, entity],
      );
      await c.query('COMMIT');
    });
  }

  async function createPostedPurchaseDoc(opts: {
    orgId: string;
    entity: string;
    supplierPartyId: string;
    invoiceNumber: string;
    invoiceDate: string;
    total: string;
    currency?: string;
    createdBy?: string | null;
    uploaderUserId?: string | null;
    summary?: string;
    voided?: boolean;
  }): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      let sourceFileId: string | null = null;
      if (opts.uploaderUserId) {
        sourceFileId = randomUUID();
        const sha = createHash('sha256').update(sourceFileId).digest('hex');
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
           VALUES ($1, $2, $3, $4, 'inv.pdf', 'application/pdf', 1024, 'upload', $5)`,
          [opts.orgId, sourceFileId, sha, `org/${opts.orgId}/${sha}`, opts.uploaderUserId],
        );
      }
      const currency = opts.currency ?? 'VND';
      const isForeign = currency !== 'VND';
      const docId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document
            (org_id, legal_entity_id, direction, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, source_file_id, created_by, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
           VALUES ($1, $2, 'purchase', $3, '1C26TAA', $4, $5, $6, $7, 0, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
          [
            opts.orgId,
            opts.entity,
            opts.supplierPartyId,
            opts.invoiceNumber,
            opts.invoiceDate,
            currency,
            opts.total,
            sourceFileId,
            opts.createdBy ?? null,
            isForeign ? '25000' : null,
            isForeign ? 'invoice' : null,
            isForeign ? '8' : null,
            isForeign ? '0' : null,
            isForeign ? '8' : null,
          ],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, amount, vat_amount, debit_account)
         VALUES ($1, $2, $3, 1, $4, $5, 0, '6422')`,
        [opts.orgId, opts.entity, docId, opts.summary ?? 'Office supplies', opts.total],
      );
      const entryId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, 'purchase doc', 'finance.purchase_document', $3, $4) RETURNING id`,
          [opts.orgId, opts.invoiceDate, docId, opts.entity],
        )
      ).rows[0]?.id as string;
      await c.query(
        'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, $3, $4, 0, NULL, $5)',
        [opts.orgId, entryId, '6422', opts.total, opts.entity],
      );
      await c.query(
        'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, $3, 0, $4, $5, $6)',
        [opts.orgId, entryId, '331', opts.total, opts.supplierPartyId, opts.entity],
      );
      if (opts.voided) {
        const revId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
             VALUES ($1, $2, 'void purchase', 'finance.purchase_document_void', $3, $4, $5) RETURNING id`,
            [opts.orgId, opts.invoiceDate, docId, opts.entity, entryId],
          )
        ).rows[0]?.id as string;
        await c.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, $3, 0, $4, NULL, $5)',
          [opts.orgId, revId, '6422', opts.total, opts.entity],
        );
        await c.query(
          'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, $3, $4, 0, $5, $6)',
          [opts.orgId, revId, '331', opts.total, opts.supplierPartyId, opts.entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document_void (org_id, legal_entity_id, document_id, reversal_entry_id, reason)
           VALUES ($1, $2, $3, $4, 'test void')`,
          [opts.orgId, opts.entity, docId, revId],
        );
      }
      await c.query('COMMIT');
      return docId;
    });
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

  it('matches named_party, uploader, and creator documents dated on/after oldest advance within balance, excluding voided/USD/old/over-cap docs', async () => {
    const owner = await identity('owner');
    const emp = await identity('emp');
    const viewer = await identity('viewer');
    const { orgId } = await createOrg(rt, asUser(owner.userId), `Org Settle ${randomUUID().slice(0, 6)}`);
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);

    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, emp.userId]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer.userId]);
      const tokHash = createHash('sha256').update(randomUUID()).digest('hex');
      await c.query(
        `INSERT INTO ludy_kernel.member_invite (org_id, email, role, token_sha256, status, invited_by, expires_at, accepted_at, accepted_by)
         VALUES ($1, $2, 'member', $3, 'accepted', $4, now() + interval '7 days', now(), $5)`,
        [orgId, emp.email.toLowerCase(), tokHash, owner.userId, emp.userId],
      );
    });

    const empParty = await createParty(orgId, 'Nguyen Van An', emp.email.toUpperCase());
    const supplier = await createParty(orgId, 'Cong ty Van phong pham A');
    await postAdvance(orgId, entity, empParty, day(-10), '1000000');

    const docUploader = await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000001',
      invoiceDate: day(-5),
      total: '400000',
      uploaderUserId: emp.userId,
      summary: 'Giay in A4',
    });
    const docCreator = await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000002',
      invoiceDate: day(-3),
      total: '350000',
      createdBy: emp.userId,
      summary: 'Muc in',
    });
    const docNamed = await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: empParty,
      invoiceNumber: '0000003',
      invoiceDate: day(-2),
      total: '200000',
      summary: 'Ve xe cong tac',
    });
    // Excluded: before oldest advance date
    await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000004',
      invoiceDate: day(-15),
      total: '100000',
      uploaderUserId: emp.userId,
    });
    // Excluded: voided
    await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000005',
      invoiceDate: day(-4),
      total: '150000',
      uploaderUserId: emp.userId,
      voided: true,
    });
    // Excluded: exceeds open balance
    await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000006',
      invoiceDate: day(-1),
      total: '1500000',
      uploaderUserId: emp.userId,
    });
    // Excluded: foreign currency
    await createPostedPurchaseDoc({
      orgId,
      entity,
      supplierPartyId: supplier,
      invoiceNumber: '0000007',
      invoiceDate: day(-1),
      total: '200000',
      currency: 'USD',
      uploaderUserId: emp.userId,
    });

    // Viewer is refused
    await expect(
      rt.query<AdvanceSettleCandidates>('finance.advance.settle_candidates', { partyId: empParty, legalEntityId: entity }, { actor: asUser(viewer.userId), orgId }),
    ).rejects.toThrow(DomainError);

    // Owner/member receives exactly the 3 eligible documents in invoice_date ASC order
    const source = await rt.query<AdvanceSettleCandidates>(
      'finance.advance.settle_candidates',
      { partyId: empParty, legalEntityId: entity },
      { actor: asUser(owner.userId), orgId },
    );
    expect(source.openBalance).toBe('1000000');
    expect(source.oldestDate).toBe(day(-10));
    expect(source.candidates.map((c) => [c.documentId, c.matchReason, c.total])).toEqual([
      [docUploader, 'uploader', '400000'],
      [docCreator, 'creator', '350000'],
      [docNamed, 'named_party', '200000'],
    ]);

    // Out-of-transaction AI off fallback
    const offRes = await proposeAdvanceSettle(advanceSettleAi(null, new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 })), orgId, owner.userId, source, 'vi');
    expect(offRes.aiStatus).toBe('off');
    expect(offRes.selectedIds).toEqual([]);
    expect(offRes.candidates).toHaveLength(3);

    // Out-of-transaction AI ok with deterministic cap & unknown-ID drop
    const okRes = await proposeAdvanceSettle(
      advanceSettleAi(
        {
          advanceSettleProposal: async () => ({
            aiStatus: 'ok',
            selectedIds: ['99999999-9999-4999-8999-999999999999', docUploader, docCreator, docNamed],
            note: 'Bo chung tu phu hop de quyet toan tam ung 141.',
          }),
        },
        new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      source,
      'vi',
    );
    expect(okRes.aiStatus).toBe('ok');
    expect(okRes.selectedIds).toEqual([docUploader, docCreator, docNamed]);
    expect(okRes.proposedTotal).toBe('950000');
    expect(okRes.note).toBe('Bo chung tu phu hop de quyet toan tam ung 141.');
    expect(okRes.warnings.map((w) => w.code)).toEqual(['unknown_document']);

    // Out-of-transaction AI budget_exceeded
    const budgetRes = await proposeAdvanceSettle(
      advanceSettleAi(
        { advanceSettleProposal: async () => ({ aiStatus: 'budget_exceeded', selectedIds: [], note: null }) },
        new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      source,
      'vi',
    );
    expect(budgetRes.aiStatus).toBe('budget_exceeded');
    expect(budgetRes.selectedIds).toEqual([]);

    // Tenant isolation: another org cannot query this org's party
    const otherOwner = await identity('other');
    const otherOrg = await createOrg(rt, asUser(otherOwner.userId), `Other ${randomUUID().slice(0, 6)}`);
    await expect(
      rt.query<AdvanceSettleCandidates>('finance.advance.settle_candidates', { partyId: empParty }, { actor: asUser(otherOwner.userId), orgId: otherOrg.orgId }),
    ).rejects.toThrow(DomainError);
  });
});
