// SPDX-License-Identifier: AGPL-3.0-only
// The stock reads and the stock assignment seen by a member limited to ONE legal entity (#6436, the test gap of #2618, same model as #6393). Today's owners and admins carry the
// whole-org scope, so every other stock test runs with '*'. Here an org has two entities, an item and a posted purchase document in each, and a member whose only role assignment
// is entity B: the member sees B's items, moves, report rows and unassigned lines and none of A's, and cannot assign a line of A (the RLS policy le_scope on the stock tables and on
// purchase_document and purchase_line is what stands behind each read). The owner, with scope '*', still sees both, so every absence below is the scope and not an empty setup.
// Tests only: a failure here is a leak across legal entities, to be reported as P0, not worked around.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url)).toString('utf8');
const suite = ADMIN ? describe : describe.skip;

// The fixture's line 1 ("Cước dịch vụ internet tháng 9/2026", 1 Tháng) matches no item and waits; line 2 ("Phí quảng cáo Facebook", 2 Gói) matches the taught name and moves stock.
const LINE_TWO = 'Phí quảng cáo Facebook';
// The fixture's invoice date is 2026-09-15.
const MONTH = '2026-09';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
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
    this.blobs.delete(key);
  }
}

interface Unassigned {
  documentId: string;
  lineNo: number;
}
interface Move {
  quantity: string;
  source: string;
  documentId: string | null;
  lineNo: number | null;
}

suite('stock reads and assignment for a member limited to one legal entity (#6436)', () => {
  const dbName = `ludy_test_stockscope_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  let extract: ExtractClient;
  const store = new MemoryStore();
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@scope.test`, name: null });

  // One org for the whole file: the owner and an admin (scope '*'), the member limited to entity B, entity B, one item in each entity and one posted purchase in each.
  let orgId = '';
  let owner = '';
  let adminUser = '';
  let branch = '';
  let entityB = '';
  let itemA = '';
  let itemB = '';
  let docA = '';
  let docB = '';

  const execute = <T>(name: string, input: unknown, user: string) => rt.execute<T>(name, input, { actor: asUser(user), orgId, idempotencyKey: randomUUID() });
  const query = <T>(name: string, input: unknown, user: string) => rt.query<T>(name, input, { actor: asUser(user), orgId });
  const makeItem = (user: string, input: Record<string, unknown>) =>
    execute<{ id: string }>('finance.stock_item.save', { itemId: null, legalEntityId: null, unit: 'gói', stockAccount: '156', trade: 'goods', ...input }, user).then((r) => r.id);

  async function ingest(bytes: Uint8Array, legalEntityId?: string) {
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload', ...(legalEntityId ? { legalEntityId } : {}) },
      { actor: asUser(owner), orgId },
    );
    return fileId;
  }
  // Reads the invoice into the entity (the default one when none is named) and has the admin approve it with account 156 on lines 1 and 2.
  async function post(number: string, legalEntityId?: string) {
    const bytes = new TextEncoder().encode(FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`));
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, await ingest(bytes, legalEntityId));
    const edited = await rt.execute<{ revision: number }>(
      'kernel.proposal.edit',
      {
        id: proposalId,
        revision: 1,
        lineAccounts: [
          { lineNo: 1, account: '156' },
          { lineNo: 2, account: '156' },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const done = await rt.execute<{ documentId: string }>(
      'kernel.proposal.approve',
      { acceptUnverifiedSignature: true, id: proposalId, revision: edited.revision },
      { actor: asUser(adminUser), orgId, idempotencyKey: randomUUID() },
    );
    return done.documentId;
  }

  beforeAll(async () => {
    extract = inProcessExtract();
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
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    rt = register(db);
    worker = register(createDb(workerPool));

    owner = await identity('owner');
    ({ orgId } = await createOrg(rt, asUser(owner), `Công ty hai pháp nhân ${randomUUID().slice(0, 6)}`));
    [adminUser, branch] = await Promise.all([identity('admin'), identity('branch')]);
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, adminUser, branch]);
      entityB = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'company', $2) RETURNING id`, [orgId, owner])).rows[0]?.id as string;
      // The member's only assignment is entity B: the scope of every read they make is B.
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, branch, entityB, owner]);
    });

    // An item in each entity, the name of line 2 taught to both (a package of the platform is ten items in A and five in B), and the same invoice posted once in each.
    itemA = await makeItem(owner, { code: 'QCA', name: 'Gói quảng cáo A' });
    itemB = await makeItem(owner, { code: 'QCB', name: 'Gói quảng cáo B', legalEntityId: entityB });
    await execute('finance.stock_alias.teach', { itemId: itemA, source: 'text', key: LINE_TWO, factor: '10' }, owner);
    await execute('finance.stock_alias.teach', { itemId: itemB, source: 'text', key: LINE_TWO, factor: '5' }, owner);
    docA = await post('8001');
    docB = await post('8002', entityB);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('gives the owner (scope *) both entities, so the absences below are the scope and not an empty setup', async () => {
    const items = await query<Array<{ id: string; onHand: string }>>('finance.stock_item.list', {}, owner);
    expect(items.map((i) => [i.id, i.onHand]).sort()).toEqual(
      [
        [itemA, '20'],
        [itemB, '10'],
      ].sort(),
    );
    expect((await query<Move[]>('finance.stock_move.list', { itemId: itemA }, owner)).map((m) => [m.source, m.documentId, m.lineNo, m.quantity])).toEqual([['document_line', docA, 2, '20']]);
    expect((await query<Move[]>('finance.stock_move.list', { itemId: itemB }, owner)).map((m) => [m.source, m.documentId, m.lineNo, m.quantity])).toEqual([['document_line', docB, 2, '10']]);
    const report = await query<Array<{ itemId: string }>>('finance.stock.report', { month: MONTH }, owner);
    expect(report.map((r) => r.itemId).sort()).toEqual([itemA, itemB].sort());
    const waiting = await query<Unassigned[]>('finance.stock.unassigned', {}, owner);
    expect(waiting.map((l) => [l.documentId, l.lineNo]).sort()).toEqual(
      [
        [docA, 1],
        [docB, 1],
      ].sort(),
    );
  });

  it('shows the member limited to entity B only the items, moves, report rows and unassigned lines of B', async () => {
    const items = await query<Array<{ id: string; onHand: string }>>('finance.stock_item.list', {}, branch);
    expect(items.map((i) => [i.id, i.onHand])).toEqual([[itemB, '10']]);

    // B's own move is read; the item of A is not found at all (the policy hides the row), so its moves cannot be listed either.
    expect((await query<Move[]>('finance.stock_move.list', { itemId: itemB }, branch)).map((m) => [m.source, m.documentId, m.lineNo, m.quantity])).toEqual([['document_line', docB, 2, '10']]);
    await expect(query('finance.stock_move.list', { itemId: itemA }, branch)).rejects.toMatchObject({ code: 'STOCK_ITEM_NOT_FOUND' });

    // The report has B's row and none of A's, and A's card cannot be opened.
    const report = await query<Array<{ itemId: string }>>('finance.stock.report', { month: MONTH }, branch);
    expect(report.map((r) => r.itemId)).toEqual([itemB]);
    await expect(query('finance.stock.card', { itemId: itemA, month: MONTH }, branch)).rejects.toMatchObject({ code: 'STOCK_ITEM_NOT_FOUND' });

    // The goods line that matched nothing in A is not listed for the member; B's is.
    const waiting = await query<Unassigned[]>('finance.stock.unassigned', {}, branch);
    expect(waiting.map((l) => [l.documentId, l.lineNo])).toEqual([[docB, 1]]);
  });

  it('lets the member assign a line of B, and refuses a line or an item of A, leaving A untouched', async () => {
    // The control: the member can write in B, so the refusals below are the scope and not a missing right.
    const done = await execute<{ moveId: string }>('finance.stock.assign', { documentId: docB, lineNo: 1, itemId: itemB, teach: false }, branch);
    expect(done.moveId).toEqual(expect.any(String));
    expect((await query<Unassigned[]>('finance.stock.unassigned', {}, branch)).map((l) => [l.documentId, l.lineNo])).toEqual([]);

    // An item of A (not found under the policy) on a line of A, and an item of B on a line of A (the document is not found).
    await expect(execute('finance.stock.assign', { documentId: docA, lineNo: 1, itemId: itemA, teach: false }, branch)).rejects.toMatchObject({ code: 'STOCK_ITEM_NOT_FOUND' });
    await expect(execute('finance.stock.assign', { documentId: docA, lineNo: 1, itemId: itemB, teach: false }, branch)).rejects.toMatchObject({ code: 'STOCK_LINE_NOT_FOUND' });

    // A's line still waits, with no move, as the owner sees it.
    const waiting = await query<Unassigned[]>('finance.stock.unassigned', {}, owner);
    expect(waiting.map((l) => [l.documentId, l.lineNo])).toEqual([[docA, 1]]);
    expect((await query<Move[]>('finance.stock_move.list', { itemId: itemA }, owner)).map((m) => [m.documentId, m.lineNo])).toEqual([[docA, 2]]);
  });

  it('rejects unauthorized legalEntityId on stock report, periods, unassigned, and export (#8440)', async () => {
    const unknownEntity = randomUUID();
    await expect(query('finance.stock.report', { month: MONTH, legalEntityId: unknownEntity }, branch)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    await expect(query('finance.stock.periods', { legalEntityId: unknownEntity }, branch)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    await expect(query('finance.stock.unassigned', { legalEntityId: unknownEntity }, branch)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    await expect(execute('finance.stock.export', { month: MONTH, items: 0, card: false, legalEntityId: unknownEntity }, branch)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
  });
});
