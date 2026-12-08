// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's two HTTP routes (L4b-3, #6081, ADR-0052) at the edge, with no database: both answer 404 while MEETINGS_BOT is off; with it on, every refusal is the same one 401 body (no bearer, a malformed
// bearer, a well-formed token nobody holds, a malformed or unknown grant, a body with the wrong keys), refusals are counted per client address and end in a 429, and a request whose credential has the wrong shape never reaches the database. The routes take no browser session: authenticate() is never called for them.
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { BOT_PIECES_IN_FLIGHT_PER_SESSION, isBotRefusal } from '../src/auth-bot.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';

const GRANT = 'g'.repeat(43);
const MEETING = '01900000-0000-7000-8000-0000000000c1';

// A database that answers every statement with no rows, or a fixed row when given.
function mockDb(rows: unknown[] = []): Kysely<unknown> {
  const connection: DatabaseConnection = {
    async executeQuery<R>(_query: CompiledQuery): Promise<QueryResult<R>> {
      return { rows: rows as R[] };
    },
    // oxlint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not supported');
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

function build(botOn: boolean, options: { rows?: unknown[]; entitlements?: readonly string[] } = {}) {
  const calls = { authenticate: 0, orgless: 0 };
  // The commands the runtime was asked to execute: a refused piece must leave this empty (a call would also fail the test, there is no command here).
  const executed: string[] = [];
  const config = loadConfig({
    DATABASE_URL: 'postgres://localhost/x',
    AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
    AUTH_ISSUER: 'crove-auth',
    ...(botOn
      ? {
          MEETINGS_BOT: 'on',
          MEETINGS_BOT_ZOOM_RTMS: 'on',
          ZOOM_OAUTH_CLIENT_ID: 'zoomtestclient01',
          ZOOM_OAUTH_CLIENT_SECRET: 'test-only-not-real',
          ZOOM_WEBHOOK_SECRET_TOKEN: 'zoom-secret-token-not-real-0001',
        }
      : {}),
  });
  // A runtime whose org-less database answers with the configured rows and counts the calls.
  const runtime = {
    installed: () => true,
    modules: () => ['kernel', 'meetings'],
    execute: async (command: string) => {
      executed.push(command);
      throw new Error('no command may run in this test');
    },
    orgless: async (fn: (db: unknown) => Promise<unknown>) => {
      calls.orgless += 1;
      return fn(mockDb(options.rows ?? []));
    },
  } as unknown as Runtime;
  const app = createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate: async () => {
      calls.authenticate += 1;
      throw new Error('the bot routes take no session');
    },
    pool: {} as pg.Pool,
    aiEnabled: false,
    ...(options.entitlements ? { billing: { entitlements: async () => options.entitlements! } } : {}),
  });
  const exchange = (body: unknown, headers: Record<string, string> = {}) =>
    app.request('/api/bot/exchange', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const chunk = (headers: Record<string, string> = {}, query = 'seq=0&lengthSeconds=15') => app.request(`/api/bot/chunk?${query}`, { method: 'POST', headers: { 'content-type': 'audio/webm', 'content-length': '3', ...headers }, body: 'abc' });
  return { calls, executed, exchange, chunk };
}

describe('what the bot route answers inside the transaction (#6081)', () => {
  it('maps a 401 and a 403 (a session that ended, a recorder who left, a disabled one, the facet itself) to the one refusal, and nothing else', () => {
    expect(isBotRefusal(new DomainError('UNAUTHENTICATED', 401, 'x'))).toBe(true);
    expect(isBotRefusal(new DomainError('FORBIDDEN', 403, 'Vai trò', { rule: 'bot_facet' }))).toBe(true);
    expect(isBotRefusal(new DomainError('USER_DISABLED', 403, 'x'))).toBe(true);
    expect(isBotRefusal(new DomainError('LIVE_CLOSED', 409, 'x'))).toBe(false);
    expect(isBotRefusal(new DomainError('BOT_NOTICE_PENDING', 409, 'x'))).toBe(false);
    expect(isBotRefusal(new DomainError('UPLOAD_BUSY', 503, 'x'))).toBe(false);
    expect(isBotRefusal(new Error('boom'))).toBe(false);
  });

  it('lets one piece of a session in flight and answers busy to a second, while another session is not held up', () => {
    expect(BOT_PIECES_IN_FLIGHT_PER_SESSION).toBe(1);
    const limiter = new ConcurrencyLimiter({ total: 8, perKey: BOT_PIECES_IN_FLIGHT_PER_SESSION });
    const first = limiter.tryAcquire('session-a');
    expect(first).not.toBeNull();
    expect(limiter.tryAcquire('session-a')).toBeNull();
    const other = limiter.tryAcquire('session-b');
    expect(other).not.toBeNull();
    first?.();
    expect(limiter.tryAcquire('session-a')).not.toBeNull();
    other?.();
  });
});

describe('the meeting bot routes at the edge (#6081)', () => {
  it('answer 404 while MEETINGS_BOT is off, and never ask for a session or the database', async () => {
    const { calls, exchange, chunk } = build(false);
    expect((await exchange({ grant: GRANT, meetingId: MEETING })).status).toBe(404);
    expect((await chunk({ authorization: `Bearer ${GRANT}` })).status).toBe(404);
    expect(calls).toEqual({ authenticate: 0, orgless: 0 });
  });

  it('answer the same 401 body for every refusal, and ask the database only for a well-formed credential', async () => {
    const { calls, exchange, chunk } = build(true);
    const answers = await Promise.all([
      chunk(),
      chunk({ authorization: 'Bearer short' }),
      chunk({ authorization: 'Basic abc' }),
      chunk({ authorization: `Bearer ${GRANT}` }),
      exchange('not json'),
      exchange({ grant: GRANT }),
      exchange({ grant: GRANT, meetingId: MEETING, extra: 1 }),
      exchange({ grant: 'short', meetingId: MEETING }),
      exchange({ grant: GRANT, meetingId: MEETING }),
    ]);
    const bodies = await Promise.all(answers.map(async (r) => [r.status, await r.text()] as const));
    for (const [status] of bodies) expect(status).toBe(401);
    expect(new Set(bodies.map(([, body]) => body)).size).toBe(1);
    expect(JSON.parse(bodies[0]?.[1] ?? '{}')).toEqual({ code: 'UNAUTHENTICATED', message: 'Không hợp lệ' });
    // Only a bearer of 43 characters and the two exchange bodies with the right two keys reached the database (the helper then refuses a short grant itself); the rest were refused on their shape.
    expect(calls.orgless).toBe(3);
    expect(calls.authenticate).toBe(0);
  });

  it('count refusals per client address and answer 429 with a retry time once the budget is spent', async () => {
    const { chunk } = build(true);
    let limited: Response | null = null;
    for (let i = 0; i < 40 && limited === null; i += 1) {
      const answer = await chunk();
      if (answer.status === 429) limited = answer;
      else expect(answer.status).toBe(401);
    }
    expect(limited).not.toBeNull();
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await limited?.json()).toMatchObject({ code: 'RATE_LIMITED' });
  });

  // #7106: a piece the recorder's confirmation does not cover is refused before the body is read, sealed or stored. The store of this app is `{}`: a call to it would be a 5xx, so a 409 is the proof.
  it('refuses with 409 before the body is read while the notice is not confirmed, and when the piece began before the confirmation', async () => {
    const session = {
      org_id: '01900000-0000-7000-8000-000000000001',
      session_id: '01900000-0000-7000-8000-0000000000b1',
      meeting_id: MEETING,
      recorder_user_id: '01900000-0000-7000-8000-0000000000aa',
    };
    const query = (ago: number) => `seq=0&lengthSeconds=15&startedAgoMs=${ago}`;
    const pending = await build(true, { rows: [{ ...session, notice_age_ms: null }] }).chunk({ authorization: `Bearer ${GRANT}` }, query(0));
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ code: 'BOT_NOTICE_PENDING' });
    // Confirmed ten seconds ago (bigint comes back as text): a piece that began a minute ago holds audio from before it.
    const before = await build(true, { rows: [{ ...session, notice_age_ms: '10000' }] }).chunk({ authorization: `Bearer ${GRANT}` }, query(60_000));
    expect(before.status).toBe(409);
    expect(await before.json()).toMatchObject({ code: 'BOT_PIECE_BEFORE_NOTICE' });
    // No number at all is no confirmation.
    const missing = await build(true, { rows: [session] }).chunk({ authorization: `Bearer ${GRANT}` }, query(0));
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ code: 'BOT_NOTICE_PENDING' });
  });

  // #7147: the notice gate at the edge reads `startedAgoMs` before the body (#7111). A value that is not a whole number of at most nine digits goes in as 0 there, and `takeLivePiece` then answers 400 before the
  // body is read, so the gate can neither be skipped nor fed a number it did not read. Pinned here so a later refactor cannot parse it after the body, or default it. The session is confirmed and the store of this
  // app is `{}`: a call to it would be a 5xx, so a 400 is the proof that the body was not read, sealed or stored; no chunk command runs either.
  it('answers 400 for a startedAgoMs that is not a whole number of at most nine digits, before the body is read and with no chunk command run', async () => {
    const session = {
      org_id: '01900000-0000-7000-8000-000000000001',
      session_id: '01900000-0000-7000-8000-0000000000b1',
      meeting_id: MEETING,
      recorder_user_id: '01900000-0000-7000-8000-0000000000aa',
      notice_age_ms: '10000',
    };
    const base = 'seq=0&lengthSeconds=15';
    const queries = [`${base}&startedAgoMs=abc`, `${base}&startedAgoMs=-1`, `${base}&startedAgoMs=1e3`, `${base}&startedAgoMs=`, base, `${base}&startedAgoMs=1234567890`];
    for (const query of queries) {
      const { chunk, executed } = build(true, { rows: [session] });
      const answer = await chunk({ authorization: `Bearer ${GRANT}` }, query);
      expect(answer.status, query).toBe(400);
      expect(await answer.json(), query).toMatchObject({ code: 'BAD_REQUEST' });
      expect(executed, query).toEqual([]);
    }
    // The same piece with a whole number is past the gate and the shape checks: it reaches the media key, which this app has none of (503), so the 400s above were about the claim alone.
    const { chunk, executed } = build(true, { rows: [session] });
    expect((await chunk({ authorization: `Bearer ${GRANT}` }, `${base}&startedAgoMs=100`)).status).toBe(503);
    expect(executed).toEqual([]);
  });

  it('answer the same 401 when the org is not entitled to meetings, even if SQL returned a session row', async () => {
    const row = {
      org_id: '01900000-0000-7000-8000-000000000001',
      session_id: '01900000-0000-7000-8000-0000000000b1',
      meeting_id: MEETING,
      recorder_user_id: '01900000-0000-7000-8000-0000000000aa',
      token_expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const { exchange, chunk } = build(true, { rows: [row], entitlements: [] });
    const ex = await exchange({ grant: GRANT, meetingId: MEETING });
    const ch = await chunk({ authorization: `Bearer ${GRANT}` });
    expect(ex.status).toBe(401);
    expect(ch.status).toBe(401);
    expect(await ex.json()).toEqual({ code: 'UNAUTHENTICATED', message: 'Không hợp lệ' });
    expect(await ch.json()).toEqual({ code: 'UNAUTHENTICATED', message: 'Không hợp lệ' });
  });
});
