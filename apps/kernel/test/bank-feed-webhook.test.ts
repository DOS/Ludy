// SPDX-License-Identifier: AGPL-3.0-only
// HTTP and unit coverage for the provider-wide bank feed webhook route (#2097): exact raw-byte Uint8Array signature
// verification (non-ASCII UTF-8, single-byte tampering, BOM preservation, strict fatal UTF-8 decode), bounded fan-out
// warning without PII leakage, and zero logging on error paths.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BankFeedWebhookRejected, bankFeedProviders, signSandboxWebhook, type BankFeedProvider } from '@ludy/bank-feed';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { MAX_BANK_FEED_WEBHOOK_FANOUT, acceptBankFeedWebhook } from '../src/bank-feed-webhook.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp, type HttpDeps } from '../src/http.ts';

const WEBHOOK_SECRET = 'sandbox-webhook-secret-0123456789-abcdef';

type Seen = { sql: string; parameters: readonly unknown[] };

function dbOf(seen: Seen[], answer: { queued: number; matchedCount: number }) {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
      seen.push({ sql: query.sql, parameters: query.parameters });
      if (query.sql.includes('bank_feed_notice_enqueue_capped')) {
        return { rows: [{ queued: answer.queued, matched_count: answer.matchedCount }] as unknown as R[] };
      }
      throw new Error(`unexpected SQL: ${query.sql}`);
    },
    streamQuery: async function* () {
      yield* [];
    },
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  return new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

function makeFixture(
  answer: { queued?: number; matchedCount?: number } = {},
  overWebhooks?: HttpDeps['bankFeedWebhooks'],
) {
  const seen: Seen[] = [];
  const db = dbOf(seen, { queued: answer.queued ?? 1, matchedCount: answer.matchedCount ?? 1 });
  const runtime = {
    installed: (name: string) => name === 'kernel' || name === 'finance',
    modules: () => ['kernel', 'finance'],
    orgless: async (fn: (d: Kysely<unknown>) => Promise<unknown>) => fn(db),
  } as unknown as Runtime;
  const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' });
  const bankFeedWebhooks =
    overWebhooks ?? Object.fromEntries(Object.entries(bankFeedProviders({ sandbox: true, sandboxWebhookSecret: WEBHOOK_SECRET })).filter(([, p]) => p.verifyWebhook));
  const http = createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate: (async () => {
      throw new Error('bank feed webhook must not authenticate a user');
    }) as never,
    pool: {} as pg.Pool,
    aiEnabled: false,
    bankFeedWebhooks,
  });
  return { http, runtime, seen, bankFeedWebhooks };
}

const logged: Array<{ level: string; text: string }> = [];
beforeEach(() => {
  logged.length = 0;
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push({ level, text: args.map(String).join(' ') }));
  }
});
afterEach(() => vi.restoreAllMocks());

describe('bank feed webhook raw bytes and fan-out cap (#2097)', () => {
  it('verifies non-ASCII UTF-8 body over exact raw bytes (returns 200 for zero-account provider and 401 on single-byte change)', async () => {
    const rawSecret = 'raw-utf8-provider-secret-0123456789';
    const nonAsciiAdapter: BankFeedProvider = {
      id: 'bank_sandbox',
      hosts: [],
      accounts: async () => [],
      pull: async () => ({ transactions: [], cursor: '', more: false }),
      verifyWebhook(request) {
        const expected = createHmac('sha256', rawSecret).update(request.body).digest();
        const givenHex = request.headers['x-signature'] ?? '';
        if (!/^[0-9a-f]{64}$/.test(givenHex) || !timingSafeEqual(expected, Buffer.from(givenHex, 'hex'))) {
          throw new BankFeedWebhookRejected('signature');
        }
        try {
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body));
        } catch {
          throw new BankFeedWebhookRejected('malformed');
        }
        return [];
      },
    };
    const { http } = makeFixture({}, { bank_sandbox: nonAsciiAdapter });
    const rawBody = Buffer.from(JSON.stringify({ accounts: [], note: 'Chuyển khoản Nguyễn Văn Á' }), 'utf8');
    const sig = createHmac('sha256', rawSecret).update(rawBody).digest('hex');

    const ok = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      body: new Uint8Array(rawBody),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ queued: 0 });

    // Modifying a single UTF-8 continuation byte must fail closed with 401.
    const modified = Uint8Array.from(rawBody);
    const utf8ByteIdx = modified.findIndex((b) => b >= 0x80);
    expect(utf8ByteIdx).toBeGreaterThan(-1);
    modified[utf8ByteIdx] = (modified[utf8ByteIdx] as number) ^ 0x01;
    const tampered = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sig },
      body: new Uint8Array(modified),
    });
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toEqual({ code: 'WEBHOOK_SIGNATURE' });
    expect(logged).toEqual([]);
  });

  it('accepts signed BOM-prefixed raw bytes and rejects unsigned BOM injection on sandbox HTTP route', async () => {
    const { http } = makeFixture({ queued: 1, matchedCount: 1 });
    const timestamp = Date.now();
    const payload = Buffer.from(JSON.stringify({ accounts: ['SBX-Nguyễn-01'] }), 'utf8');
    const sigNoBom = signSandboxWebhook(WEBHOOK_SECRET, timestamp, payload);

    // Valid non-ASCII body returns 202.
    const ok = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-timestamp': String(timestamp), 'x-signature': sigNoBom },
      body: new Uint8Array(payload),
    });
    expect(ok.status).toBe(202);

    // Prepending UTF-8 BOM without re-signing fails closed with 401 (never stripped by c.req.text()).
    const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]);
    const unsignedBom = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-timestamp': String(timestamp), 'x-signature': sigNoBom },
      body: new Uint8Array(bomPayload),
    });
    expect(unsignedBom.status).toBe(401);

    // Signing the exact BOM-prefixed bytes passes signature and decodes cleanly.
    const sigBom = signSandboxWebhook(WEBHOOK_SECRET, timestamp, bomPayload);
    const signedBom = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-timestamp': String(timestamp), 'x-signature': sigBom },
      body: new Uint8Array(bomPayload),
    });
    expect(signedBom.status).toBe(202);

    // Invalid UTF-8 bytes with valid signature fail closed with 400 and log nothing.
    const invalidUtf8 = Uint8Array.from([0x7b, 0xff, 0x7d]);
    const invalidRes = await http.request('/api/bank-feed/bank_sandbox/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-timestamp': String(timestamp),
        'x-signature': signSandboxWebhook(WEBHOOK_SECRET, timestamp, invalidUtf8),
      },
      body: new Uint8Array(invalidUtf8),
    });
    expect(invalidRes.status).toBe(400);
    expect(logged).toEqual([]);
  });

  it('caps fan-out at MAX_BANK_FEED_WEBHOOK_FANOUT and logs structured console.warn without PII', async () => {
    const provider = bankFeedProviders({ sandbox: true, sandboxWebhookSecret: WEBHOOK_SECRET }).bank_sandbox as BankFeedProvider;
    const timestamp = Date.now();
    const secretAccount = 'SBX-SECRET-ACCOUNT-999';
    const rawBody = Buffer.from(JSON.stringify({ accounts: [secretAccount] }), 'utf8');
    const sig = signSandboxWebhook(WEBHOOK_SECRET, timestamp, rawBody);

    // At or below cap: no warning emitted.
    const under = makeFixture({ queued: 1, matchedCount: MAX_BANK_FEED_WEBHOOK_FANOUT });
    const underOutcome = await acceptBankFeedWebhook(
      under.runtime,
      provider,
      { headers: { 'x-request-timestamp': String(timestamp), 'x-signature': sig }, body: rawBody },
      timestamp,
    );
    expect(underOutcome).toEqual({ status: 202, queued: 1 });
    expect(under.seen[0]?.parameters).toEqual(['bank_sandbox', [secretAccount], MAX_BANK_FEED_WEBHOOK_FANOUT]);
    expect(logged).toEqual([]);

    // Above cap: emits structured warning with ONLY provider, matchedCount, and cap.
    const over = makeFixture({ queued: MAX_BANK_FEED_WEBHOOK_FANOUT, matchedCount: MAX_BANK_FEED_WEBHOOK_FANOUT + 5 });
    const overOutcome = await acceptBankFeedWebhook(
      over.runtime,
      provider,
      { headers: { 'x-request-timestamp': String(timestamp), 'x-signature': sig }, body: rawBody },
      timestamp,
    );
    expect(overOutcome).toEqual({ status: 202, queued: MAX_BANK_FEED_WEBHOOK_FANOUT });
    expect(over.seen[0]?.parameters).toEqual(['bank_sandbox', [secretAccount], MAX_BANK_FEED_WEBHOOK_FANOUT]);

    const warns = logged.filter((entry) => entry.level === 'warn');
    expect(warns).toHaveLength(1);
    const warnLine = warns[0]!.text;
    expect(warnLine).toContain('bank_sandbox');
    expect(warnLine).toContain(`"matchedCount":${MAX_BANK_FEED_WEBHOOK_FANOUT + 5}`);
    expect(warnLine).toContain(`"cap":${MAX_BANK_FEED_WEBHOOK_FANOUT}`);
    for (const sensitive of [secretAccount, sig, WEBHOOK_SECRET, 'accounts']) {
      expect(warnLine).not.toContain(sensitive);
    }
  });
});
