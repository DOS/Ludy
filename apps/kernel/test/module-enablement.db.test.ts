// Per-deployment module enablement on a real PostgreSQL 17 (plan Decision 12, ADR-0031): a kernel booted with
// CROVE_MODULES=kernel registers no finance command, query, job or route, a lookup into finance answers
// not_installed, and the kernel's own flows still work. Migrations still apply to every schema. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { ORG_HEADER } from '@ludy/kernel-contract';
import { createOrg, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, defineCommand, defineQuery, sha256Hex, type BlobStore, type Lookup } from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { QUEUES } from '../src/jobs-schema.ts';
import { createKernel, defaultAdapters, moduleDefinitions, type IdentityPort } from '../src/kernel.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { startExtractService } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SESSION = '3a1f0c7e-6b2d-4e8a-9c51-2d7f4b8e0a13';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// A lookup from one module into another, run from a query and from a command.
const probeQuery = defineQuery({
  name: 'probe.lookup',
  input: z.object({ name: z.string() }),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: (ctx, input) => ctx.query<unknown[]>(input.name, {}),
});
const probeCommand = defineCommand({
  sideEffect: 'none',
  name: 'probe.lookup_in_command',
  input: z.object({ name: z.string() }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'],
  handler: (ctx, input) => ctx.query<unknown[]>(input.name, {}),
});

const suite = ADMIN ? describe : describe.skip;

suite('module enablement on PostgreSQL (plan Decision 12, ADR-0031)', () => {
  const dbName = `ludy_test_modules_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl: string;
  let pool: pg.Pool;
  let db: Db;
  let stopExtract: (() => Promise<void>) | undefined;
  let extractUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let owner = '';
  let orgId = '';
  let slug = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const configFor = (modules: string | undefined, port = 8080) =>
    loadConfig({
      DATABASE_URL: appUrl,
      WORKER_DATABASE_URL: workerUrl,
      EXTRACT_URL: extractUrl,
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-module-enablement',
      AUTH_ISSUER: 'test-auth',
      WEB_DIST: '/nonexistent',
      HOST: '127.0.0.1',
      PORT: String(port),
      ...(modules === undefined ? {} : { LUDY_MODULES: modules }),
    });

  async function adminQuery<R extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<R[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<R>(text, values)).rows;
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const url = new URL(ADMIN as string);
    const admin = new pg.Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');
    const service = await startExtractService();
    stopExtract = service.stop;
    extractUrl = service.url;
    pool = createPool({ connectionString: appUrl, max: 2 });
    db = createDb(pool);
    // The kernel alone creates the org: kernel flows need no other module.
    const kernelOnly = new Runtime(db, { manifests: TEST_MANIFESTS }).register(moduleDefinitions(configFor('kernel')));
    owner = await upsertIdentity(db, { issuer: 'test', subject: 'modules-owner', email: 'modules-owner@example.com', name: null });
    ({ orgId, slug } = await createOrg(kernelOnly, asUser(owner), 'Org Modules'));
  });

  afterAll(async () => {
    await stopExtract?.();
    await pool?.end();
    if (!ADMIN) return;
    const admin = new pg.Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  it('applies migrations to every schema, whatever CROVE_MODULES says', async () => {
    const schemas = await adminQuery<{ nspname: string }>("SELECT nspname FROM pg_namespace WHERE nspname IN ('ludy_kernel', 'ludy_finance', 'ludy_crm', 'ludy_ads')");
    expect(schemas.map((s) => s.nspname).sort()).toEqual(['ludy_ads', 'ludy_crm', 'ludy_finance', 'ludy_kernel']);
  });

  it('registers only the enabled modules', () => {
    const kernelOnly = moduleDefinitions(configFor('kernel'));
    const names = [...kernelOnly.commands, ...kernelOnly.queries].map((d) => d.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => !name.startsWith('kernel.'))).toEqual([]);
    const all = moduleDefinitions(configFor(undefined));
    expect(all.commands.map((c) => c.name)).toContain('finance.purchase.record');
    expect(all.queries.map((q) => q.name)).toContain('finance.journal.list');
    // The crm module (#1314) the same way.
    expect(all.commands.map((c) => c.name)).toContain('crm.event_type.create');
    const crmOnly = moduleDefinitions(configFor('crm'));
    expect([...new Set([...crmOnly.commands, ...crmOnly.queries].map((d) => d.name.split('.')[0]))].sort()).toEqual(['crm', 'kernel']);
    // CRM slice 1 (#2223): deals, the pipeline, the contacts and the contact import ride with the crm module alone.
    const crmNames = [...crmOnly.commands, ...crmOnly.queries].map((d) => d.name);
    for (const name of ['crm.deal.create', 'crm.deal.move', 'crm.deal.board', 'crm.stage.add', 'crm.contact.list', 'crm.import.stage', 'crm.import.commit', 'crm.import.expire']) expect(crmNames, name).toContain(name);
    // A booking's link to a deal (#3103) rides with the crm module as well.
    for (const name of ['crm.booking.link_deal', 'crm.booking.unlink_deal', 'crm.deal.bookings']) expect(crmNames, name).toContain(name);
    expect(names.filter((name) => name.startsWith('crm.'))).toEqual([]);
    // And the notes module (#1671).
    expect(all.commands.map((c) => c.name)).toContain('notes.note.create');
    const notesOnly = moduleDefinitions(configFor('notes'));
    expect([...new Set([...notesOnly.commands, ...notesOnly.queries].map((d) => d.name.split('.')[0]))].sort()).toEqual(['kernel', 'notes']);
    expect(names.filter((name) => name.startsWith('notes.'))).toEqual([]);
    // And the ads module (#2217): nothing of it without it, and it alone brings only the kernel along.
    expect(all.commands.map((c) => c.name)).toContain('ads.account.link');
    const adsOnly = moduleDefinitions(configFor('ads'));
    expect([...new Set([...adsOnly.commands, ...adsOnly.queries].map((d) => d.name.split('.')[0]))].sort()).toEqual(['ads', 'kernel']);
    expect(names.filter((name) => name.startsWith('ads.'))).toEqual([]);
    // And the email module (#540): nothing of it without it, and it alone brings only the kernel along.
    expect(all.commands.map((c) => c.name)).toContain('email.sender_domain.add');
    const emailOnly = moduleDefinitions(configFor('email'));
    expect([...new Set([...emailOnly.commands, ...emailOnly.queries].map((d) => d.name.split('.')[0]))].sort()).toEqual(['email', 'kernel']);
    expect(names.filter((name) => name.startsWith('email.'))).toEqual([]);
  });

  it('answers COMMAND_NOT_FOUND for a disabled module and not_installed for a lookup into it', async () => {
    // createKernel passes the modules CROVE_MODULES leaves out, so a lookup into them answers not_installed.
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['finance'] })
      .register(moduleDefinitions(configFor('kernel')))
      .register({ commands: [probeCommand], queries: [probeQuery] });
    const actor = asUser(owner);
    expect(runtime.installed('kernel')).toBe(true);
    expect(runtime.installed('finance')).toBe(false);
    expect(runtime.modules()).toEqual(['kernel', 'probe']);
    await expect(runtime.execute('finance.purchase.record', {}, { actor, orgId })).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND', status: 404 });
    await expect(runtime.query('finance.journal.list', {}, { actor, orgId })).rejects.toMatchObject({ code: 'QUERY_NOT_FOUND' });

    const fromQuery = await runtime.query<Lookup<unknown[]>>('probe.lookup', { name: 'finance.accounts.list' }, { actor, orgId });
    expect(fromQuery).toEqual({ status: 'not_installed', module: 'finance' });
    const fromCommand = await runtime.execute<Lookup<unknown[]>>('probe.lookup_in_command', { name: 'finance.accounts.list' }, { actor, orgId });
    expect(fromCommand).toEqual({ status: 'not_installed', module: 'finance' });
    // A query the installed kernel does not have is a caller bug, not a missing module.
    await expect(runtime.query('probe.lookup', { name: 'kernel.no_such_query' }, { actor, orgId })).rejects.toBeInstanceOf(DomainError);
    await expect(runtime.query('probe.lookup', { name: 'kernel.no_such_query' }, { actor, orgId })).rejects.toMatchObject({ code: 'QUERY_NOT_FOUND' });

    // With finance installed the same lookup runs the query in the caller's transaction.
    const full = new Runtime(db, { manifests: TEST_MANIFESTS }).register(moduleDefinitions(configFor(undefined))).register({ commands: [probeCommand], queries: [probeQuery] });
    const ok = await full.query<Lookup<unknown[]>>('probe.lookup', { name: 'finance.accounts.list' }, { actor, orgId });
    expect(ok.status).toBe('ok');
    expect(ok.status === 'ok' && Array.isArray(ok.value)).toBe(true);
  });

  // A booking's link to a deal (#3103) lives in the crm module alone: with it off the kernel's calendar (a member's hours, events and free time) works as it did, and nothing of
  // a deal link is registered or asked for.
  it('keeps the calendar working with the crm module off, and registers no booking-deal link (#3103)', async () => {
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['crm'] }).register(moduleDefinitions(configFor('kernel')));
    const actor = asUser(owner);
    expect(runtime.installed('crm')).toBe(false);
    const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    await runtime.execute('kernel.calendar.hours.save', { timeZone: 'Asia/Ho_Chi_Minh', windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) }, { actor, orgId });
    await runtime.execute('kernel.calendar.event.add', { startsAt: `${day}T03:00:00.000Z`, endsAt: `${day}T04:00:00.000Z`, timeZone: 'Asia/Ho_Chi_Minh', title: 'Họp nội bộ', kind: 'manual' }, { actor, orgId });
    const events = await adminQuery<{ title: string; kind: string }>("SELECT title, kind FROM ludy_kernel.calendar_event WHERE org_id = $1 AND title = 'Họp nội bộ'", [orgId]);
    expect(events).toEqual([{ title: 'Họp nội bộ', kind: 'manual' }]);
    await expect(runtime.execute('crm.booking.link_deal', { bookingId: randomUUID(), dealId: randomUUID() }, { actor, orgId })).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND', status: 404 });
    await expect(runtime.execute('crm.booking.unlink_deal', { bookingId: randomUUID() }, { actor, orgId })).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
    await expect(runtime.query('crm.deal.bookings', { dealId: randomUUID() }, { actor, orgId })).rejects.toMatchObject({ code: 'QUERY_NOT_FOUND' });
  });

  // The CRM's screens joined the Engage app (#2435): the shell changed, not the modules. The accounting reads its customers and vendors from the kernel's
  // parties through finance's own queries, so they answer the same with the crm module off and on, and a contact the crm module made is a party like any other.
  it("answers the accounting's customer and vendor reads the same with the crm module off and on (#2435)", async () => {
    const actor = asUser(owner);
    const every = ['kernel', 'finance', 'social', 'ads', 'crm', 'notes'];
    const answers: unknown[] = [];
    for (const enabled of [['kernel', 'finance'], ['kernel', 'finance', 'crm']]) {
      const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: every.filter((m) => !enabled.includes(m)) }).register(moduleDefinitions(configFor(enabled.join(','))));
      expect(runtime.installed('crm'), enabled.join()).toBe(enabled.includes('crm'));
      expect(runtime.installed('finance'), enabled.join()).toBe(true);
      const customers = await runtime.query<{ items: unknown[] }>('finance.customers.list', {}, { actor, orgId });
      const vendors = await runtime.query<unknown[]>('finance.vendors.list', {}, { actor, orgId });
      const everyone = await runtime.query<unknown[]>('finance.vendors.list', { all: true }, { actor, orgId });
      expect(Array.isArray(customers.items), enabled.join()).toBe(true);
      expect(Array.isArray(vendors), enabled.join()).toBe(true);
      expect(Array.isArray(everyone), enabled.join()).toBe(true);
      answers.push([customers.items.length, vendors.length, everyone.length]);
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it('boots with only kernel: no finance route or job, kernel flows still work', { timeout: 90_000 }, async () => {
    const port = await freePort();
    const config = configFor('kernel', port);
    const identity: IdentityPort = {
      // The real 'off' check records the session, which the database requires of a context token's session (#1822).
      sessions: createSessionStatusSource('off'),
      revoker: null,
      authenticator: () => async () => {
        const user: AuthUser = { userId: owner, email: 'modules-owner@example.com', name: null, aal: 'aal1', sessionId: SESSION, mfaAt: null };
        return user;
      },
    };
    const storage = new MemoryStore();
    const kernel = createKernel(config, { ...defaultAdapters(config), identity, ai: null, storage });
    expect(kernel.modules).toEqual(['kernel']);
    // As an earlier run with finance and notes left them (#1471): their cron schedules, and a tick each queued.
    const crons = [QUEUES.periodBalanceVerify, QUEUES.crmImportExpire, QUEUES.crmDealStale, QUEUES.crmBookingPrep, QUEUES.crmZnsStale, QUEUES.notesTrash, QUEUES.notesRemind, QUEUES.adsSync, QUEUES.emailDomainCheck];
    for (const queue of crons) {
      await adminQuery("INSERT INTO ludy_jobs.schedule (name, cron) VALUES ($1, '0 3 * * *') ON CONFLICT DO NOTHING", [queue]);
      await adminQuery('INSERT INTO ludy_jobs.job (name) VALUES ($1)', [queue]);
    }
    const stop = await kernel.start('all');
    try {
      const origin = `http://127.0.0.1:${port}`;
      const headers = { authorization: 'Bearer fake-token', [ORG_HEADER]: slug };
      const rpc = (path: string, input?: unknown) =>
        fetch(`${origin}/api/rpc/${path}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(input === undefined ? {} : { json: input }),
        });

      // The SPA learns which menus to show.
      expect(await (await fetch(`${origin}/api/config`)).json()).toMatchObject({ modules: ['kernel'] });

      // Finance routes are not registered.
      for (const file of ['journal.xlsx', 'misa/purchases.xlsx', 'misa/receipts.xlsx', 'misa/payments.xlsx', 'misa/bank-receipts.xlsx', 'misa/bank-payments.xlsx', 'vat.xlsx?period=2026-09', 'ledger.xlsx?period=2026-09', 'statements.xlsx?period=2026-09', 'fixed-assets.xlsx', 'statements-htkk.xml?year=2026']) {
        const exported = await fetch(`${origin}/api/export/${file}`, { headers });
        expect(exported.status, file).toBe(404);
        expect(await exported.json()).toEqual({ code: 'NOT_FOUND' });
      }
      for (const [path, input] of [['journal/list', {}], ['accounts/list', {}], ['parties/list', {}], ['documents/list', {}], ['vat/period', { period: '2026-09' }], ['ledger/period', { period: '2026-09' }], ['ledger/account', { period: '2026-09', accountCode: '331' }], ['ledger/statements', { period: '2026-09' }], ['ledger/statementsHtkkCheck', { year: 2026 }], ['fixedAssets/list', {}], ['bank/lines', { bankAccount: '1121', period: '2026-09' }]] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }
      // Nor are the crm module's (#1314).
      for (const [path, input] of [['crm/eventTypes/list', {}], ['crm/eventTypes/setActive', { eventTypeId: randomUUID(), active: false }]] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }
      // Nor are its deals, pipeline, contacts and contact import (#2223).
      for (const [path, input] of [['crm/pipeline/stages', {}], ['crm/deals/board', {}], ['crm/deals/list', {}], ['crm/contacts/list', {}], ['crm/contactImport/preview', { batchId: randomUUID() }]] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }
      // Nor are the notes module's (#1671): nothing of it loads.
      for (const [path, input] of [['notes/list', { view: 'mine' }], ['notes/create', { title: 'Ghi chú' }], ['notes/privateCounts', {}]] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }

      // Nor are the ads module's (#2217): no screen data, no sandbox link.
      for (const [path, input] of [['ads/accounts', {}], ['ads/summary', { adAccountId: randomUUID(), from: '2026-09-01', to: '2026-09-30' }], ['ads/syncRuns', { adAccountId: randomUUID() }], ['ads/connectSandbox', { displayName: 'Quảng cáo', idempotencyKey: randomUUID() }]] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }
      // Nor are the email module's (#540): no sender domains, no checks.
      for (const [path, input] of [
        ['email/domains', {}],
        ['email/addDomain', { domain: 'example.com' }],
        ['email/checkDomain', { id: randomUUID(), idempotencyKey: randomUUID() }],
        ['email/removeDomain', { id: randomUUID(), idempotencyKey: randomUUID() }],
        ['email/from', { stream: 'transactional' }],
      ] as const) {
        expect((await rpc(path, input)).status, path).toBe(404);
      }

      // Kernel flows: read the org, list the inbox, upload a file.
      const org = await rpc('org/get');
      expect(org.status).toBe(200);
      expect(((await org.json()) as { json: { slug: string } }).json.slug).toBe(slug);
      expect((await rpc('inbox/list', {})).status).toBe(200);
      const form = new FormData();
      form.append('file', new File([new Uint8Array([...PNG, ...randomBytes(64)])], 'hd.png', { type: 'image/png' }));
      const upload = await fetch(`${origin}/api/files`, { method: 'POST', headers, body: form });
      expect(upload.status).toBe(200);
      expect(storage.blobs.size).toBe(1);

      // The worker relays the upload's event but queues no finance job: the file is stored and stays unread.
      const deadline = Date.now() + 30_000;
      for (;;) {
        const [pending] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.outbox_pending');
        if (pending?.n === '0') break;
        if (Date.now() > deadline) throw new Error('the worker did not drain the outbox');
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const [jobs] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_jobs.job WHERE name = $1', [QUEUES.extract]);
      expect(jobs?.n).toBe('0');
      const runs = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.extraction');
      expect(runs[0]?.n).toBe('0');
      // Nor does it keep the finance and notes cron jobs: their schedules are taken off and their queued ticks dropped (#1471).
      const [scheduled] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_jobs.schedule WHERE name = ANY ($1)', [crons]);
      expect(scheduled?.n).toBe('0');
      const [ticks] = await adminQuery<{ n: string }>("SELECT count(*)::text AS n FROM ludy_jobs.job WHERE name = ANY ($1) AND state = 'created'", [crons]);
      expect(ticks?.n).toBe('0');
    } finally {
      await stop();
    }
  });

  it('boots with kernel and crm alone: the pipeline, a contact import and a deal work, no finance route, the import sweep is scheduled', { timeout: 120_000 }, async () => {
    const port = await freePort();
    const config = configFor('crm', port);
    const identity: IdentityPort = {
      // The real 'off' check records the session, which the database requires of a context token's session (#1822).
      sessions: createSessionStatusSource('off'),
      revoker: null,
      authenticator: () => async () => {
        const user: AuthUser = { userId: owner, email: 'modules-owner@example.com', name: null, aal: 'aal1', sessionId: SESSION, mfaAt: null };
        return user;
      },
    };
    const kernel = createKernel(config, { ...defaultAdapters(config), identity, ai: null, storage: new MemoryStore() });
    expect(kernel.modules).toEqual(['kernel', 'crm']);
    const stop = await kernel.start('all');
    try {
      const origin = `http://127.0.0.1:${port}`;
      const rpc = async <T>(path: string, input: unknown = {}): Promise<{ status: number; body: T }> => {
        const res = await fetch(`${origin}/api/rpc/${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer fake-token', [ORG_HEADER]: slug, 'content-type': 'application/json' },
          body: JSON.stringify({ json: input }),
        });
        return { status: res.status, body: ((await res.json()) as { json: T }).json };
      };
      expect(await (await fetch(`${origin}/api/config`)).json()).toMatchObject({ modules: ['crm', 'kernel'] });
      // Finance is not there.
      expect((await rpc('journal/list')).status).toBe(404);
      // The pipeline: set up once, six stages.
      const stages = await rpc<{ id: string; name: string; kind: string }[]>('crm/pipeline/setup');
      expect(stages.status).toBe(200);
      expect(stages.body.map((s) => s.name)).toEqual(['Mới', 'Đã liên hệ', 'Báo giá', 'Thương lượng', 'Thắng', 'Thua']);
      // A contact import: stage, then commit; the party exists.
      const row = { kind: null, name: 'Công ty Một Mình', taxCode: null, email: 'mot@khach.test', phone: null, address: null };
      const staged = await rpc<{ batch: { id: string; newRows: number } }>('crm/contactImport/stage', { filename: 'lien-he.csv', rows: [row] });
      expect(staged.status).toBe(200);
      expect(staged.body.batch.newRows).toBe(1);
      const done = await rpc<{ batch: { createdRows: number } }>('crm/contactImport/commit', { batchId: staged.body.batch.id, onDuplicate: 'skip' });
      expect(done.body.batch.createdRows).toBe(1);
      const found = await rpc<{ id: string; name: string }[]>('crm/parties/search', { q: 'Một Mình' });
      expect(found.body.map((p) => p.name)).toEqual(['Công ty Một Mình']);
      // A deal for it, on the board.
      const deal = await rpc<{ id: string; stageKind: string }>('crm/deals/create', { partyId: found.body[0]?.id, title: 'Gói đầu tiên', amount: '1000000', expectedClose: null });
      expect(deal.status).toBe(200);
      const board = await rpc<{ columns: { stage: { name: string }; count: number }[] }>('crm/deals/board');
      expect(board.body.columns.find((c) => c.stage.name === 'Mới')?.count).toBe(1);
      // The import sweep and the stale-deal rule are scheduled with the module.
      const [scheduled] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_jobs.schedule WHERE name = $1', [QUEUES.crmImportExpire]);
      expect(scheduled?.n).toBe('1');
      const [staleScheduled] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_jobs.schedule WHERE name = $1', [QUEUES.crmDealStale]);
      expect(staleScheduled?.n).toBe('1');
      // Dy's booking brief sweep (#6512) is scheduled with the module too.
      const [prepScheduled] = await adminQuery<{ n: string }>('SELECT count(*)::text AS n FROM ludy_jobs.schedule WHERE name = $1', [QUEUES.crmBookingPrep]);
      expect(prepScheduled?.n).toBe('1');
    } finally {
      await stop();
    }
  });
});
