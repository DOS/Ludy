// SPDX-License-Identifier: AGPL-3.0-only
// Keyset cursor pagination, totalCount, backwards compatibility, org_id isolation, and le_scope RLS for
// kernel.files.staged (#2187) on a real PostgreSQL 17 instance. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STAGED_STATEMENTS_LIMIT,
  zTodayItems,
  type FileStatus,
  type StagedStatementCursor,
  type StagedStatementsPage,
} from '@ludy/kernel-contract';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { fileKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-staged-paging-0123456789';
const ISSUER = 'ludy-auth';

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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;

suite('kernel.files.staged cursor pagination and RLS (#2187)', () => {
  const dbName = `ludy_test_staged_paging_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let app: ReturnType<typeof createHttpApp>;
  let runtime: Runtime;

  const owner: Account = { subject: randomUUID(), email: 'owner@staged-paging.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@staged-paging.test', session: randomUUID(), userId: '' };
  const scopedMember: Account = { subject: randomUUID(), email: 'scoped@staged-paging.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@staged-paging.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@staged-paging.test', session: randomUUID(), userId: '' };

  let slug = '';
  let orgId = '';
  let otherSlug = '';
  let otherOrgId = '';
  let defaultEntity = '';
  let branchEntity = '';

  const totalStaged = 105;
  let expectedOrderedIds: string[] = [];
  let page2BranchFileId = '';
  let page2EmailFileId = '';
  let page1DefaultFileId = '';
  let nonStagedImportedId = '';
  let nonStagedSupersededId = '';
  let otherOrgStagedId = '';

  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, sessionId: who.session, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, org: string | null = slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  function statementResult(filename: string, state: 'staged' | 'imported' | 'rejected') {
    return {
      kind: 'bank_statement',
      summary: {
        state,
        bankAccount: '1121.VCB',
        accountMask: '******1234',
        filename,
        lines: 2,
        newLines: 2,
        duplicateLines: 0,
        conflictLines: 0,
        feed: null,
        skippedRows: [],
        skippedRowCount: 0,
        from: '2026-10-01',
        to: '2026-10-02',
        totalIn: '500000',
        totalOut: '0',
      },
      rows: [],
    };
  }

  async function seedStagedFile(
    c: pg.Client,
    options: {
      org: string;
      id: string;
      filename: string;
      createdAt: string;
      legalEntityId: string;
      state: 'staged' | 'imported' | 'rejected';
      source?: 'upload' | 'email';
      createdBy?: string | null;
      inboundMessageId?: string | null;
      priorStagedRun?: boolean;
    },
  ) {
    const sha256 = sha256Hex(new TextEncoder().encode(`${options.org}:${options.id}:${options.filename}`));
    const storageKey = fileKey(options.org, sha256);
    const generation = `content:${sha256}`;
    await c.query(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at, inbound_message_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'application/zip', 256, $7, $8, $9::timestamptz, $10)`,
      [
        options.org,
        options.id,
        sha256,
        storageKey,
        generation,
        options.filename,
        options.source ?? 'upload',
        options.source === 'email' ? null : (options.createdBy ?? owner.userId),
        options.createdAt,
        options.inboundMessageId ?? null,
      ],
    );
    if (options.priorStagedRun) {
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, legal_entity_id, result, checks)
         VALUES ($1, $2, 'unsupported', 'done', $3, $4::jsonb, '[]'::jsonb)`,
        [options.org, options.id, options.legalEntityId, JSON.stringify(statementResult(options.filename, 'staged'))],
      );
    }
    await c.query(
      `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, legal_entity_id, result, checks)
       VALUES ($1, $2, 'unsupported', 'done', $3, $4::jsonb, '[]'::jsonb)`,
      [options.org, options.id, options.legalEntityId, JSON.stringify(statementResult(options.filename, options.state))],
    );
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
    const db: Db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, member, scopedMember, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }

    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Paging', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    slug = String(created.body?.slug);
    orgId = String(created.body?.orgId);

    for (const [who, role] of [
      [member, 'member'],
      [scopedMember, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role });
      expect(invite.status).toBe(200);
      const accepted = await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null);
      expect(accepted.status).toBe(200);
    }

    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Khác', idempotencyKey: randomUUID() }, null);
    expect(other.status).toBe(200);
    otherSlug = String(other.body?.slug);
    otherOrgId = String(other.body?.orgId);

    await admin(async (c) => {
      defaultEntity = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])
      ).rows[0]?.id as string;
      branchEntity = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Paging', 'branch', $2) RETURNING id`,
          [orgId, owner.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, scopedMember.userId, defaultEntity, owner.userId],
      );

      const otherDefaultEntity = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [otherOrgId])
      ).rows[0]?.id as string;

      const mailId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.inbound_message (org_id, id, message_id, from_address, subject, attachment_count, received_at)
         VALUES ($1, $2, $3, 'bank-sender@example.com', 'Sao kê', 1, '2026-11-29T01:00:00.000Z')`,
        [orgId, mailId, `<${mailId}@example.com>`],
      );

      // 5 newest staged files share the EXACT SAME microsecond timestamp to verify lossless (created_at DESC, id DESC)
      // keyset tie-breaking across page boundaries.
      const tieTimestamp = '2026-11-29T05:00:00.123456Z';
      const tieIds = [
        '0190c000-0000-7000-8000-000000000505',
        '0190c000-0000-7000-8000-000000000504',
        '0190c000-0000-7000-8000-000000000503',
        '0190c000-0000-7000-8000-000000000502',
        '0190c000-0000-7000-8000-000000000501',
      ];
      page1DefaultFileId = tieIds[0]!;
      for (let i = 0; i < tieIds.length; i += 1) {
        await seedStagedFile(c, {
          org: orgId,
          id: tieIds[i]!,
          filename: `tie-${i}.xlsx`,
          createdAt: tieTimestamp,
          legalEntityId: defaultEntity,
          state: 'staged',
        });
      }

      // 100 older staged files descending by 1 second each (indices 0..99).
      // The oldest two (indices 98 and 99 -> positions 104 and 105 overall) test branch entity + email sender on page 2.
      const olderIds: string[] = [];
      const baseMs = Date.parse('2026-11-29T04:59:00.000Z');
      for (let i = 0; i < 100; i += 1) {
        const id = `0190c000-0000-7000-8000-${String(400 - i).padStart(12, '0')}`;
        const createdAt = new Date(baseMs - i * 1000).toISOString();
        const isBranch = i === 98;
        const isEmail = i === 99;
        if (isBranch) page2BranchFileId = id;
        if (isEmail) page2EmailFileId = id;
        await seedStagedFile(c, {
          org: orgId,
          id,
          filename: `older-${String(i).padStart(3, '0')}.xlsx`,
          createdAt,
          legalEntityId: isBranch ? branchEntity : defaultEntity,
          state: 'staged',
          source: isEmail ? 'email' : 'upload',
          inboundMessageId: isEmail ? mailId : null,
        });
        olderIds.push(id);
      }

      expectedOrderedIds = [...tieIds, ...olderIds];

      // Control non-staged rows that must never be counted or listed by kernel.files.staged:
      nonStagedImportedId = randomUUID();
      await seedStagedFile(c, {
        org: orgId,
        id: nonStagedImportedId,
        filename: 'already-imported.xlsx',
        createdAt: '2026-11-29T05:01:00.000000Z',
        legalEntityId: defaultEntity,
        state: 'imported',
      });

      nonStagedSupersededId = randomUUID();
      await seedStagedFile(c, {
        org: orgId,
        id: nonStagedSupersededId,
        filename: 'superseded-staged.xlsx',
        createdAt: '2026-11-29T05:02:00.000000Z',
        legalEntityId: defaultEntity,
        state: 'imported',
        priorStagedRun: true,
      });

      // Another org's staged statement must stay completely isolated.
      otherOrgStagedId = randomUUID();
      await seedStagedFile(c, {
        org: otherOrgId,
        id: otherOrgStagedId,
        filename: 'other-org.xlsx',
        createdAt: '2026-11-29T05:03:00.000000Z',
        legalEntityId: otherDefaultEntity,
        state: 'staged',
      });
    });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pages past 100+ staged statements with lossless microsecond keyset cursor and accurate totalCount', async () => {
    const token = await tokenFor(owner);

    // Default max page size (100): returns newest 100, non-null nextCursor, and totalCount = 105.
    const page1Res = await rpc('files/staged', token, { limit: STAGED_STATEMENTS_LIMIT });
    expect(page1Res.status).toBe(200);
    const page1 = page1Res.body as StagedStatementsPage;
    expect(page1.totalCount).toBe(totalStaged);
    expect(page1.items).toHaveLength(100);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.items.map((f) => f.id)).toEqual(expectedOrderedIds.slice(0, 100));

    // Page 2 using nextCursor without explicit limit (defaults to 100): returns the remaining 5 oldest statements.
    const page2Res = await rpc('files/staged', token, { cursor: page1.nextCursor });
    expect(page2Res.status).toBe(200);
    const page2 = page2Res.body as StagedStatementsPage;
    expect(page2.totalCount).toBe(totalStaged);
    expect(page2.items).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
    expect(page2.items.map((f) => f.id)).toEqual(expectedOrderedIds.slice(100));

    // Also verify smaller page boundaries cutting directly through the 5 identical microsecond timestamps (limit = 3 -> 35 pages).
    const collected: string[] = [];
    let cursor: StagedStatementCursor | undefined;
    let pages = 0;
    do {
      const res = await rpc('files/staged', token, { ...(cursor ? { cursor } : {}), limit: 3 });
      expect(res.status).toBe(200);
      const page = res.body as StagedStatementsPage;
      expect(page.totalCount).toBe(totalStaged);
      collected.push(...page.items.map((f) => f.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);

    expect(pages).toBe(35);
    expect(collected).toEqual(expectedOrderedIds);
    expect(new Set(collected).size).toBe(totalStaged);
    expect(collected).not.toContain(nonStagedImportedId);
    expect(collected).not.toContain(nonStagedSupersededId);
    expect(collected).not.toContain(otherOrgStagedId);
  });

  it('stays backwards compatible when cursor and limit are omitted, and rejects malformed cursors or limits', async () => {
    const viewerToken = await tokenFor(viewer);
    const legacyRes = await rpc('files/staged', viewerToken, {});
    expect(legacyRes.status).toBe(200);
    expect(Array.isArray(legacyRes.body)).toBe(true);
    const legacyList = legacyRes.body as FileStatus[];
    expect(legacyList).toHaveLength(100);
    expect(legacyList.map((f) => f.id)).toEqual(expectedOrderedIds.slice(0, 100));

    const directLegacy = await runtime.query<FileStatus[]>('kernel.files.staged', {}, { actor: asUser(owner), orgId });
    expect(Array.isArray(directLegacy)).toBe(true);
    expect(directLegacy).toHaveLength(100);

    // Invalid inputs refused at RPC edge.
    const ownerToken = await tokenFor(owner);
    expect((await rpc('files/staged', ownerToken, { limit: 0 })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { limit: 101 })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { cursor: { createdAt: '0000-01-01T00:00:00Z', id: page1DefaultFileId } })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { cursor: { createdAt: '2026-11-29T00:00:00+16:00', id: page1DefaultFileId } })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { cursor: { createdAt: '2026-11-29T00:00:00Z', id: 'not-a-uuid' } })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { unknownKey: true })).status).toBe(400);
    expect((await rpc('files/staged', ownerToken, { countOnly: true, limit: 1 })).status).toBe(400);
    expect(
      (
        await rpc('files/staged', ownerToken, {
          countOnly: true,
          cursor: { createdAt: '2026-11-29T05:00:00.123456Z', id: page1DefaultFileId },
        })
      ).status,
    ).toBe(400);
  });

  it('enforces org_id isolation and le_scope visibility across paged results, and surfaces totalCount in finance.today', async () => {
    // Outsider org sees only its own 1 staged statement, even if passing orgA's cursor.
    const ownerPage1 = (await rpc('files/staged', await tokenFor(owner), { limit: 100 })).body as StagedStatementsPage;
    const outsiderRes = await rpc('files/staged', await tokenFor(outsider), { limit: 100 }, otherSlug);
    expect(outsiderRes.status).toBe(200);
    const outsiderPage = outsiderRes.body as StagedStatementsPage;
    expect(outsiderPage.totalCount).toBe(1);
    expect(outsiderPage.nextCursor).toBeNull();
    expect(outsiderPage.items.map((f) => f.id)).toEqual([otherOrgStagedId]);

    const outsiderWithForeignCursor = (
      await rpc('files/staged', await tokenFor(outsider), { cursor: ownerPage1.nextCursor, limit: 100 }, otherSlug)
    ).body as StagedStatementsPage;
    expect(outsiderWithForeignCursor.items.map((f) => f.id)).not.toContain(page2BranchFileId);
    expect(outsiderWithForeignCursor.totalCount).toBe(1);

    // Owner and unscoped member see both default & branch entity names and the email sender address on page 2.
    const ownerPage2 = (
      await rpc('files/staged', await tokenFor(owner), { cursor: ownerPage1.nextCursor, limit: 100 })
    ).body as StagedStatementsPage;
    expect(ownerPage2.items.find((f) => f.id === page2BranchFileId)?.statement?.entity).toEqual({
      id: branchEntity,
      name: 'Chi nhánh Paging',
    });
    expect(ownerPage2.items.find((f) => f.id === page2EmailFileId)?.statement?.origin).toEqual({
      channel: 'email',
      by: null,
      from: 'bank-sender@example.com',
    });

    // Scoped member (external_accountant limited to defaultEntity) sees defaultEntity statements across pages (104
    // total) while branchEntity's page2BranchFileId is hidden by le_scope RLS on ludy_kernel.extraction and inbound
    // email sender is hidden (null) on page 2.
    const scopedPage1 = (
      await rpc('files/staged', await tokenFor(scopedMember), { limit: 100 })
    ).body as StagedStatementsPage;
    expect(scopedPage1.totalCount).toBe(totalStaged - 1);
    expect(scopedPage1.items.find((f) => f.id === page1DefaultFileId)?.statement?.entity).toEqual({
      id: defaultEntity,
      name: 'Công ty Paging',
    });
    const scopedPage2 = (
      await rpc('files/staged', await tokenFor(scopedMember), { cursor: scopedPage1.nextCursor, limit: 100 })
    ).body as StagedStatementsPage;
    expect(scopedPage2.totalCount).toBe(totalStaged - 1);
    expect(scopedPage2.items).toHaveLength(4);
    expect(scopedPage2.items.find((f) => f.id === page2BranchFileId)).toBeUndefined();
    expect(scopedPage2.items.find((f) => f.id === page2EmailFileId)?.statement?.origin).toEqual({
      channel: 'email',
      by: null,
      from: null,
    });

    // Viewer also gets no email sender address.
    const viewerPage2 = (
      await rpc('files/staged', await tokenFor(viewer), { cursor: ownerPage1.nextCursor, limit: 100 })
    ).body as StagedStatementsPage;
    expect(viewerPage2.items.find((f) => f.id === page2EmailFileId)?.statement?.origin).toEqual({
      channel: 'email',
      by: null,
      from: null,
    });

    // finance.today counts all 105 waiting statements past the 100-item first page.
    const todayItems = zTodayItems.parse(await runtime.query('finance.today', {}, { actor: asUser(owner), orgId }));
    expect(todayItems.find((i) => i.id === 'statements-staged')).toMatchObject({
      kind: 'message',
      count: totalStaged,
      href: '/inbox',
    });
  });

  it('supports countOnly fast path under member/le_scope RLS and org_id isolation without hydrating FileStatus rows (#2187)', async () => {
    const ownerRes = await rpc('files/staged', await tokenFor(owner), { countOnly: true });
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body).toEqual({ items: [], nextCursor: null, totalCount: totalStaged });

    const memberRes = await rpc('files/staged', await tokenFor(member), { countOnly: true });
    expect(memberRes.status).toBe(200);
    expect(memberRes.body).toEqual({ items: [], nextCursor: null, totalCount: totalStaged });

    const viewerRes = await rpc('files/staged', await tokenFor(viewer), { countOnly: true });
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body).toEqual({ items: [], nextCursor: null, totalCount: totalStaged });

    // Scoped member sees branchEntity hidden by le_scope RLS -> totalStaged - 1.
    const scopedRes = await rpc('files/staged', await tokenFor(scopedMember), { countOnly: true });
    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body).toEqual({ items: [], nextCursor: null, totalCount: totalStaged - 1 });

    // Outsider org sees only its own 1 staged statement.
    const outsiderRes = await rpc('files/staged', await tokenFor(outsider), { countOnly: true }, otherSlug);
    expect(outsiderRes.status).toBe(200);
    expect(outsiderRes.body).toEqual({ items: [], nextCursor: null, totalCount: 1 });

    // Verify countOnly executes only the count query and skips buildFileStatusQuery + hydrateFileStatusRows.
    const executedSql: string[] = [];
    const origConnect = pool.connect.bind(pool) as unknown as () => Promise<pg.PoolClient>;
    Reflect.set(pool, 'connect', async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
      const origRelease = client.release.bind(client);
      Reflect.set(client, 'query', (...args: unknown[]) => {
        const first = args[0];
        const text = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text;
        if (typeof text === 'string') executedSql.push(text);
        return origQuery(...args);
      });
      client.release = (err?: Error | boolean) => {
        Reflect.set(client, 'query', origQuery);
        client.release = origRelease;
        return err === undefined ? origRelease() : origRelease(err);
      };
      return client;
    });
    try {
      const directCount = await runtime.query<StagedStatementsPage>(
        'kernel.files.staged',
        { countOnly: true },
        { actor: asUser(owner), orgId },
      );
      expect(directCount).toEqual({ items: [], nextCursor: null, totalCount: totalStaged });
    } finally {
      Reflect.deleteProperty(pool, 'connect');
    }

    const sqlText = executedSql.join('\n').toLowerCase();
    expect(sqlText).toMatch(/count\(\*\)/);
    expect(sqlText).not.toMatch(/\b(proposal|usage_deferral|audit_event|member_profiles|legal_entity|inbound_message)\b/);
  });
});
