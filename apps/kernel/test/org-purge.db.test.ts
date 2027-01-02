// The operator's org-purge role on PostgreSQL 17 (issue #1024): each precondition refuses with nothing changed, a purge
// keeps the books (the booked document's file and blob, its party anonymized) and what append-only rows pin, deletes
// the rest with its blobs, closes the org and writes one audit row with counts and the reason, a rerun changes
// nothing, a failed blob delete rolls everything back, held blobs stay, and another org is untouched. Who may run it is
// in test/invariant/org-purge.db.test.ts. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteLinkCreated, QuoteSent } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import type { ExtractClient } from '@ludy/extract-contract';
import type { ParsedInvoice } from '@ludy/l10n-vn';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import { orgPurgeCommand, parseOrgPurgeArgs, runOrgPurge, type HeldCheck } from '../src/org-purge.ts';
import { inProcessExtract } from './extract-service.ts';
import { KEPT, purgeCoverageProblems, readMigrations, readPurgeCatalog } from './org-purge-coverage.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const PARSED = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
const DAY = 24 * 60 * 60 * 1000;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  failDeletes = false;
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    if (this.failDeletes) throw new Error('store unavailable');
    this.blobs.delete(key);
  }
}

const suite = ADMIN ? describe : describe.skip;

suite('org purge on PostgreSQL (#1024)', () => {
  const dbName = `ludy_test_orgpurge_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let worker: Runtime;
  const store = new MemoryStore();
  let held: string | null = null;
  const isHeld: HeldCheck = async (key) => key === held;
  const extract = inProcessExtract();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const one = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) => admin(async (c) => (await c.query<T>(text, values)).rows[0] as T);
  const count = async (table: string, orgId: string) => Number((await one<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1`, [orgId])).n);

  async function ingest(orgId: string, userId: string, bytes: Uint8Array, filename: string) {
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(userId), orgId },
    );
    return { fileId, storageKey };
  }

  // An org with an owner, an admin, a booked purchase invoice (its file, party and journal entry), an unbooked file, a
  // party nothing books, a task with a comment (append-only) under a parent task and a position, and a task without.
  async function seed(name: string) {
    const tag = randomUUID().slice(0, 8);
    const ownerEmail = `owner-${tag}@purge.test`;
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-${tag}`, email: ownerEmail, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: `member-${tag}`, email: `member-${tag}@purge.test`, name: null });
    const org = await createOrg(rt, asUser(owner), name);
    const { acceptPath } = await rt.execute<{ acceptPath: string }>('kernel.member.invite.create', { email: `member-${tag}@purge.test`, role: 'admin' }, { actor: asMfa(owner), orgId: org.orgId });
    await rt.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(member) });
    // A connected extension device of that member (#2740): the purge deletes it with the org, and the member rows going
    // after it must not make the removal trigger write an audit row of a purged org.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, user_id, token_hash, device_name, scopes, expires_at, created_by)
         VALUES ($1, $2, $3, 'Purge test device', ARRAY['meetings'], now() + interval '30 days', $2)`,
        [org.orgId, member, randomBytes(32)],
      ),
    );

    const booked = await ingest(org.orgId, owner, FIXTURE, 'booked.xml');
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, booked.fileId);
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId: org.orgId });
    await rt.execute(
      'kernel.proposal.approve',
      { acceptUnverifiedSignature: true, id: proposalId, revision: detail.revision, lineAccounts: [{ lineNo: 1, account: '6422' }] },
      // Four eyes (P10): the owner uploaded it, the admin approves.
      { actor: asMfa(member), orgId: org.orgId },
    );
    const loose = await ingest(org.orgId, owner, new TextEncoder().encode(`<loose>${tag}</loose>`), 'loose.xml');
    // The signed XML of the issued sales e-invoice below (#2502): the legal original of an output invoice, kept with the books after the draft that names it is deleted.
    const signed = await ingest(org.orgId, owner, new TextEncoder().encode(`<signed>${tag}</signed>`), 'signed.xml');

    const partyEmail = `seller-${tag}@purge.test`;
    const ids = await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.party SET email = $2, phone = '0900000000', job_title = 'Giám đốc', website = 'https://example.com' WHERE org_id = $1`, [org.orgId, partyEmail]);
      const stray = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, kind, name, email) VALUES ($1, 'person', 'Stray', $2) RETURNING id`, [org.orgId, `stray-${tag}@purge.test`])).rows[0]?.id;
      const position = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.position (org_id, title, module, role_key) VALUES ($1, 'Kế toán', 'finance', 'accountant') RETURNING id`, [org.orgId])).rows[0]?.id;
      const parent = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type) VALUES ($1, 'Parent', 'human', 'system') RETURNING id`, [org.orgId])).rows[0]?.id;
      const pinned = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, parent_task_id, assignee_position_id) VALUES ($1, 'Pinned', 'human', 'system', $2, $3) RETURNING id`,
          [org.orgId, parent, position],
        )
      ).rows[0]?.id;
      await c.query(`INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type) VALUES ($1, $2, 'Đã xem', 'system')`, [org.orgId, pinned]);
      // A minutes template the org wrote (#3578): a working row, deleted with the org's others.
      await c.query(`INSERT INTO ludy_meetings.minutes_template (org_id, name, sections, created_by) VALUES ($1, 'Mẫu họp dự án', '[{"key":"s1","title":"Nội dung","hint":""}]'::jsonb, $2)`, [org.orgId, owner]);
      // A term of the org's glossary (#4043): a working row, deleted with the org's others.
      await c.query(`INSERT INTO ludy_meetings.glossary_term (org_id, term, created_by) VALUES ($1, 'Crove', $2)`, [org.orgId, owner]);
      // A bank feed account (#2044) and its connection: the account is deleted before the connection it references.
      const feedConnection = randomUUID();
      await c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [org.orgId, feedConnection, 'bank_sandbox', `feed-${tag}`, 'Ngân hàng', owner],
      );
      await c.query(`INSERT INTO ludy_finance.bank_feed_account (org_id, channel_connection_id, external_account_id, bank_account) VALUES ($1, $2, 'SBX-001', '1121')`, [org.orgId, feedConnection]);
      // The number of a bank account (#2183), recorded without a bank feed: a working row, deleted with the org's others.
      await c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, bank_account, account_number) VALUES ($1, '1121', '0123456789')`, [org.orgId]);
      // A sales e-invoice (#2500): a series, and a draft with two lines. The issue job's move on is made below, in a system context: the guards of a draft and its
      // lines let one that has left `draft` go only with the org.
      const einvoiceSeries = (await c.query<{ id: string }>(`INSERT INTO ludy_finance.einvoice_series (org_id, provider, template_no, symbol, is_default) VALUES ($1, 'sandbox', '1', 'C26TSB', true) RETURNING id`, [org.orgId])).rows[0]?.id;
      const einvoiceDraft = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.einvoice_draft (org_id, series_id, invoice_date, buyer_kind, subtotal, vat_amount, total) VALUES ($1, $2, current_date, 'consumer', 300000, 30000, 330000) RETURNING id`,
          [org.orgId, einvoiceSeries],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft_line (org_id, draft_id, line_no, description, quantity, unit_price, amount, vat_rate, vat_amount) VALUES
           ($1, $2, 1, 'Hàng A', 1, 100000, 100000, '10%', 10000), ($1, $2, 2, 'Hàng B', 2, 100000, 200000, '10%', 20000)`,
        [org.orgId, einvoiceDraft],
      );
      // A connection to an e-invoice provider (#2501): its channel connection (with a credential row) and the row that files it under the entity. Deleted with the
      // org's working rows, before the channel connection it references.
      const einvoiceChannel = randomUUID();
      await c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [org.orgId, einvoiceChannel, 'einvoice_sandbox', `einvoice-${tag}`, 'Hóa đơn thử', owner],
      );
      await c.query(`INSERT INTO ludy_finance.einvoice_connection (org_id, channel_connection_id, provider, seller_tax_code) VALUES ($1, $2, 'einvoice_sandbox', '0101234564')`, [org.orgId, einvoiceChannel]);
      // A connection to a marketplace (#2519): its channel connection and the row that files it under the entity and a platform; deleted with the working rows, before the channel connection.
      const marketplaceChannel = randomUUID();
      await c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [org.orgId, marketplaceChannel, 'marketplace_sandbox', `marketplace-${tag}`, 'Sàn thử', owner],
      );
      await c.query(`INSERT INTO ludy_finance.marketplace_connection (org_id, channel_connection_id, provider, platform) VALUES ($1, $2, 'marketplace_sandbox', 'shopee')`, [org.orgId, marketplaceChannel]);
      // A connection to MISA AMIS (#3875): its channel connection and the row that files it under the entity; deleted with the working rows, before the channel connection.
      const misaAmisChannel = randomUUID();
      await c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [org.orgId, misaAmisChannel, 'accounting_misa_amis', `misa-amis-${tag}`, 'MISA AMIS thử', owner],
      );
      const misaAmisConnection = (
        await c.query<{ id: string; legal_entity_id: string }>(`INSERT INTO ludy_finance.misa_amis_connection (org_id, channel_connection_id) VALUES ($1, $2) RETURNING id, legal_entity_id`, [org.orgId, misaAmisChannel])
      ).rows[0] as { id: string; legal_entity_id: string };
      // A voucher part pushed to it (#3902): deleted with the connection's working rows, before the connection.
      await c.query(
        `INSERT INTO ludy_finance.misa_amis_push (org_id, legal_entity_id, connection_id, source_type, source_id, voucher_type, org_refid, org_refno, payload_digest)
         VALUES ($1, $2, $3, 'cash_voucher', $4, 5, $5, 'PT-PURGE', $6)`,
        [org.orgId, misaAmisConnection.legal_entity_id, misaAmisConnection.id, randomUUID(), randomUUID(), 'b'.repeat(64)],
      );
      // Stock (#2512): an item, the name a source uses for it and two moves (the second a reversal of the first), the first made by the owner. The moves are append-only and the
      // purge keeps them with the books: removing the owner's membership must not touch the row that names them.
      const stockItem = (
        await c.query<{ id: string }>(`INSERT INTO ludy_finance.stock_item (org_id, code, name, unit, stock_account) VALUES ($1, 'SP-PURGE', 'Hàng thử', 'cái', '156') RETURNING id`, [org.orgId])
      ).rows[0]?.id;
      await c.query(`INSERT INTO ludy_finance.stock_alias (org_id, item_id, alias_key) VALUES ($1, $2, 'hàng thử')`, [org.orgId, stockItem]);
      const stockIn = (await c.query<{ id: string }>(`INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, created_by) VALUES ($1, $2, current_date, 5, 'manual', $3) RETURNING id`, [org.orgId, stockItem, owner])).rows[0]?.id;
      await c.query(`INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, reverses_move_id) VALUES ($1, $2, current_date, -5, 'reversal', $3)`, [org.orgId, stockItem, stockIn]);
      // An approved Social post (append-only approval, #1032): its approval, variant, post and channel connection.
      const connection = randomUUID();
      await c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [org.orgId, connection, 'sandbox', `acct-${tag}`, 'Kênh', owner],
      );
      const post = (await c.query<{ id: string }>(`INSERT INTO ludy_social.post (org_id, body, author_user_id) VALUES ($1, 'Bài đã duyệt', $2) RETURNING id`, [org.orgId, owner])).rows[0]?.id;
      const hash = `sha256:${'a'.repeat(64)}`;
      const variant = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_social.post_variant (org_id, post_id, channel_connection_id, provider, content_hash, status) VALUES ($1, $2, $3, 'sandbox', $4, 'approved') RETURNING id`,
          [org.orgId, post, connection, hash],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_social.post_approval (org_id, post_id, variant_id, revision, content_hash, decision, decided_by, snapshot) VALUES ($1, $2, $3, 1, $4, 'approved', $5, '{}')`,
        [org.orgId, post, variant, hash, member],
      );
      const free = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type) VALUES ($1, 'Free', 'human', 'system') RETURNING id`, [org.orgId])).rows[0]?.id;
      // A customer's two images (CV5c, #2357): one stored, with its blob in the store under its own key, one still pending. Deleted with the
      // org's other rows, the stored one's blob in the same command.
      const thread = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id) VALUES ($1, $2, 'direct', $3) RETURNING id`,
          [org.orgId, connection, `thread-${tag}`],
        )
      ).rows[0]?.id;
      const message = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, external_message_id, sent_at, author_kind, body)
           VALUES ($1, $2, $3, 'direct', 1, 'in', $4, now(), 'contact', '[Khách gửi ảnh]') RETURNING id`,
          [org.orgId, thread, connection, `msg-${tag}`],
        )
      ).rows[0]?.id;
      const imageBytes = new TextEncoder().encode(`image-${tag}`);
      const imageKey = `conversation/${org.orgId}/${randomBytes(32).toString('hex')}`;
      const pendingKey = `conversation/${org.orgId}/${randomBytes(32).toString('hex')}`;
      store.blobs.set(imageKey, imageBytes);
      await c.query(
        `INSERT INTO ludy_kernel.conversation_attachment (org_id, message_id, channel_connection_id, kind, state, source_url, storage_key, generation, sha256, content_type, size_bytes, stored_at)
         VALUES ($1, $2, $3, 'direct', 'stored', NULL, $4, $5, $6, 'image/png', $7, now()),
                ($1, $2, $3, 'direct', 'pending', $8, $9, NULL, NULL, NULL, NULL, NULL)`,
        [org.orgId, message, connection, imageKey, `content:${'b'.repeat(64)}`, 'b'.repeat(64), imageBytes.byteLength, `https://cdn.zdn.vn/${tag}.png`, pendingKey],
      );
      // A customer only a ledger line names (a sale on 131): no foreign key points at it. A person who works at a company no voucher names (#2438): the company goes
      // and the kept person's link with it (ON DELETE SET NULL), instead of the purge stopping on the foreign key.
      const ledgerParty = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, kind, name, email, job_title, website) VALUES ($1, 'person', 'Khách nợ', $2, 'Trưởng phòng', 'https://example.com/khach-no') RETURNING id`, [org.orgId, `ledger-${tag}@purge.test`])).rows[0]?.id;
      const oldCompany = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'organization', 'Công ty cũ của khách nợ') RETURNING id`, [org.orgId])).rows[0]?.id;
      await c.query('UPDATE ludy_kernel.party SET company_id = $3 WHERE org_id = $1 AND id = $2', [org.orgId, ledgerParty, oldCompany]);
      await c.query('BEGIN');
      const entry = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, current_date, 'Bán hàng', 'test.sale', $2) RETURNING id`,
          [org.orgId, randomUUID()],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, '131', 500000, 0, $3), ($1, $2, 2, '511', 0, 500000, NULL)`,
        [org.orgId, entry, ledgerParty],
      );
      await c.query('COMMIT');
      // A reversal of that sale (ADR-0021 s5, #6272): the mirror entry is posted with source_type 'reversal' and names the ORIGINAL entry, never its proposal; the executed proposal names
      // the original in its payload, and stays with the books as their approval trail. A rejected request to reverse the same entry is a working row and goes. Made with the guards
      // off (a fixture: the mirror rule and the approval have their own tests).
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const reversal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, source_revision, reverses_entry_id) VALUES ($1, current_date, 'Đảo bút toán bán hàng', 'reversal', $2, 1, $2) RETURNING id`,
          [org.orgId, entry],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, '131', 0, 500000, $3), ($1, $2, 2, '511', 500000, 0, NULL)`,
        [org.orgId, reversal, ledgerParty],
      );
      const reversalPayload = JSON.stringify({ entryId: entry, entryDate: new Date().toISOString().slice(0, 10), reason: 'Hủy đơn' });
      // The first request to reverse it expired and was resubmitted: the executed proposal below resubmits it (proposal.resubmitted_from, a foreign key with no delete action), so the
      // expired one has to stay with it or the purge stops on the key.
      const expiredReversal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, status) VALUES ($1, 'finance.journal_reversal', 'finance.journal.reverse', 'Đảo bút toán bán hàng', $2::jsonb, 'expired') RETURNING id`,
          [org.orgId, reversalPayload],
        )
      ).rows[0]?.id;
      const reversalProposal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, status, resubmitted_from) VALUES ($1, 'finance.journal_reversal', 'finance.journal.reverse', 'Đảo bút toán bán hàng', $2::jsonb, 'executed', $3) RETURNING id`,
          [org.orgId, reversalPayload, expiredReversal],
        )
      ).rows[0]?.id;
      const rejectedReversal = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, status) VALUES ($1, 'finance.journal_reversal', 'finance.journal.reverse', 'Đảo bút toán bán hàng', $2::jsonb, 'rejected') RETURNING id`,
          [org.orgId, reversalPayload],
        )
      ).rows[0]?.id;
      await c.query('COMMIT');
      // A proposal nothing booked: deleted. The booked invoice's proposal is the approval trail and stays.
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, status) VALUES ($1, 'finance.purchase', 'finance.purchase.record', 'Stray', '{}', 'rejected')`,
        [org.orgId],
      );
      // The owner's browser push subscription in the kernel's table (#3736): deleted with the org's other kernel rows.
      await c.query(`INSERT INTO ludy_kernel.push_subscription (org_id, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)`, [
        org.orgId,
        owner,
        `https://push.example.com/kernel-${tag}`,
        Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url'),
        Buffer.alloc(16, 9).toString('base64url'),
      ]);
      // The owner's mobile native push device and dispatch ledger (#4883): deleted with the org's other kernel rows.
      await c.query(
        `INSERT INTO ludy_kernel.native_push_device (org_id, user_id, session_id, platform, token, label) VALUES ($1, $2, $3, 'fcm', $4, 'Phone')`,
        [org.orgId, owner, randomUUID(), `fcm-purge-token-${tag}`],
      );
      const nativePushNotice = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.notification (org_id, user_id, kind, dedupe_key) VALUES ($1, $2, 'kernel.conversation_new', $3) RETURNING id`,
          [org.orgId, owner, `purge-native-push-${tag}`],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_kernel.native_push_sent (org_id, notification_id) VALUES ($1, $2)`,
        [org.orgId, nativePushNotice],
      );
      // The owner's saved view of the posts, shared with the org (#1300): deleted with the org's other Social rows.
      await c.query(`INSERT INTO ludy_social.saved_view (org_id, user_id, name, filters, shared) VALUES ($1, $2, 'Tuần này', '{"tab":"calendar"}', true)`, [org.orgId, owner]);
      // The owner's saved view of the deals (CRM K3, #2227), private: deleted before the members it names.
      await c.query(`INSERT INTO ludy_kernel.saved_view (org_id, user_id, scope, name, filters) VALUES ($1, $2, 'crm.deal', 'Của tôi', '{"v":1,"all":[{"field":"owner","op":"is_me"}]}')`, [org.orgId, owner]);
      // A booking linked to a deal (#3103): both are deleted with the org, the booking first, and the link is no obstacle to either.
      const stage = (await c.query<{ id: string }>(`INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Mới', 'open', 1) RETURNING id`, [org.orgId])).rows[0]?.id;
      const linkedDeal = (await c.query<{ id: string }>(`INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, 'Cơ hội có lịch hẹn', $3, 'V', $4) RETURNING id`, [org.orgId, stray, stage, owner])).rows[0]?.id;
      const linkedType = (await c.query<{ id: string }>(`INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, 'tu-van', 'Tư vấn', 30, $2, $2) RETURNING id`, [org.orgId, owner])).rows[0]?.id;
      const linkedEvent = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, '2032-01-01T01:00:00Z', '2032-01-01T01:30:00Z', 'Asia/Ho_Chi_Minh', 'Tư vấn', 'booking', $2) RETURNING id`,
          [org.orgId, owner],
        )
      ).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id, visitor_name, email, time_zone, deal_id)
         VALUES ($1, $2, '2032-01-01T01:00:00Z', '2032-01-01T01:30:00Z', 'confirmed', $3, $4, 'Stray', $5, 'Asia/Ho_Chi_Minh', $6)`,
        [org.orgId, linkedType, linkedEvent, stray, `stray-${tag}@purge.test`, linkedDeal],
      );
      // Archive marks on a loose file and on the file the books keep (#1302): both deleted with the org's other Social
      // rows, though the booked file stays.
      await c.query(`INSERT INTO ludy_social.media_archive (org_id, file_id, archived_by) VALUES ($1, $2, $4), ($1, $3, $4)`, [org.orgId, loose.fileId, booked.fileId, owner]);
      // Notes (#1671): the owner's private note on the stray party and the member's shared one: both deleted, the
      // private one included, before the party they link to.
      const privateNote = (await c.query<{ id: string }>(`INSERT INTO ludy_notes.note (org_id, author_user_id, title, body) VALUES ($1, $2, 'Riêng', 'Mật khẩu') RETURNING id`, [org.orgId, owner])).rows[0]?.id;
      await c.query(`INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title) VALUES ($1, $2, 'org', 'Dùng chung')`, [org.orgId, member]);
      await c.query(`INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, party_id, created_by) VALUES ($1, $2, 'kernel.party', $3, $3, $4)`, [org.orgId, privateNote, stray, owner]);
      // A member's own to-do (#1673), made from the private note: deleted too, before the note it names.
      await c.query(`INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, sort_key, source_note_id) VALUES ($1, $2, 'Việc riêng', 'V', $3)`, [org.orgId, member, privateNote]);
      // A file attached to the private note (#3561): its row goes before the note and its blob, under notes/<org>/<id>, in the same command.
      const noteAttachmentId = randomUUID();
      const noteAttachmentKey = `notes/${org.orgId}/${noteAttachmentId}`;
      const noteAttachmentBytes = new TextEncoder().encode(`%PDF-1.4 note-${tag}`);
      store.blobs.set(noteAttachmentKey, noteAttachmentBytes);
      await c.query(
        `INSERT INTO ludy_notes.attachment (org_id, id, note_id, author_user_id, filename, content_type, size_bytes, sha256, storage_key)
         VALUES ($1, $2, $3, $4, 'hop-dong.pdf', 'application/pdf', $5, $6, $7)`,
        [org.orgId, noteAttachmentId, privateNote, owner, noteAttachmentBytes.byteLength, 'c'.repeat(64), noteAttachmentKey],
      );
      // Vy chat attachment (#13114): its row goes before member_coworker_thread and its blob, under coworker/<org>/<sha256>, in the same command.
      const coworkerThreadId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.member_coworker_thread (org_id, id, member_user_id, coworker_key, external_agent_id, external_session_id, title)
         VALUES ($1, $2, $3, 'gm', 'ext-agent-purge', $4, 'Purge thread')`,
        [org.orgId, coworkerThreadId, owner, `ext-sess-purge-${tag}`],
      );
      const coworkerAttachmentSha = 'd'.repeat(64);
      const coworkerAttachmentKey = `coworker/${org.orgId}/${coworkerAttachmentSha}`;
      const coworkerAttachmentBytes = new TextEncoder().encode(`%PDF-1.4 vy-${tag}`);
      store.blobs.set(coworkerAttachmentKey, coworkerAttachmentBytes);
      await c.query(
        `INSERT INTO ludy_kernel.member_coworker_attachment (org_id, thread_id, member_user_id, coworker_key, storage_key, generation, sha256, filename, content_type, size_bytes, extraction_kind, extraction_status, extracted_text, expires_at)
         VALUES ($1, $2, $3, 'gm', $4, 'content:' || $5, $5, 'vy-chat.pdf', 'application/pdf', $6, 'pdf_pages_text', 'ready', 'Purge text', now() + interval '30 days')`,
        [org.orgId, coworkerThreadId, owner, coworkerAttachmentKey, coworkerAttachmentSha, coworkerAttachmentBytes.byteLength],
      );
      // The people payroll is run for (#2530): an employee, an append-only employment row and a dependent, all deleted with the org (the employment through its own guard).
      const employee = (await c.query<{ id: string }>(`INSERT INTO ludy_hr.payroll_employee (org_id, display_name) VALUES ($1, 'Nhân viên') RETURNING id`, [org.orgId])).rows[0]?.id;
      await c.query(`INSERT INTO ludy_hr.payroll_employment (org_id, employee_id, effective_from, contract_type, region, base_wage) VALUES ($1, $2, '2026-01-01', 'indefinite', 'I', 1000000)`, [org.orgId, employee]);
      await c.query(`INSERT INTO ludy_hr.payroll_dependent (org_id, employee_id, display_name, relation, registered_on) VALUES ($1, $2, 'Người phụ thuộc', 'child', '2026-01-01')`, [org.orgId, employee]);
      // An approved pay run with a line (#2531): frozen against everyone, deleted only by the closing org's purge.
      const run = (await c.query<{ id: string }>(`INSERT INTO ludy_hr.payroll_run (org_id, month, working_days) VALUES ($1, '2026-01', 26) RETURNING id`, [org.orgId])).rows[0]?.id;
      await c.query(
        `INSERT INTO ludy_hr.payroll_line (org_id, run_id, employee_id, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost) VALUES ($1, $2, $3, 1000000, 105000, 215000, 20000, 1000000, 0, 895000, 1235000)`,
        [org.orgId, run, employee],
      );
      await c.query(`UPDATE ludy_hr.payroll_run SET status = 'approved', approved_at = now(), approved_by = $2, approval = '{}'::jsonb WHERE id = $1`, [run, owner]);
      return { stray, position, parent, pinned, free, ledgerParty, imageKey, pendingKey, einvoiceDraft, noteAttachmentKey, coworkerAttachmentKey, reversalProposal, expiredReversal, rejectedReversal };
    });
    // The first step, draft to submitting, is a person's approved issue (finance-einvoice-issue.db.test.ts); here it is set up as the database owner with the triggers off.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_finance.einvoice_draft SET state = 'submitting', submitted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`, [org.orgId, ids.einvoiceDraft]);
      await c.query('COMMIT');
    });
    // The issue job's own path: a worker login in the org's system context moves the draft to issued, with the guards on.
    const job = await workerPool.connect();
    try {
      await job.query('BEGIN');
      await job.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org.orgId]);
      await job.query(`UPDATE ludy_finance.einvoice_draft SET state = 'issued', provider_ref = 'sbx-purge', issued_number = 'C26TSB/1', issued_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`, [org.orgId, ids.einvoiceDraft]);
      await job.query('UPDATE ludy_finance.einvoice_draft SET signed_file_id = $3 WHERE org_id = $1 AND id = $2', [org.orgId, ids.einvoiceDraft, signed.fileId]);
      await job.query('COMMIT');
    } catch (error) {
      await job.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      job.release();
    }
    return { org, owner, ownerEmail, member, booked, loose, signed, partyEmail, proposalId, ...ids };
  }

  // Moves the org to offboarding as staff, with the owner's request and the export recorded at the given ages.
  async function offboard(orgId: string, options: { requestedDaysAgo?: number; exportedDaysAgo?: number | null; format?: string } = {}) {
    const { requestedDaysAgo = 40, exportedDaysAgo = 31, format = 'crove.org-export.v2' } = options;
    await admin(async (c) => {
      const owner = (await c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner' LIMIT 1`, [orgId])).rows[0]?.user_id;
      // As staff, without the triggers: the request's audit row below is backdated, not the one of this transaction.
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1 AND status = 'active'`, [orgId]);
      await c.query('COMMIT');
      await recordAudit(c, orgId, 'kernel.org.offboard', 'user', owner ?? null, new Date(Date.now() - requestedDaysAgo * DAY), {});
      if (exportedDaysAgo !== null) {
        await recordAudit(c, orgId, 'kernel.org.export.record', 'system', null, new Date(Date.now() - exportedDaysAgo * DAY), { format, file_count: 2 });
      }
    });
  }

  async function recordAudit(c: pg.Client, orgId: string, command: string, actorType: string, actorId: string | null, when: Date, detail: Record<string, unknown>) {
    await c.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
      [orgId, when, actorType, actorId, command, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
    );
  }

  const status = async (orgId: string) => (await one<{ status: string }>('SELECT status FROM ludy_kernel.tenant WHERE org_id = $1', [orgId])).status;
  const purgeAudits = (orgId: string) =>
    admin(async (c) => (await c.query<{ outcome: string; actor_type: string; detail: Record<string, unknown> }>(
      `SELECT outcome, actor_type, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.org.purge' ORDER BY occurred_at, id`,
      [orgId],
    )).rows);

  async function run(ref: string, minDays = 30, reason = 'Owner left, export downloaded') {
    const lines: string[] = [];
    const code = await runOrgPurge({ runtime: worker, minDays, log: (l) => lines.push(l), error: (l) => lines.push(l) }, [ref, '--reason', reason]);
    return { code, out: lines.join('\n') };
  }

  // Every row count of the org, per table with an org_id, to compare before and after.
  const snapshot = (orgId: string) =>
    admin(async (c) => {
      const { rows } = await c.query<{ t: string; q: string }>(
        `SELECT n.nspname || '.' || c.relname AS t, format('%I.%I', n.nspname, c.relname) AS q FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
         ORDER BY 1`,
      );
      const out: Record<string, number> = {};
      for (const { t, q } of rows) out[t] = Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ${q} WHERE org_id = $1`, [orgId])).rows[0]?.n);
      return out;
    });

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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry).register({ commands: [orgPurgeCommand({ store, held: isHeld })] });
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

  it('parses its arguments', () => {
    expect(parseOrgPurgeArgs(['acme', '--reason', ' left '])).toEqual({ ref: 'acme', reason: 'left' });
    expect(() => parseOrgPurgeArgs(['acme'])).toThrow(/--reason is required/);
    expect(() => parseOrgPurgeArgs(['--reason', 'x'])).toThrow(/name the org/);
    expect(() => parseOrgPurgeArgs(['a', 'b', '--reason', 'x'])).toThrow(/name one org/);
    expect(() => parseOrgPurgeArgs(['a', '--force', '--reason', 'x'])).toThrow(/unknown argument --force/);
  });

  // Every crove_* table with an org_id is deleted by ludy_kernel.org_purge or on KEPT with a reason, and the runbook's
  // deletion map says which (#1217): a table a migration adds without restating org_purge, or whose restatement another
  // migration's overwrote, fails here with its name and the migration to restate. The reading and its messages are
  // org-purge-coverage.ts and org-purge-coverage.test.ts.
  it('has a rule for every table with an org_id', async () => {
    const catalog = await admin(readPurgeCatalog);
    expect(catalog.tables).toContain('ludy_kernel.tenant_member');
    expect(catalog.cascades).toContainEqual({ child: 'ludy_kernel.role_assignment', parent: 'ludy_kernel.tenant_member' });
    expect(purgeCoverageProblems(catalog, KEPT, readMigrations())).toEqual([]);
  });

  it('refuses each unmet precondition and changes nothing', async () => {
    const s = await seed('Công ty Chưa đi');
    const before = await snapshot(s.org.orgId);
    expect(await run('no-such-org')).toMatchObject({ code: 1, out: expect.stringContaining('no org has this id or slug') });
    expect(await run(s.org.slug)).toMatchObject({ code: 1, out: expect.stringContaining('not in offboarding') });

    // Offboarding, but the only export is of the old format.
    await offboard(s.org.orgId, { format: 'crove.org-export.v1' });
    expect(await run(s.org.orgId)).toMatchObject({ code: 1, out: expect.stringContaining('no finished export') });
    // A current export, but only 10 days old.
    await admin((c) => recordAudit(c, s.org.orgId, 'kernel.org.export.record', 'system', null, new Date(Date.now() - 10 * DAY), { format: 'crove.org-export.v2' }));
    expect(await run(s.org.slug)).toMatchObject({ code: 1, out: expect.stringContaining('younger than ORG_PURGE_MIN_DAYS') });
    // The newest record decides: an older one past the limit does not help.
    await admin((c) => recordAudit(c, s.org.orgId, 'kernel.org.export.record', 'system', null, new Date(Date.now() - 35 * DAY), { format: 'crove.org-export.v2' }));
    expect(await run(s.org.slug)).toMatchObject({ code: 1, out: expect.stringContaining('younger than ORG_PURGE_MIN_DAYS') });
    expect(await status(s.org.orgId)).toBe('offboarding');
    // Only the refused attempts are noted (their audit rows and the refusal tally).
    expect(await snapshot(s.org.orgId)).toMatchObject({ ...before, 'ludy_kernel.audit_event': expect.any(Number), 'ludy_kernel.refusal_tally': expect.any(Number) });

    const t = await seed('Công ty Đang xuất');
    await offboard(t.org.orgId, { requestedDaysAgo: 40, exportedDaysAgo: 35 });
    expect(await run(t.org.slug, 40)).toMatchObject({ code: 1, out: expect.stringContaining('younger than ORG_PURGE_MIN_DAYS') });
    // The owner asked for a newer export, which has not finished.
    await admin(async (c) => recordAudit(c, t.org.orgId, 'kernel.org.offboard', 'user', t.owner, new Date(Date.now() - 2 * DAY), {}));
    expect(await run(t.org.slug)).toMatchObject({ code: 1, out: expect.stringContaining('newer export') });
    expect(await status(t.org.orgId)).toBe('offboarding');
    // Refusals inside the command are audited as refused, with nothing else written.
    expect(await count('ludy_kernel.tenant_member', t.org.orgId)).toBe(2);
  });

  it('keeps the books, deletes the rest with its blobs, the append-only working rows included, and closes the org', async () => {
    const s = await seed('Công ty Rời đi');
    const other = await seed('Công ty Ở lại');
    await offboard(s.org.orgId);
    const otherBefore = await snapshot(other.org.orgId);
    const before = await snapshot(s.org.orgId);
    expect(store.blobs.has(s.loose.storageKey)).toBe(true);

    const { code, out } = await run(s.org.slug);
    expect(out).toContain(`org ${s.org.orgId} is now closed`);
    expect(code).toBe(0);
    expect(await status(s.org.orgId)).toBe('closed');

    const after = await snapshot(s.org.orgId);
    // The extension device went with the org, and the member rows going after it left no audit row (the +1 below is the purge's own).
    expect(before['ludy_kernel.extension_token']).toBe(1);
    // The booking linked to a deal and the deal went with the org (#3103); the other org's stay.
    expect([before['ludy_crm.booking'], before['ludy_crm.deal']]).toEqual([1, 1]);
    expect([after['ludy_crm.booking'] ?? 0, after['ludy_crm.deal'] ?? 0]).toEqual([0, 0]);
    expect([otherBefore['ludy_crm.booking'], otherBefore['ludy_crm.deal']]).toEqual([1, 1]);
    expect(after['ludy_kernel.extension_token'] ?? 0).toBe(0);
    expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.extension.token.auto_revoked'`, [s.org.orgId])).rowCount)).toBe(0);
    // Kept whole: the books, the audit and outbox streams, inbound addresses.
    // Bank feed accounts (#2044) are working rows, deleted with the connections they map; so are the sales e-invoice series, drafts and lines (#2500) and the stock aliases
    // (#2512). The stock moves are kept with the books, and the item they name with them.
    const workingRows = new Set(['ludy_finance.vendor_account_rule', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_account_number', 'ludy_finance.einvoice_series', 'ludy_finance.einvoice_draft', 'ludy_finance.einvoice_draft_line', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_connection', 'ludy_finance.misa_amis_connection', 'ludy_finance.misa_amis_push', 'ludy_finance.stock_alias']);
    for (const table of Object.keys(before).filter((t) => t.startsWith('ludy_finance.') && !workingRows.has(t))) {
      expect([table, after[table]]).toEqual([table, before[table]]);
    }
    expect(after['ludy_finance.purchase_document']).toBe(1);
    expect(after['ludy_finance.journal_entry']).toBeGreaterThan(0);
    expect(after['ludy_kernel.outbox_event']).toBe(before['ludy_kernel.outbox_event']);
    expect(after['ludy_kernel.inbound_address']).toBe(before['ludy_kernel.inbound_address']);
    expect(after['ludy_kernel.audit_event']).toBe((before['ludy_kernel.audit_event'] ?? 0) + 1);
    // The booked file and its blob stay, and so does the signed XML of the issued sales invoice though its draft is gone; the loose one goes with its blob.
    expect(after['ludy_kernel.file']).toBe(2);
    expect((await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.file WHERE org_id = $1', [s.org.orgId])).rows)).map((r) => r.id).sort()).toEqual([s.booked.fileId, s.signed.fileId].sort());
    expect(store.blobs.has(s.booked.storageKey)).toBe(true);
    expect(store.blobs.has(s.signed.storageKey)).toBe(true);
    expect(store.blobs.has(s.loose.storageKey)).toBe(false);
    // The org's minutes template goes with the org, and the other org's stays (#3578).
    expect(before['ludy_meetings.minutes_template']).toBe(1);
    expect(after['ludy_meetings.minutes_template'] ?? 0).toBe(0);
    expect(otherBefore['ludy_meetings.minutes_template']).toBe(1);
    // The org's glossary goes with the org, and the other org's stays (#4043).
    expect(before['ludy_meetings.glossary_term']).toBe(1);
    expect(after['ludy_meetings.glossary_term'] ?? 0).toBe(0);
    expect(otherBefore['ludy_meetings.glossary_term']).toBe(1);
    // A customer's images (CV5c): both rows and the stored one's blob go in the same command; the pending image's key waits in the queue of
    // doomed blobs for the worker (nothing was written under it), and the other org's image and blob stay.
    expect(before['ludy_kernel.conversation_attachment']).toBe(2);
    expect(after['ludy_kernel.conversation_attachment'] ?? 0).toBe(0);
    expect(store.blobs.has(s.imageKey)).toBe(false);
    expect(store.blobs.has(other.imageKey)).toBe(true);
    expect((await admin(async (c) => (await c.query('SELECT storage_key FROM ludy_kernel.conversation_blob_doomed WHERE storage_key LIKE $1', [`conversation/${s.org.orgId}/%`])).rows)).map((r) => r.storage_key).sort()).toEqual([s.imageKey, s.pendingKey].sort());
    // A note's attachment (#3561): its row and its blob go in the same command, and the other org's stay.
    expect(before['ludy_notes.attachment']).toBe(1);
    expect(after['ludy_notes.attachment'] ?? 0).toBe(0);
    expect(store.blobs.has(s.noteAttachmentKey)).toBe(false);
    expect(store.blobs.has(other.noteAttachmentKey)).toBe(true);
    // A Vy chat attachment (#13114): its row and its coworker/<org>/<sha256> blob go in the same command, and the other org's stay.
    expect(before['ludy_kernel.member_coworker_attachment']).toBe(1);
    expect(after['ludy_kernel.member_coworker_attachment'] ?? 0).toBe(0);
    expect(store.blobs.has(s.coworkerAttachmentKey)).toBe(false);
    expect(store.blobs.has(other.coworkerAttachmentKey)).toBe(true);
    // The booked party and the one only a ledger line names stay, anonymized; the stray one is deleted.
    expect(after['ludy_kernel.party']).toBe(2);
    expect(
      await admin(async (c) => (await c.query('SELECT name IS NOT NULL AS named, email, phone, address, job_title, website FROM ludy_kernel.party WHERE org_id = $1', [s.org.orgId])).rows),
    ).toEqual([
      { named: true, email: null, phone: null, address: null, job_title: null, website: null },
      { named: true, email: null, phone: null, address: null, job_title: null, website: null },
    ]);
    expect(await one('SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [s.org.orgId, s.ledgerParty])).toEqual({ id: s.ledgerParty });
    // The kept person's company went with the purge and the link was cleared, not left to stop it.
    expect(await one('SELECT company_id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [s.org.orgId, s.ledgerParty])).toEqual({ company_id: null });
    // The booked invoice's proposal stays (the approval trail), and so does the executed reversal proposal of the sale (#6272: found through the original entry its payload names, as
    // the reversal entry carries source_type 'reversal') with the expired request it resubmits (the key has no delete action); the stray one and the rejected request to reverse
    // the same entry are deleted.
    expect((await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.proposal WHERE org_id = $1', [s.org.orgId])).rows)).map((r) => r.id).sort()).toEqual([s.proposalId, s.reversalProposal, s.expiredReversal].sort());
    expect(await admin(async (c) => (await c.query('SELECT id FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [s.org.orgId, s.rejectedReversal])).rowCount)).toBe(0);
    // The reversal entry itself stays with the books.
    expect(await admin(async (c) => (await c.query("SELECT 1 FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'reversal'", [s.org.orgId])).rowCount)).toBe(1);
    // The task comment and the post approval are deleted (#1032), and so is what they used to pin: the commented task,
    // its parent and assignee position, the approved variant, its post and channel connection.
    for (const table of ['ludy_kernel.task_comment', 'ludy_kernel.task', 'ludy_kernel.position', 'ludy_social.post_approval', 'ludy_social.post_variant', 'ludy_social.post', 'ludy_kernel.channel_connection', 'ludy_finance.einvoice_draft_line', 'ludy_finance.einvoice_draft', 'ludy_finance.einvoice_series', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_connection', 'ludy_finance.misa_amis_connection', 'ludy_finance.misa_amis_push', 'ludy_finance.stock_alias']) {
      expect([table, before[table]]).not.toEqual([table, 0]);
      expect([table, after[table] ?? 0]).toEqual([table, 0]);
    }
    // The stock book stays like the ledger: both moves (the entry and its reversal) and the item they name; the alias went.
    expect([after['ludy_finance.stock_move'], after['ludy_finance.stock_item'], after['ludy_finance.stock_alias'] ?? 0]).toEqual([2, 1, 0]);
    // Members, invites, proposals, extractions, activity: gone. Every other table of the org is empty.
    const keptTables = new Set([
      'ludy_kernel.tenant',
      'ludy_kernel.legal_entity',
      'ludy_kernel.audit_event',
      'ludy_kernel.outbox_event',
      'ludy_kernel.inbound_address',
      'ludy_social.landing_page_slug_tombstone',
      'ludy_kernel.org_usage',
      'ludy_kernel.outbox_archive',
      'ludy_kernel.external_call',
      'ludy_kernel.file',
      'ludy_kernel.party',
      'ludy_kernel.proposal',
      'ludy_kernel.number_allocation',
      'ludy_kernel.number_series',
      'ludy_kernel.number_series_policy',
      'ludy_kernel.number_void',
    ]);
    const leftovers = Object.entries(after).filter(([t, n]) => n > 0 && !keptTables.has(t) && !(t.startsWith('ludy_finance.') && t !== 'ludy_finance.vendor_account_rule'));
    expect(leftovers).toEqual([]);
    // The org's default legal entity stays with the tenant row (#1278).
    expect(after['ludy_kernel.legal_entity']).toBe(1);
    expect(before['ludy_kernel.tenant_member']).toBe(2);
    // The booked invoice's, a stray one, an executed reversal with the expired request it resubmits, and a rejected request to reverse (#6272).
    expect(before['ludy_kernel.proposal']).toBe(5);
    expect(before['ludy_kernel.push_subscription']).toBe(1);
    expect(before['ludy_kernel.native_push_device']).toBe(1);
    expect(before['ludy_kernel.native_push_sent']).toBe(1);
    expect(before['ludy_social.saved_view']).toBe(1);
    expect(before['ludy_kernel.saved_view']).toBe(1);
    expect(before['ludy_social.media_archive']).toBe(2);
    expect(before['ludy_notes.note']).toBe(2);
    expect(before['ludy_notes.link']).toBe(1);
    expect(before['ludy_notes.todo']).toBe(1);
    expect([before['ludy_hr.payroll_employee'], before['ludy_hr.payroll_employment'], before['ludy_hr.payroll_dependent'], before['ludy_hr.payroll_run'], before['ludy_hr.payroll_line']]).toEqual([1, 1, 1, 1, 1]);

    // One audit row: by the system, with counts and the reason, and no personal data.
    const audits = await purgeAudits(s.org.orgId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      outcome: 'ok',
      actor_type: 'system',
      detail: {
        reason: 'Owner left, export downloaded',
        minDays: 30,
        blobs: { deleted: 4, held: 0 },
        counts: {
          deleted: expect.objectContaining({
            'ludy_kernel.conversation_attachment': 2,
            'ludy_notes.attachment': 1,
            'ludy_kernel.tenant_member': 2,
            'ludy_kernel.file': 1,
            'ludy_kernel.party': 2,
            'ludy_kernel.task': 3,
            'ludy_kernel.task_comment': 1,
            'ludy_kernel.position': 1,
            'ludy_kernel.proposal': 2,
            'ludy_social.post_approval': 1,
            'ludy_social.post_variant': 1,
            'ludy_social.post': 1,
            'ludy_kernel.channel_connection': 5,
            'ludy_finance.bank_feed_account': 1,
            'ludy_finance.einvoice_connection': 1,
            'ludy_finance.marketplace_connection': 1,
            'ludy_finance.misa_amis_connection': 1,
            'ludy_finance.misa_amis_push': 1,
            'ludy_finance.stock_alias': 1,
            'ludy_finance.stock_item': 0,
            'ludy_finance.bank_account_number': 1,
            'ludy_kernel.push_subscription': 1,
            'ludy_kernel.native_push_device': 1,
            'ludy_kernel.native_push_sent': 1,
            'ludy_social.saved_view': 1,
            'ludy_kernel.saved_view': 1,
            'ludy_social.media_archive': 2,
            'ludy_notes.note': 2,
            'ludy_notes.link': 1,
            'ludy_notes.todo': 1,
            'ludy_hr.payroll_employee': 1,
            'ludy_hr.payroll_employment': 1,
            'ludy_hr.payroll_dependent': 1,
            'ludy_hr.payroll_run': 1,
            'ludy_hr.payroll_line': 1,
          }),
          pinned: expect.objectContaining({ 'ludy_kernel.task_comment': 0, 'ludy_kernel.task': 0, 'ludy_kernel.position': 0, 'ludy_social.post_approval': 0, 'ludy_social.post_variant': 0, 'ludy_finance.stock_item': 1 }),
          anonymized: { 'ludy_kernel.party': 2 },
          keptFiles: 2,
          keptParties: 2,
          keptProposals: 3,
        },
      },
    });
    const text = JSON.stringify(audits[0]?.detail);
    for (const secret of [s.ownerEmail, s.partyEmail, 'Đã xem', 'Bài đã duyệt', 'booked.xml', 'loose.xml', 'Mật khẩu']) expect(text).not.toContain(secret);

    // Every other writer still meets the append-only rule on the two tables, the database owner's session included.
    const otherComment = await one('SELECT org_id, id FROM ludy_kernel.task_comment WHERE org_id = $1 LIMIT 1', [other.org.orgId]);
    await expect(admin((c) => c.query('DELETE FROM ludy_kernel.task_comment WHERE org_id = $1', [other.org.orgId]))).rejects.toThrow(/append-only/);
    await expect(admin((c) => c.query('UPDATE ludy_social.post_approval SET comment = $2 WHERE org_id = $1', [other.org.orgId, 'x']))).rejects.toThrow(/append-only/);
    expect(await one('SELECT org_id, id FROM ludy_kernel.task_comment WHERE org_id = $1 LIMIT 1', [other.org.orgId])).toEqual(otherComment);

    // The other org is untouched, its blobs included.
    expect(await snapshot(other.org.orgId)).toEqual(otherBefore);
    expect(await status(other.org.orgId)).toBe('active');
    expect(store.blobs.has(other.loose.storageKey)).toBe(true);
    expect(store.blobs.has(other.booked.storageKey)).toBe(true);

    // A rerun changes nothing.
    expect(await run(s.org.orgId)).toEqual({ code: 0, out: `[org-purge] org ${s.org.orgId} is already closed; nothing to do` });
    expect(await snapshot(s.org.orgId)).toEqual(after);
    expect(await purgeAudits(s.org.orgId)).toHaveLength(1);
  });

  it('rolls everything back when a blob delete fails, and finishes on the next run', async () => {
    const s = await seed('Công ty Lỗi kho');
    await offboard(s.org.orgId);
    const before = await snapshot(s.org.orgId);
    store.failDeletes = true;
    try {
      expect(await run(s.org.slug)).toMatchObject({ code: 2, out: expect.stringContaining('a blob could not be deleted, nothing was purged: store unavailable') });
    } finally {
      store.failDeletes = false;
    }
    expect(await status(s.org.orgId)).toBe('offboarding');
    // Only the refused attempts are noted (their audit rows and the refusal tally).
    expect(await snapshot(s.org.orgId)).toMatchObject({ ...before, 'ludy_kernel.audit_event': expect.any(Number), 'ludy_kernel.refusal_tally': expect.any(Number) });
    expect(store.blobs.has(s.loose.storageKey)).toBe(true);
    expect(await run(s.org.slug)).toMatchObject({ code: 0 });
    expect(await status(s.org.orgId)).toBe('closed');
    expect(store.blobs.has(s.loose.storageKey)).toBe(false);
  });

  // The write fence (enter_context and enter_system_context hold the org's purge lock shared while it offboards): the
  // purge waits for a transaction already in the org, holds back one that enters meanwhile, and that one then finds
  // the org closed.
  it('waits for transactions already in the org and refuses those that enter while it runs', async () => {
    const s = await seed('Công ty Đang ghi');
    await offboard(s.org.orgId);
    const login = new URL(adminUrl);
    login.username = 'ludy_worker';
    login.password = 'test-worker-pw';
    const inFlight = new pg.Client({ connectionString: login.toString() });
    const late = new pg.Client({ connectionString: login.toString() });
    await inFlight.connect();
    await late.connect();
    try {
      await inFlight.query('BEGIN');
      await inFlight.query('SELECT ludy_kernel.enter_system_context($1)', [s.org.orgId]);
      let settled = false;
      const purge = run(s.org.slug).finally(() => {
        settled = true;
      });
      const purgeWaiting = async () => {
        for (let i = 0; i < 100; i++) {
          const waiting = await one<{ n: string }>(
            `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%org_purge(%'`,
          );
          if (Number(waiting.n) > 0) return true;
          await new Promise((r) => setTimeout(r, 50));
        }
        return false;
      };
      expect(await purgeWaiting()).toBe(true);
      // A transaction that enters now waits too.
      await late.query('BEGIN');
      const entered = late.query('SELECT ludy_kernel.enter_system_context($1)', [s.org.orgId]).then(
        () => 'entered',
        (e: Error) => e.message,
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      expect(await status(s.org.orgId)).toBe('offboarding');
      await inFlight.query('COMMIT');
      expect(await purge).toMatchObject({ code: 0 });
      expect(await entered).toBe('TENANT_NOT_ACTIVE');
      await late.query('ROLLBACK');
      expect(await status(s.org.orgId)).toBe('closed');
    } finally {
      await inFlight.end();
      await late.end();
    }
  });

  // The append-only guard of task comments and post approvals lets a DELETE through only inside org_purge (#1032), and so do the guards of a sales e-invoice
  // draft that has left `draft` and of its lines (#2500): the worker login in the system context of an offboarding org, with the purge's mark forged for that
  // org, deletes and updates nothing by itself.
  it('refuses the worker its own deletes of task comments, post approvals and sent e-invoice drafts, the purge mark forged', async () => {
    const s = await seed('Công ty Giả dấu');
    await offboard(s.org.orgId);
    const login = new URL(adminUrl);
    login.username = 'ludy_worker';
    login.password = 'test-worker-pw';
    const before = {
      comments: await count('ludy_kernel.task_comment', s.org.orgId),
      approvals: await count('ludy_social.post_approval', s.org.orgId),
      drafts: await count('ludy_finance.einvoice_draft', s.org.orgId),
      draftLines: await count('ludy_finance.einvoice_draft_line', s.org.orgId),
      stockMoves: await count('ludy_finance.stock_move', s.org.orgId),
    };
    expect(before.stockMoves).toBe(2);
    expect(before.comments).toBeGreaterThan(0);
    expect(before.approvals).toBeGreaterThan(0);
    expect(before.drafts).toBe(1);
    expect(before.draftLines).toBe(2);
    const client = new pg.Client({ connectionString: login.toString() });
    await client.connect();
    try {
      for (const statement of [
        'DELETE FROM ludy_kernel.task_comment WHERE org_id = $1',
        'DELETE FROM ludy_social.post_approval WHERE org_id = $1',
        "UPDATE ludy_kernel.task_comment SET body = 'x' WHERE org_id = $1",
        "UPDATE ludy_social.post_approval SET comment = 'x' WHERE org_id = $1",
        'DELETE FROM ludy_finance.einvoice_draft_line WHERE org_id = $1',
        'DELETE FROM ludy_finance.einvoice_draft WHERE org_id = $1',
        "UPDATE ludy_finance.einvoice_draft SET state = 'draft', idempotency_key = gen_random_uuid() WHERE org_id = $1",
        "UPDATE ludy_finance.einvoice_draft_line SET description = 'x' WHERE org_id = $1",
        'DELETE FROM ludy_finance.stock_move WHERE org_id = $1',
        'UPDATE ludy_finance.stock_move SET quantity = 1 WHERE org_id = $1',
      ]) {
        await client.query('BEGIN');
        try {
          await client.query('SELECT ludy_kernel.enter_system_context($1)', [s.org.orgId]);
          await client.query("SELECT pg_catalog.set_config('ludy.org_purge', $1, true)", [s.org.orgId]);
          const outcome = await client.query(statement, [s.org.orgId]).then(
            (r) => `${r.rowCount ?? 0} row(s)`,
            (e: Error) => e.message,
          );
          // Refused by the guard, or by the worker's grants or row policies before it: never a row changed.
          expect([statement, outcome]).toEqual([statement, expect.stringMatching(/append-only|permission denied|EINVOICE_STATE|EINVOICE_NOT_DRAFT|^0 row\(s\)$/)]);
        } finally {
          await client.query('ROLLBACK');
        }
      }
    } finally {
      await client.end();
    }
    expect({
      comments: await count('ludy_kernel.task_comment', s.org.orgId),
      approvals: await count('ludy_social.post_approval', s.org.orgId),
      drafts: await count('ludy_finance.einvoice_draft', s.org.orgId),
      draftLines: await count('ludy_finance.einvoice_draft_line', s.org.orgId),
      stockMoves: await count('ludy_finance.stock_move', s.org.orgId),
    }).toEqual(before);
    expect(await one('SELECT state, provider_ref FROM ludy_finance.einvoice_draft WHERE org_id = $1', [s.org.orgId])).toEqual({ state: 'issued', provider_ref: 'sbx-purge' });
  });

  it('leaves a held blob in place and reports it', async () => {
    const s = await seed('Công ty Giữ tệp');
    await offboard(s.org.orgId);
    held = s.loose.storageKey;
    try {
      const { code, out } = await run(s.org.slug);
      expect(code).toBe(0);
      // The org's customer image (CV5c), note attachment (#3561), and Vy chat attachment (#13114) are deleted, the held file's blob is not.
      expect(out).toContain('blobs deleted 3, held 1 (under a retention hold, left in place)');
    } finally {
      held = null;
    }
    expect(store.blobs.has(s.loose.storageKey)).toBe(true);
    expect((await purgeAudits(s.org.orgId))[0]?.detail).toMatchObject({ blobs: { deleted: 3, held: 1 } });
  });

  it('keeps an attached original XML file and its blob when the org is purged (#2334)', async () => {
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-${tag}`, email: `owner-${tag}@purge.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: `member-${tag}`, email: `member-${tag}@purge.test`, name: null });
    const org = await createOrg(rt, asUser(owner), `Công ty Lưu bản XML gốc ${tag}`);
    const { acceptPath } = await rt.execute<{ acceptPath: string }>('kernel.member.invite.create', { email: `member-${tag}@purge.test`, role: 'admin' }, { actor: asMfa(owner), orgId: org.orgId });
    await rt.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(member) });

    const pdfExtract: ExtractClient = {
      extract: async (kind, bytes) => (kind === 'pdf_text' ? ({ ok: true, kind: 'pdf_text', text: 'x'.repeat(100), pages: 1 } as never) : extract.extract(kind, bytes)),
    };
    const reader = {
      fromText: async () => ({ ...structuredClone(PARSED), source: 'ai' as const, number: '9334' }),
      fromImage: async () => null,
    };
    const pdfBytes = new TextEncoder().encode(`%PDF-1.4 hoa don 9334 ${tag}`);
    const pdfSha = sha256Hex(pdfBytes);
    const pdfKey = fileKey(org.orgId, pdfSha);
    const pdfGen = await store.put(pdfKey, pdfBytes);
    const { fileId: pdfFileId } = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd-9334.pdf', contentType: 'application/pdf', sizeBytes: pdfBytes.byteLength, sha256: pdfSha, storageKey: pdfKey, generation: pdfGen, source: 'upload' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const proposed = await extractAndPropose({ runtime: worker, store, extractor: reader as never, extract: pdfExtract, today: () => '2026-10-13' }, org.orgId, pdfFileId);
    const proposalId = String(proposed.proposalId);
    expect(proposed.proposalId).toEqual(expect.any(String));
    const read = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId: org.orgId });
    await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, account: '6421' }] }, { actor: asUser(owner), orgId: org.orgId });
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(member), orgId: org.orgId });
    await rt.execute(
      'kernel.proposal.approve',
      { acceptFailedChecks: true, acceptUnverifiedSignature: true, id: proposalId, revision: detail.revision },
      { actor: asMfa(member), orgId: org.orgId },
    );

    // Attach the original XML after posting, plus an extracted unposted XML and a loose file that should both purge.
    const xmlBytes = new TextEncoder().encode(FIXTURE.toString('utf8').replace('<SHDon>1234</SHDon>', '<SHDon>9334</SHDon>'));
    const attachedXml = await ingest(org.orgId, owner, xmlBytes, 'hd-9334.xml');
    const attached = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, attachedXml.fileId);
    expect(attached.proposalId).toBeNull();
    const unpostedXml = await ingest(org.orgId, owner, new TextEncoder().encode(FIXTURE.toString('utf8').replace('<SHDon>1234</SHDon>', '<SHDon>9335</SHDon>')), 'unposted-9335.xml');
    const unposted = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, unpostedXml.fileId);
    expect(unposted.proposalId).toEqual(expect.any(String));
    const loose = await ingest(org.orgId, owner, new TextEncoder().encode(`<loose>${tag}</loose>`), 'loose.xml');

    await offboard(org.orgId);
    const { code } = await run(org.slug);
    expect(code).toBe(0);
    expect(await status(org.orgId)).toBe('closed');

    // Both the posted PDF and the attached original XML stay (rows and blobs), while the extraction row, unposted XML, and loose file are purged.
    const keptFiles = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.file WHERE org_id = $1 ORDER BY id', [org.orgId])).rows.map((r) => r.id));
    expect(keptFiles.sort()).toEqual([pdfFileId, attachedXml.fileId].sort());
    expect(await count('ludy_kernel.extraction', org.orgId)).toBe(0);
    expect(store.blobs.has(pdfKey)).toBe(true);
    expect(store.blobs.has(attachedXml.storageKey)).toBe(true);
    expect(store.blobs.has(unpostedXml.storageKey)).toBe(false);
    expect(store.blobs.has(loose.storageKey)).toBe(false);
    expect((await purgeAudits(org.orgId))[0]?.detail).toMatchObject({ blobs: { deleted: 2, held: 0 }, counts: { keptFiles: 2 } });
  });

  it('deletes unkept emailed files before inbound_message without per-file stream updates, while kept emailed files drop their mail link (#2209)', async () => {
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-mail-${tag}`, email: `owner-mail-${tag}@purge.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: `member-mail-${tag}`, email: `member-mail-${tag}@purge.test`, name: null });
    const org = await createOrg(rt, asUser(owner), `Công ty Xóa mail ${tag}`);
    const { acceptPath } = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: `member-mail-${tag}@purge.test`, role: 'admin' },
      { actor: asMfa(owner), orgId: org.orgId },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(member) });

    const storeEmailFile = async (bytes: Uint8Array, filename: string, contentType: string) => {
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(org.orgId, sha256);
      const generation = await store.put(storageKey, bytes);
      return { filename, contentType, sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'email' as const };
    };

    const keptXml = await storeEmailFile(
      new TextEncoder().encode(FIXTURE.toString('utf8').replace('<SHDon>1234</SHDon>', '<SHDon>9209</SHDon>')),
      'kept-9209.xml',
      'application/xml',
    );
    const unkeptOne = await storeEmailFile(new TextEncoder().encode(`<unkept-1>${tag}</unkept-1>`), 'unkept-1.xml', 'application/xml');
    const unkeptTwo = await storeEmailFile(new TextEncoder().encode(`unkept-2-${tag}`), 'unkept-2.csv', 'text/csv');

    const receivedKept = await worker.execute<{ duplicate: boolean; fileIds: string[] }>(
      'kernel.inbound.receive',
      {
        messageId: `<kept-${tag}@mail.test>`,
        from: 'vendor-kept@example.com',
        subject: 'Hoa don 9209',
        files: [keptXml, unkeptOne],
      },
      { actor: { type: 'system', component: 'kernel.inbound' }, orgId: org.orgId },
    );
    const keptFileId = receivedKept.fileIds[0];
    expect(keptFileId).toEqual(expect.any(String));

    await worker.execute<{ duplicate: boolean; fileIds: string[] }>(
      'kernel.inbound.receive',
      {
        messageId: `<unkept-${tag}@mail.test>`,
        from: 'vendor-unkept@example.com',
        subject: 'Sao ke khong luu',
        files: [unkeptTwo],
      },
      { actor: { type: 'system', component: 'kernel.inbound' }, orgId: org.orgId },
    );

    const proposed = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, keptFileId as string);
    const proposalId = String(proposed.proposalId);
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId: org.orgId });
    await rt.execute(
      'kernel.proposal.approve',
      { acceptUnverifiedSignature: true, id: proposalId, revision: detail.revision, lineAccounts: [{ lineNo: 1, account: '6422' }] },
      { actor: asMfa(member), orgId: org.orgId },
    );

    await offboard(org.orgId);

    const DONE = `done:${org.orgId}:${randomUUID()}`;
    const listener = new pg.Client({ connectionString: adminUrl });
    await listener.connect();
    const payloads: string[] = [];
    let resolveBarrier: () => void = () => undefined;
    const barrierSeen = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    listener.on('notification', (msg) => {
      if (msg.channel !== 'ludy_stream' || !msg.payload) return;
      if (msg.payload === DONE) resolveBarrier();
      else if (msg.payload.startsWith(`${org.orgId} `)) payloads.push(msg.payload);
    });
    await listener.query('LISTEN ludy_stream');
    let timer: NodeJS.Timeout | undefined;
    try {
      const { code } = await run(org.slug);
      expect(code).toBe(0);
      expect(await status(org.orgId)).toBe('closed');
      await admin((c) => c.query(`SELECT pg_catalog.pg_notify('ludy_stream', $1)`, [DONE]));
      await Promise.race([
        barrierSeen,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out waiting for stream barrier; ${payloads.length} payloads`)), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await listener.end();
    }

    expect(await count('ludy_kernel.inbound_message', org.orgId)).toBe(0);
    const remainingFiles = await admin(
      async (c) => (await c.query<{ id: string; inbound_message_id: string | null }>('SELECT id, inbound_message_id FROM ludy_kernel.file WHERE org_id = $1', [org.orgId])).rows,
    );
    expect(remainingFiles).toEqual([{ id: keptFileId, inbound_message_id: null }]);
    expect(store.blobs.has(keptXml.storageKey)).toBe(true);
    expect(store.blobs.has(unkeptOne.storageKey)).toBe(false);
    expect(store.blobs.has(unkeptTwo.storageKey)).toBe(false);
    expect((await purgeAudits(org.orgId))[0]?.detail).toMatchObject({
      blobs: { deleted: 2, held: 0 },
      counts: {
        keptFiles: 1,
        deleted: expect.objectContaining({
          'ludy_kernel.inbound_message': 2,
          'ludy_kernel.file': 2,
        }),
      },
    });
    // Deleting ludy_kernel.file before ludy_kernel.inbound_message means only kept files take ON DELETE SET NULL and emit a file stream hint.
    expect(payloads.filter((p) => p.startsWith(`${org.orgId} file `))).toEqual([`${org.orgId} file ${keptFileId}`]);
  });

  it('deletes quote_setting and quotes referencing logo files before ludy_kernel.file without FK errors (#2864)', async () => {
    const crmRt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    const lineItem = { kind: 'item' as const, description: 'Gói tư vấn', unit: 'gói', quantity: '1', unitPrice: '2000000', vatRate: '10%' };

    const seedWithQuoteLogos = async (label: string) => {
      const tag = `${label}-${randomUUID().slice(0, 8)}`;
      const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-logo-${tag}`, email: `owner-logo-${tag}@purge.test`, name: null });
      const org = await createOrg(crmRt, asUser(owner), `Công ty Logo ${tag}`);
      const exec = <T>(command: string, input: unknown) => crmRt.execute<T>(command, input, { actor: asUser(owner), orgId: org.orgId });
      const partyId = await admin((c) =>
        c
          .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách báo giá', 'organization', '0312345678', '12 Lê Lợi') RETURNING id", [org.orgId])
          .then((r) => r.rows[0]!.id),
      );
      await exec<PipelineStage[]>('crm.pipeline.setup', {});
      const deal = await exec<Deal>('crm.deal.create', { partyId, title: `Cơ hội ${tag}`, amount: '2000000', expectedClose: '2026-12-31' });

      const insertLogo = async (prefix: number[], suffix: string, contentType: 'image/png' | 'image/jpeg') => {
        const bytes = new Uint8Array([...prefix, ...new TextEncoder().encode(suffix)]);
        const sha = sha256Hex(bytes);
        const storageKey = fileKey(org.orgId, sha);
        await store.put(storageKey, bytes);
        const fileId = await admin((c) =>
          c
            .query<{ id: string }>(
              "INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, image_width, image_height) VALUES ($1, $2, $3, $4, 'logo', $5, $6, 'social', 120, 40) RETURNING id",
              [org.orgId, sha, storageKey, contentGeneration(sha), contentType, bytes.byteLength],
            )
            .then((r) => r.rows[0]!.id),
        );
        return { fileId, storageKey };
      };

      // Logo 1 is frozen onto a sent quote (quote_seller_logo_fk); logo 2 replaces it on quote_setting (quote_setting_logo_fk).
      const logoSent = await insertLogo([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `sent-${tag}`, 'image/png');
      await exec('crm.quote_setting.logo_set', { fileId: logoSent.fileId });
      const q1 = await exec<Quote>('crm.quote.save', { dealId: deal.id, lines: [] });
      const q1Ready = await exec<Quote>('crm.quote.save', { quoteId: q1.id, version: q1.version, lines: [lineItem] });
      const sent = await exec<QuoteSent>('crm.quote.send', { quoteId: q1Ready.id, version: q1Ready.version, via: 'link' });
      await exec<QuoteLinkCreated>('crm.quote.create_link', { quoteId: sent.quote.id });

      const logoLive = await insertLogo([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], `live-${tag}`, 'image/jpeg');
      await exec('crm.quote_setting.logo_set', { fileId: logoLive.fileId });
      const q2 = await exec<Quote>('crm.quote.save', { dealId: deal.id, lines: [] });
      await exec<Quote>('crm.quote.save', { quoteId: q2.id, version: q2.version, lines: [lineItem] });

      return { org, logoSent, logoLive };
    };

    const target = await seedWithQuoteLogos('purge');
    const survivor = await seedWithQuoteLogos('keep');

    await offboard(target.org.orgId);
    const { code } = await run(target.org.slug);
    expect(code).toBe(0);
    expect(await status(target.org.orgId)).toBe('closed');

    // quote_link, quote_line, quote, quote_setting and both logo files (plus their blobs) are deleted cleanly.
    expect(await count('ludy_crm.quote_link', target.org.orgId)).toBe(0);
    expect(await count('ludy_crm.quote_line', target.org.orgId)).toBe(0);
    expect(await count('ludy_crm.quote', target.org.orgId)).toBe(0);
    expect(await count('ludy_crm.quote_setting', target.org.orgId)).toBe(0);
    expect(await count('ludy_kernel.file', target.org.orgId)).toBe(0);
    expect(store.blobs.has(target.logoSent.storageKey)).toBe(false);
    expect(store.blobs.has(target.logoLive.storageKey)).toBe(false);
    expect((await purgeAudits(target.org.orgId))[0]?.detail).toMatchObject({
      blobs: { deleted: 2, held: 0 },
      counts: {
        keptFiles: 0,
        deleted: expect.objectContaining({
          'ludy_crm.quote_link': 1,
          'ludy_crm.quote_line': 2,
          'ludy_crm.quote': 2,
          'ludy_crm.quote_setting': 1,
          'ludy_kernel.file': 2,
        }),
      },
    });

    // The other active org's quote settings, quotes, logo files and blobs remain intact.
    expect(await count('ludy_crm.quote_setting', survivor.org.orgId)).toBe(1);
    expect(await count('ludy_crm.quote', survivor.org.orgId)).toBe(2);
    expect(await count('ludy_kernel.file', survivor.org.orgId)).toBe(2);
    expect(store.blobs.has(survivor.logoSent.storageKey)).toBe(true);
    expect(store.blobs.has(survivor.logoLive.storageKey)).toBe(true);
  });

  it('pins lc_messages around the tax_profile delete, documents tax_profile_purge_gate, and restores lc_messages (#6293)', async () => {
    const prosrc = (
      await one<{ prosrc: string }>(`SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure`)
    ).prosrc;
    expect(prosrc).toContain('ludy_kernel.tax_profile_purge_gate()');
    expect(prosrc).toContain('DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;');

    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: `owner-6293-${tag}`, email: `owner-6293-${tag}@purge.test`, name: null });
    const org = await createOrg(rt, asUser(owner), `Tổ chức 6293 ${tag}`);
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by) VALUES ($1, 3, $2)`, [org.orgId, owner]),
    );
    await offboard(org.orgId);

    const client = await workerPool.connect();
    try {
      await client.query('BEGIN');
      const beforeLocale = (await client.query<{ v: string }>(`SELECT pg_catalog.current_setting('lc_messages', true) AS v`)).rows[0]?.v;
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org.orgId]);
      const { rows } = await client.query<{ outcome: string }>('SELECT outcome FROM ludy_kernel.org_purge(30)');
      const afterLocale = (await client.query<{ v: string }>(`SELECT pg_catalog.current_setting('lc_messages', true) AS v`)).rows[0]?.v;
      const inTxLeft = (await client.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.tax_profile WHERE org_id = $1', [org.orgId])).rows[0]?.n;
      expect(rows).toEqual([{ outcome: 'ok' }]);
      expect(afterLocale).toBe(beforeLocale);
      expect(inTxLeft).toBe('0');
      // Direct org_purge(30) without kernel.org.purge audit event would trip ORG_CLOSE_UNAUDITED on commit; roll back and run the audited command below.
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const { code } = await run(org.slug);
    expect(code).toBe(0);
    expect(await count('ludy_kernel.tax_profile', org.orgId)).toBe(0);
    expect(await status(org.orgId)).toBe('closed');
  });
});
