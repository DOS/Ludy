// SPDX-License-Identifier: AGPL-3.0-only
// Public quote customer decline and revision request security invariants (#11935, docs/plan/crm-quotes.md §2, §3, §10 O1)
// on PostgreSQL 17 with strict T10 split-role isolation (`ludy_app` for user/public calls, `ludy_worker` for system finalization):
//   - Pin 1: `ludy_crm.quote_link_decline(text,text,text,text,text)` derives org_id/quote_id strictly from the SHA-256-hashed
//     fragment token; cross-org isolation holds and forged body fields (`orgId`/`quoteId`) are rejected.
//   - Pin 2: `SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE` strictly to
//     `ludy_app`, enforcing `org_app_on(org_id, 'crm')` and active tenant (`status = 'active'`) inside SQL.
//   - Pin 3: POST JSON body token only, 4 KB body cap (413), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
//     `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, per-IP + per-token-hash rate limits (429),
//     and uniform opaque `404 QUOTE_LINK_INVALID` for invalid/expired/revoked/off/unentitled/inactive/ineligible states.
//   - Pin 4: Atomic `FOR UPDATE` transition guard allows ONLY live unexpired unpaid `sent` quotes without active revisions;
//     exact `Idempotency-Key` + payload replay returns 200 without duplicating outbox/wakes; concurrent races have exactly 1 winner;
//     `ludy_crm.quote_guard()` and column privileges block direct tenant mutation of `customer_response_*` columns.
//   - Pin 5: Closed enums (`decline|request_revision`, `price|scope|timeline|other`) and NUL/control-char scrubbed, <= 500 char note.
//   - Pin 6: Zero-PII `crm.quote.public_declined` outbox, `crm.quote.public_decline_finalize` activity/audit (works with AI off),
//     `engage.quote_declined` / `engage.quote_revision_requested` wakes (IDs + reason_code + Vietnam date only), and
//     AI-off `crm.today` Home attention items scoped by role and auto-cleared when a seller creates a revision.
// Part of the invariant suite; imports only package/source code under test and fixtures inside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CRM_QUOTE_DECLINED_WAKE_TYPE,
  CRM_QUOTE_PUBLIC_DECLINED_EVENT,
  CRM_QUOTE_REVISION_REQUESTED_WAKE_TYPE,
  vietnamToday,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
  type QuoteSummary,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import type { AuthUser } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { finalizeQuotePublicDeclineAndWake } from '../../src/mcp-wake-quote.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { quoteAcceptPublic, quoteDeclinePublic, quoteView } from '../../src/quote-link.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CUSTOMER_CANARY = 'Công ty Khách Hàng Bí Mật 11935';
const NOTE_CANARY = 'Nhờ giảm 12% cho chi nhánh Thủ Đức, gọi anh Minh 0909123456';
const EMAIL_CANARY = 'minh.secret@khachhang11935.test';

const LINE = {
  kind: 'item' as const,
  description: 'Gói tư vấn CRM',
  unit: 'gói',
  quantity: '1',
  unitPrice: '5000000',
  vatRate: '10%',
};

suite('public quote customer decline and revision request invariants on PostgreSQL (#11935)', () => {
  const dbName = `ludy_test_quote_decline_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'quote-decline-inv',
      subject: `${name}-${randomUUID()}`,
      email: `${name}-${randomUUID().slice(0, 8)}@quote-decline-inv.test`,
      name: null,
    });

  async function setupOrg(label: string) {
    const owner = await person(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${label}`);
    const memberA = await person(`member-a-${label}`);
    const memberB = await person(`member-b-${label}`);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
        [orgId, memberA, memberB],
      ),
    );
    let taxSeq = 0;
    const makeParty = (name = CUSTOMER_CANARY) =>
      admin((c) =>
        c
          .query<{ id: string }>(
            "INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address, email) VALUES ($1, $2, 'organization', $3, '12 Lê Lợi, Q1', $4) RETURNING id",
            [orgId, name, String(3123457000 + ++taxSeq), EMAIL_CANARY],
          )
          .then((r) => r.rows[0]!.id),
      );
    const exec = <T>(userId: string, command: string, input: unknown, runtime: Runtime = rt) =>
      runtime.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, name: string, input: unknown, runtime: Runtime = rt) =>
      runtime.query<T>(name, input, { actor: asUser(userId), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const makeSentWithLink = async (userId: string = memberA, partyName: string = CUSTOMER_CANARY) => {
      const partyId = await makeParty(partyName);
      const deal = await exec<Deal>(userId, 'crm.deal.create', {
        partyId,
        title: `Cơ hội ${label} ${randomUUID().slice(0, 6)}`,
        amount: '5500000',
        expectedClose: '2026-12-31',
      });
      const q0 = await exec<Quote>(userId, 'crm.quote.save', { dealId: deal.id, lines: [] });
      const draft = await exec<Quote>(userId, 'crm.quote.save', {
        quoteId: q0.id,
        version: q0.version,
        lines: [LINE],
      });
      const { quote } = await exec<QuoteSent>(userId, 'crm.quote.send', {
        quoteId: draft.id,
        version: draft.version,
        via: 'link',
      });
      const link = await exec<QuoteLinkCreated>(userId, 'crm.quote.create_link', { quoteId: quote.id });
      return { partyId, deal, quote, link };
    };
    const companyGrantWithWake = async (scopes: string[] = ['ludy.read', 'ludy.engage.write']) => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
          [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes],
        ),
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await exec(owner, 'kernel.mcp.wake.set', {
        grantId,
        url: 'https://hooks.example.com/ludy',
        credential: made.credential,
        schedule: 'off',
        enabled: true,
      });
      return grantId;
    };
    return { orgId, owner, memberA, memberB, exec, query, makeSentWithLink, companyGrantWithWake };
  }

  function makeHttp(options: { ipPerMinute?: number; tokenPerMinute?: number; runtime?: Runtime } = {}) {
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      WEB_DIST: '/nonexistent',
      BRAND_NAME: 'Ludy',
    });
    const fakeAuth: AuthUser = {
      userId: randomUUID(),
      email: 'u@example.com',
      name: null,
      aal: 'aal1',
      sessionId: randomUUID(),
      mfaAt: null,
    };
    const store = { put: async () => '', get: async () => new Uint8Array(), delete: async () => undefined } as unknown as BlobStore;
    return createHttpApp({
      config,
      runtime: options.runtime ?? rt,
      store,
      authenticate: async () => fakeAuth,
      pool: appPool,
      aiEnabled: false,
      quoteDeclineLimit: new RateLimiter({ perMinute: options.ipPerMinute ?? 100 }),
      quoteDeclineTokenLimit: new RateLimiter({ perMinute: options.tokenPerMinute ?? 100 }),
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

    const wrk = new URL(adminUrl);
    wrk.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wrk.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: wrk.toString(), max: 4 }, dbIds);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces definer hardening, minimal grants, column privileges, and quote_guard tampering refusal (Pins 1, 2, 4)', async () => {
    const o = await setupOrg('Hardening');
    const { quote } = await o.makeSentWithLink();

    // pg_proc: SECURITY DEFINER, search_path = pg_catalog, pg_temp, exact 5-text signature, EXECUTE granted strictly to ludy_app.
    const meta = await admin((c) =>
      c.query<{
        secdef: boolean;
        proconfig: string[] | null;
        pub_exec: boolean;
        tenant_exec: boolean;
        worker_exec: boolean;
        app_exec: boolean;
      }>(
        `SELECT p.prosecdef AS secdef,
                p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
                pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'ludy_crm'
            AND p.proname = 'quote_link_decline'
            AND pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_token text, p_action text, p_reason_code text, p_note text, p_idempotency_key text'`,
      ),
    );
    expect(meta.rows).toHaveLength(1);
    expect(meta.rows[0]).toEqual({
      secdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      pub_exec: false,
      tenant_exec: false,
      worker_exec: false,
      app_exec: true,
    });

    // ludy_tenant must NOT have UPDATE privilege on any customer_response_* column.
    const colPrivs = await admin((c) =>
      c.query<{ col: string; can_update: boolean }>(
        `SELECT col, pg_catalog.has_column_privilege('ludy_tenant', 'ludy_crm.quote', col, 'UPDATE') AS can_update
           FROM unnest(ARRAY[
             'customer_response_action',
             'customer_response_reason_code',
             'customer_response_note',
             'customer_response_at',
             'customer_response_idempotency_key'
           ]) AS col`,
      ),
    );
    expect(colPrivs.rows.every((r) => !r.can_update)).toBe(true);

    // Direct tenant SQL UPDATE on customer_response_* fails.
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, o.owner, o.orgId);
      await expect(
        client.query(
          "UPDATE ludy_crm.quote SET customer_response_action = 'decline' WHERE org_id = $1 AND id = $2",
          [o.orgId, quote.id],
        ),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    // Even a superuser update under a tenant user context is blocked by quote_guard().
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await enterUser(c, o.owner, o.orgId);
          await c.query(
            "UPDATE ludy_crm.quote SET customer_response_reason_code = 'price' WHERE org_id = $1 AND id = $2",
            [o.orgId, quote.id],
          );
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      }),
    ).rejects.toThrow(/QUOTE_FROZEN/);
  });

  it('enforces POST /api/quote/decline security headers, 4 KB body cap, rate limits, closed enums, note scrubbing, and uniform opaque 404 (Pins 1, 3, 5)', async () => {
    const orgA = await setupOrg('EdgeA');
    const orgB = await setupOrg('EdgeB');
    const qa = await orgA.makeSentWithLink();
    const qb = await orgB.makeSentWithLink();
    const http = makeHttp({ ipPerMinute: 100, tokenPerMinute: 100 });

    // Oversized body (> 4 KB) -> 413 with security headers.
    const huge = await http.request('/api/quote/decline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: qa.link.token,
        action: 'decline',
        reasonCode: 'price',
        note: 'x'.repeat(5000),
      }),
    });
    expect(huge.status).toBe(413);
    expect(huge.headers.get('cache-control')).toBe('no-store');
    expect(huge.headers.get('referrer-policy')).toBe('no-referrer');
    expect(huge.headers.get('x-content-type-options')).toBe('nosniff');
    expect(huge.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    // Invalid / unknown tokens -> identical opaque 404 QUOTE_LINK_INVALID.
    const expectedOpaque404 = {
      code: 'QUOTE_LINK_INVALID',
      message: 'Liên kết báo giá không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
    };
    const opaquePayloads = [
      { token: 'bad-token', action: 'decline', reasonCode: 'price' },
      { token: 'z'.repeat(43), action: 'decline', reasonCode: 'price' },
    ];
    for (const payload of opaquePayloads) {
      const res = await http.request('/api/quote/decline', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(expectedOpaque404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    }

    // Both valid and unknown 43-char tokens with forged extra fields (orgId/quoteId), out-of-enum values, or >500-char note
    // return identical 422 VALIDATION before DB lookup (eliminating any 404 vs 422 token-existence oracle).
    const invalidValidated = [
      { token: 'z'.repeat(43), action: 'not_valid', reasonCode: 'bogus', orgId: orgB.orgId, quoteId: qb.quote.id },
      { token: qa.link.token, action: 'decline', reasonCode: 'price', orgId: orgB.orgId },
      { token: qa.link.token, action: 'decline', reasonCode: 'price', quoteId: qb.quote.id },
      { token: qa.link.token, action: 'approve', reasonCode: 'price' },
      { token: qa.link.token, action: 'decline', reasonCode: 'competitor' },
      { token: qa.link.token, action: 'decline', reasonCode: 'price', note: 'a'.repeat(501) },
    ];
    for (const payload of invalidValidated) {
      const res = await http.request('/api/quote/decline', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION' });
    }

    // Control characters (\u0000, \x07, \r\n) are scrubbed on submit and cross-org quote B stays completely untouched.
    const idempotencyKey = `key-${randomUUID()}`;
    const okRes = await http.request('/api/quote/decline', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        token: qa.link.token,
        action: 'decline',
        reasonCode: 'price',
        note: `  Giá\u0000 hơi\x07 cao\r\nnhé  `,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    expect(okRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const body = await okRes.json();
    expect(body).toMatchObject({
      quoteId: qa.quote.id,
      status: 'declined',
      action: 'decline',
      reasonCode: 'price',
      note: 'Giá hơi cao\nnhé',
    });

    const qaRow = await admin((c) =>
      c.query<{ status: string; customer_response_note: string | null; decided_at: string | null }>(
        'SELECT status, customer_response_note, decided_at::text FROM ludy_crm.quote WHERE org_id = $1 AND id = $2',
        [orgA.orgId, qa.quote.id],
      ),
    );
    expect(qaRow.rows[0]?.status).toBe('declined');
    expect(qaRow.rows[0]?.decided_at).toBeTruthy();
    expect(qaRow.rows[0]?.customer_response_note).toBe('Giá hơi cao\nnhé');

    // Cross-org isolation: Org B's quote is completely untouched.
    const qbRow = await admin((c) =>
      c.query<{ status: string; customer_response_action: string | null }>(
        'SELECT status, customer_response_action FROM ludy_crm.quote WHERE org_id = $1 AND id = $2',
        [orgB.orgId, qb.quote.id],
      ),
    );
    expect(qbRow.rows[0]).toEqual({ status: 'sent', customer_response_action: null });

    // Exact Idempotency-Key + payload replay returns 200 with identical response without adding a second outbox event.
    const replayRes = await http.request('/api/quote/decline', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        token: qa.link.token,
        action: 'decline',
        reasonCode: 'price',
        note: 'Giá hơi cao\nnhé',
      }),
    });
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual(body);

    // Replay with mismatched payload or missing Idempotency-Key -> uniform opaque 404.
    const conflictReplay = await http.request('/api/quote/decline', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        token: qa.link.token,
        action: 'decline',
        reasonCode: 'scope',
      }),
    });
    expect(conflictReplay.status).toBe(404);
    expect(await conflictReplay.json()).toEqual(expectedOpaque404);

    const secondNoKey = await http.request('/api/quote/decline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: qa.link.token, action: 'decline', reasonCode: 'price' }),
    });
    expect(secondNoKey.status).toBe(404);

    // Outbox has exactly 1 event for qa.quote.id.
    const outboxCount = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = $2 AND payload->>'quoteId' = $3`,
        [orgA.orgId, CRM_QUOTE_PUBLIC_DECLINED_EVENT, qa.quote.id],
      ),
    );
    expect(outboxCount.rows[0]?.n).toBe('1');

    // Per-token-hash rate limit returns 429 RATE_LIMITED.
    const tokenLimitedHttp = makeHttp({ ipPerMinute: 50, tokenPerMinute: 2 });
    for (let i = 0; i < 2; i += 1) {
      const r = await tokenLimitedHttp.request('/api/quote/decline', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: qb.link.token, action: 'decline', reasonCode: 'invalid_reason' }),
      });
      expect(r.status).toBe(422);
    }
    const token429 = await tokenLimitedHttp.request('/api/quote/decline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: qb.link.token, action: 'decline', reasonCode: 'price' }),
    });
    expect(token429.status).toBe(429);
    expect(await token429.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // Per-IP rate limit returns 429 RATE_LIMITED.
    const ipLimitedHttp = makeHttp({ ipPerMinute: 1, tokenPerMinute: 50 });
    await ipLimitedHttp.request('/api/quote/decline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(43), action: 'decline', reasonCode: 'price' }),
    });
    const ip429 = await ipLimitedHttp.request('/api/quote/decline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'y'.repeat(43), action: 'decline', reasonCode: 'price' }),
    });
    expect(ip429.status).toBe(429);
  });

  it('refuses org_app_on off, unentitled billing, inactive tenant, revoked/expired link, erased party, active revision, paid/accepted/superseded quotes uniformly, and guards concurrent races (Pins 2, 3, 4)', async () => {
    const o = await setupOrg('Gates');

    // 1. CRM app disabled -> opaque null (404 on HTTP).
    const qOff = await o.makeSentWithLink();
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: false });
    expect(await quoteDeclinePublic(rt, { token: qOff.link.token, action: 'decline', reasonCode: 'price' })).toBeNull();
    // Direct SQL RPC also refuses when CRM app is off.
    const sqlOff = await appPool.query<{ res: unknown }>(
      "SELECT ludy_crm.quote_link_decline($1, 'decline', 'price', NULL, NULL) AS res",
      [qOff.link.token],
    );
    expect(sqlOff.rows[0]?.res).toBeNull();
    await o.exec(o.owner, 'kernel.org.set_app', { module: 'crm', enabled: true });

    // 2. Billing unentitled (entitlements without 'crm') -> opaque null (404 on HTTP).
    const unentitledRt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => [],
    }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    expect(
      await quoteDeclinePublic(unentitledRt, { token: qOff.link.token, action: 'decline', reasonCode: 'price' }),
    ).toBeNull();

    // 3. Revoked link -> opaque null.
    const qRevoked = await o.makeSentWithLink();
    await o.exec(o.memberA, 'crm.quote.revoke_link', { linkId: qRevoked.link.linkId });
    expect(
      await quoteDeclinePublic(rt, { token: qRevoked.link.token, action: 'decline', reasonCode: 'scope' }),
    ).toBeNull();

    // 4. Expired quote valid_until -> opaque null.
    const qExpired = await o.makeSentWithLink();
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote SET valid_until = '2020-01-01' WHERE org_id = $1 AND id = $2", [o.orgId, qExpired.quote.id]),
    );
    expect(
      await quoteDeclinePublic(rt, { token: qExpired.link.token, action: 'decline', reasonCode: 'timeline' }),
    ).toBeNull();

    // 5. Newer draft revision exists -> opaque null.
    const qRevised = await o.makeSentWithLink();
    await o.exec(o.memberA, 'crm.quote.revise', { quoteId: qRevised.quote.id });
    expect(
      await quoteDeclinePublic(rt, { token: qRevised.link.token, action: 'decline', reasonCode: 'other' }),
    ).toBeNull();

    // 6. Paid quote (payment_status != 'unpaid') -> opaque null.
    const qPaid = await o.makeSentWithLink();
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote SET payment_status = 'paid' WHERE org_id = $1 AND id = $2", [o.orgId, qPaid.quote.id]),
    );
    expect(
      await quoteDeclinePublic(rt, { token: qPaid.link.token, action: 'decline', reasonCode: 'price' }),
    ).toBeNull();

    // 7. Erased party -> opaque null.
    const qErased = await o.makeSentWithLink();
    await admin((c) =>
      c.query('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, qErased.partyId]),
    );
    expect(
      await quoteDeclinePublic(rt, { token: qErased.link.token, action: 'decline', reasonCode: 'price' }),
    ).toBeNull();

    // 8. Already accepted quote -> opaque null.
    const qAccepted = await o.makeSentWithLink();
    await o.exec(o.memberA, 'crm.quote.accept', { quoteId: qAccepted.quote.id, version: qAccepted.quote.version });
    expect(
      await quoteDeclinePublic(rt, { token: qAccepted.link.token, action: 'decline', reasonCode: 'price' }),
    ).toBeNull();

    // 9. Inactive tenant (status != 'active') -> opaque null inside SQL.
    const qInactive = await o.makeSentWithLink();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [o.orgId]));
    expect(
      await quoteDeclinePublic(rt, { token: qInactive.link.token, action: 'decline', reasonCode: 'price' }),
    ).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", [o.orgId]));

    // 10. Concurrent race on the same live sent quote: exactly 1 winner and 1 outbox event.
    const qRace = await o.makeSentWithLink();
    const raceResults = await Promise.all([
      quoteDeclinePublic(rt, { token: qRace.link.token, action: 'decline', reasonCode: 'price' }),
      quoteDeclinePublic(rt, { token: qRace.link.token, action: 'request_revision', reasonCode: 'scope' }),
      quoteDeclinePublic(rt, { token: qRace.link.token, action: 'decline', reasonCode: 'timeline' }),
    ]);
    const winners = raceResults.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    const raceOutbox = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = $2 AND payload->>'quoteId' = $3`,
        [o.orgId, CRM_QUOTE_PUBLIC_DECLINED_EVENT, qRace.quote.id],
      ),
    );
    expect(raceOutbox.rows[0]?.n).toBe('1');
  });

  it('handles request_revision vs decline end to end: blocks self-accept, delivers zero-PII activity/audit/Dy wakes, and powers AI-off Home attention items cleared on revision (Pins 4, 6)', async () => {
    const o = await setupOrg('Flow');
    const qRev = await o.makeSentWithLink(o.memberA);
    const qDec = await o.makeSentWithLink(o.memberA);

    // Before response: public view reports canSelfAccept = true, canRespond = true.
    const beforeView = (await quoteView(rt, { token: qRev.link.token })) as QuoteDocument;
    expect(beforeView.canSelfAccept).toBe(true);
    expect(beforeView.canRespond).toBe(true);

    // 1. Customer requests revision on qRev (status remains 'sent').
    const revResult = await quoteDeclinePublic(rt, {
      token: qRev.link.token,
      action: 'request_revision',
      reasonCode: 'scope',
      note: NOTE_CANARY,
    });
    expect(revResult).toMatchObject({
      quoteId: qRev.quote.id,
      status: 'sent',
      action: 'request_revision',
      reasonCode: 'scope',
      note: NOTE_CANARY,
    });

    // After revision request: public view disables canSelfAccept & canRespond, hides pending payment QR,
    // shows closed action/reason, and NEVER echoes raw customerResponseNote across public links.
    const afterRevView = (await quoteView(rt, { token: qRev.link.token })) as QuoteDocument;
    expect(afterRevView.status).toBe('sent');
    expect(afterRevView.canSelfAccept).toBe(false);
    expect(afterRevView.canRespond).toBe(false);
    expect(afterRevView.customerResponseAction).toBe('request_revision');
    expect(afterRevView.customerResponseReasonCode).toBe('scope');
    expect(afterRevView.customerResponseNote).toBeNull();

    // Self-accept is blocked with 409 QUOTE_REVISION_REQUESTED once revision was requested.
    await expect(
      quoteAcceptPublic(rt, { token: qRev.link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_REVISION_REQUESTED', status: 409 });

    // Seller-side quote list returns customerResponse* fields including the customer note.
    const dealQuotes = await o.query<{ items: QuoteSummary[]; next: string | null }>(o.memberA, 'crm.quote.list', { dealId: qRev.deal.id });
    expect(dealQuotes.items[0]).toMatchObject({
      id: qRev.quote.id,
      status: 'sent',
      customerResponseAction: 'request_revision',
      customerResponseReasonCode: 'scope',
      customerResponseNote: NOTE_CANARY,
    });

    // 2. Customer declines qDec (status becomes 'declined').
    const decResult = await quoteDeclinePublic(rt, {
      token: qDec.link.token,
      action: 'decline',
      reasonCode: 'price',
      note: NOTE_CANARY,
    });
    expect(decResult).toMatchObject({
      quoteId: qDec.quote.id,
      status: 'declined',
      action: 'decline',
      reasonCode: 'price',
      note: NOTE_CANARY,
    });

    // Fetch outbox events and verify ZERO PII (no customer name, no email, no customer note).
    const outboxRows = await admin((c) =>
      c.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = $2
          ORDER BY created_at ASC`,
        [o.orgId, CRM_QUOTE_PUBLIC_DECLINED_EVENT],
      ),
    );
    expect(outboxRows.rows).toHaveLength(2);
    const serializedOutbox = JSON.stringify(outboxRows.rows.map((r) => r.payload));
    expect(serializedOutbox).not.toContain(CUSTOMER_CANARY);
    expect(serializedOutbox).not.toContain(NOTE_CANARY);
    expect(serializedOutbox).not.toContain(EMAIL_CANARY);

    const revEventId = outboxRows.rows.find((r) => r.payload.quoteId === qRev.quote.id)!.id;
    const decEventId = outboxRows.rows.find((r) => r.payload.quoteId === qDec.quote.id)!.id;

    // 3. Finalize with AI/wake OFF (send: null) -> still writes zero-PII party activity & audit.
    const noAiRev = await finalizeQuotePublicDeclineAndWake(
      { runtime: worker, send: null },
      { orgId: o.orgId, eventId: revEventId },
    );
    expect(noAiRev).toMatchObject({
      action: 'request_revision',
      reasonCode: 'scope',
      recordedActivity: true,
      dropped: false,
      stored: 0,
      handedOver: 0,
    });

    const activities = await admin((c) =>
      c.query<{ summary: string }>(
        "SELECT summary FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2",
        [o.orgId, qRev.partyId],
      ),
    );
    expect(activities.rows.length).toBeGreaterThanOrEqual(1);
    const activityText = activities.rows.map((r) => r.summary).join(' ');
    expect(activityText).not.toContain(CUSTOMER_CANARY);
    expect(activityText).not.toContain(NOTE_CANARY);
    expect(activityText).not.toContain(EMAIL_CANARY);

    const audits = await admin((c) =>
      c.query<{ detail: unknown }>(
        "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.quote.public_decline_finalize'",
        [o.orgId],
      ),
    );
    expect(audits.rows).toHaveLength(1);
    const auditText = JSON.stringify(audits.rows[0]!.detail);
    expect(auditText).not.toContain(CUSTOMER_CANARY);
    expect(auditText).not.toContain(NOTE_CANARY);
    expect(auditText).not.toContain(EMAIL_CANARY);

    // 4. Enable Dy company grant with ludy.engage.write and dispatch both wakes -> strictly zero-PII payloads & idempotent replay.
    const grantId = await o.companyGrantWithWake(['ludy.read', 'ludy.engage.write']);
    const sendWake = vi.fn(async () => undefined);

    const revWake = await finalizeQuotePublicDeclineAndWake(
      { runtime: worker, send: sendWake },
      { orgId: o.orgId, eventId: revEventId },
    );
    expect(revWake).toMatchObject({
      action: 'request_revision',
      reasonCode: 'scope',
      recordedActivity: false, // already recorded on no-AI pass
      stored: 1,
      handedOver: 1,
    });

    const decWake = await finalizeQuotePublicDeclineAndWake(
      { runtime: worker, send: sendWake },
      { orgId: o.orgId, eventId: decEventId },
    );
    expect(decWake).toMatchObject({
      action: 'decline',
      reasonCode: 'price',
      recordedActivity: true,
      stored: 1,
      handedOver: 1,
    });

    const wakeRows = await admin((c) =>
      c.query<{ type: string; body: Record<string, unknown> }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery
          WHERE org_id = $1 AND grant_id = $2
          ORDER BY created_at ASC`,
        [o.orgId, grantId],
      ),
    );
    expect(wakeRows.rows).toHaveLength(2);
    const revWakeRow = wakeRows.rows.find((r) => r.type === CRM_QUOTE_REVISION_REQUESTED_WAKE_TYPE)!;
    const decWakeRow = wakeRows.rows.find((r) => r.type === CRM_QUOTE_DECLINED_WAKE_TYPE)!;
    expect(revWakeRow.body.data).toEqual({
      quote_id: qRev.quote.id,
      deal_id: qRev.deal.id,
      reason_code: 'scope',
      responded_on: vietnamToday(),
    });
    expect(decWakeRow.body.data).toEqual({
      quote_id: qDec.quote.id,
      deal_id: qDec.deal.id,
      reason_code: 'price',
      responded_on: vietnamToday(),
    });
    const wakesText = JSON.stringify(wakeRows.rows.map((r) => r.body));
    expect(wakesText).not.toContain(CUSTOMER_CANARY);
    expect(wakesText).not.toContain(NOTE_CANARY);
    expect(wakesText).not.toContain(EMAIL_CANARY);

    // Repeat wake dispatch is idempotent (stored: 0).
    const repeat = await finalizeQuotePublicDeclineAndWake(
      { runtime: worker, send: sendWake },
      { orgId: o.orgId, eventId: decEventId },
    );
    expect(repeat).toMatchObject({ recordedActivity: false, stored: 0, handedOver: 0 });

    // 5. AI-off Home attention items (`crm.today`): visible to deal owner (memberA) and org owner, NOT to unrelated memberB,
    //    and auto-cleared for qRev once seller creates a revision.
    const todayMemberA = await o.query<TodayItem[]>(o.memberA, 'crm.today', {});
    expect(
      todayMemberA.some(
        (item) =>
          item.id === `quote-revision-requested:${qRev.quote.id}` &&
          item.title.key === 'crm.quoteRevisionRequested' &&
          item.severity === 'warn' &&
          item.href === `/deals?deal=${qRev.deal.id}&quote=${qRev.quote.id}`,
      ),
    ).toBe(true);
    expect(
      todayMemberA.some(
        (item) =>
          item.id === `quote-declined:${qDec.quote.id}` &&
          item.title.key === 'crm.quoteDeclined' &&
          item.severity === 'info' &&
          item.href === `/deals?deal=${qDec.deal.id}&quote=${qDec.quote.id}`,
      ),
    ).toBe(true);

    const todayOwner = await o.query<TodayItem[]>(o.owner, 'crm.today', {});
    expect(todayOwner.some((item) => item.id === `quote-revision-requested:${qRev.quote.id}`)).toBe(true);
    expect(todayOwner.some((item) => item.id === `quote-declined:${qDec.quote.id}`)).toBe(true);

    const todayMemberB = await o.query<TodayItem[]>(o.memberB, 'crm.today', {});
    expect(todayMemberB.some((item) => item.title.key === 'crm.quoteRevisionRequested')).toBe(false);
    expect(todayMemberB.some((item) => item.title.key === 'crm.quoteDeclined')).toBe(false);

    // Seller creates a revision for qRev -> crm.quoteRevisionRequested attention item clears automatically.
    await o.exec<Quote>(o.memberA, 'crm.quote.revise', { quoteId: qRev.quote.id });
    const todayAfterRevise = await o.query<TodayItem[]>(o.memberA, 'crm.today', {});
    expect(todayAfterRevise.some((item) => item.id === `quote-revision-requested:${qRev.quote.id}`)).toBe(false);
    expect(todayAfterRevise.some((item) => item.id === `quote-declined:${qDec.quote.id}`)).toBe(true);

    // Closing a deal also clears crm.quoteRevisionRequested so lost deals do not stay pinned on Home.
    const qRevClosed = await o.makeSentWithLink();
    const sqlScrub = await appPool.query<{ res: { ok: boolean; note: string | null } | null }>(
      "SELECT ludy_crm.quote_link_decline($1, 'request_revision', 'timeline', $2, NULL) AS res",
      [qRevClosed.link.token, 'Need\u0007 update\u001f please'],
    );
    expect(sqlScrub.rows[0]?.res).toMatchObject({ ok: true, note: 'Need update please' });
    const todayBeforeClose = await o.query<TodayItem[]>(o.memberA, 'crm.today', {});
    expect(todayBeforeClose.some((item) => item.id === `quote-revision-requested:${qRevClosed.quote.id}`)).toBe(true);
    await admin((c) => c.query('UPDATE ludy_crm.deal SET closed_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, qRevClosed.deal.id]));
    const todayAfterClose = await o.query<TodayItem[]>(o.memberA, 'crm.today', {});
    expect(todayAfterClose.some((item) => item.id === `quote-revision-requested:${qRevClosed.quote.id}`)).toBe(false);
  });
});
