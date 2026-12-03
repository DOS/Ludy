// SPDX-License-Identifier: AGPL-3.0-only
// The Zoom webhook's doorbell for the meeting bot (L4b slice 1, #6079, ADR-0052): Realtime Media Streams notices through the real HTTP app, without a database. Off (MEETINGS_BOT_ZOOM_RTMS not true), they are
// answered like any event the route has no use for. On, a verified, fresh and not repeated one reaches the handler once, and a forged, stale, malformed or replayed one never does. Nothing is stored (the fake
// runtime records every statement: none), no media is read and no address of a notice is called.
import { createHmac } from 'node:crypto';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { ZOOM_REPLAY_WINDOW_MS, ZOOM_WEBHOOK_PATH, ZoomReplayCache, type ZoomRtmsNotice } from '../src/zoom-webhook.ts';

const SECRET = 'zoom-secret-token-not-real-0001';
const NOW = Date.parse('2026-12-02T12:00:00Z');
const TS = String(Math.floor(NOW / 1000));
const sign = (text: string, timestamp = TS, secret = SECRET) => `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${text}`).digest('hex')}`;
const started = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ event: 'meeting.rtms_started', event_ts: 1764676800000, payload: { meeting_uuid: 'uuid-rtms-1', rtms_stream_id: 'stream-1', operator_id: 'op', server_urls: 'wss://rtms.example.invalid/never-called', ...over } });

function fakeRuntime() {
  const calls: string[] = [];
  const db = new Kysely<unknown>({
    dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() },
    log: (event) => {
      if (event.level === 'query') calls.push(event.query.sql);
    },
  });
  const runtime = { installed: (name: string) => ['kernel', 'meetings'].includes(name), modules: () => ['kernel', 'meetings'], orgless: async (fn: (d: Kysely<unknown>) => Promise<unknown>) => fn(db) } as unknown as Runtime;
  return { calls, runtime };
}
const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' });

function app(opts: { enabled?: boolean; handler?: (n: ZoomRtmsNotice) => void | Promise<void>; replays?: ZoomReplayCache } = {}) {
  const { calls, runtime } = fakeRuntime();
  const seen: ZoomRtmsNotice[] = [];
  const onRtms = opts.handler ?? ((n: ZoomRtmsNotice) => void seen.push(n));
  const http = createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate: (async () => {
      throw new Error('the webhook must not authenticate a user');
    }) as never,
    pool: {} as pg.Pool,
    aiEnabled: false,
    zoomWebhook: { secretToken: SECRET, now: () => NOW, rtmsEnabled: opts.enabled ?? true, onRtms },
    ...(opts.replays ? { zoomReplays: opts.replays } : {}),
  });
  const post = (text: string, headers: Record<string, string> = {}) => http.request(ZOOM_WEBHOOK_PATH, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text });
  const signed = (text: string, timestamp = TS, secret = SECRET) => post(text, { 'x-zm-signature': sign(text, timestamp, secret), 'x-zm-request-timestamp': timestamp });
  return { calls, seen, post, signed };
}
const bodyOf = async (response: Response) => (await response.json()) as Record<string, unknown>;

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')));
});
afterEach(() => vi.restoreAllMocks());

describe('the Zoom webhook doorbell for the meeting bot (#6079)', () => {
  it('hands a verified, fresh stream notice to the handler, stores nothing, and answers the same 200 as for any other event', async () => {
    const { signed, seen, calls } = app();
    const response = await signed(started());
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ ok: true });
    expect(seen).toEqual([{ kind: 'rtms', event: 'meeting.rtms_started', uuid: 'uuid-rtms-1', streamId: 'stream-1', eventTs: '1764676800000' }]);
    // No database statement ran, and the stream's address is in nothing that was handed on or logged.
    expect(calls).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain('never-called');
    expect(logs.join('\n')).not.toMatch(/never-called|uuid-rtms-1/);
    // The answer of a notice the route has no use for is the same.
    expect(await bodyOf(await signed(JSON.stringify({ event: 'meeting.ended', payload: {} })))).toEqual({ ok: true });
  });

  it('is off by default: with the flag off the same signed notice gets the same answer and reaches nothing', async () => {
    const { signed, seen, calls } = app({ enabled: false });
    const response = await signed(started());
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ ok: true });
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses an unsigned notice with the flag off exactly as with it on, and reaches nothing', async () => {
    for (const enabled of [false, true]) {
      const { post, seen, calls } = app({ enabled });
      const response = await post(started());
      expect(response.status).toBe(401);
      expect(await bodyOf(response)).toEqual({ code: 'WEBHOOK_SIGNATURE' });
      expect(seen).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it('answers 200 and remembers the notice when the handler throws, logging one fixed line with nothing of the notice or the error', async () => {
    let calls = 0;
    const { signed } = app({
      handler: () => {
        calls += 1;
        throw new Error('boom wss://rtms.example.invalid/never-called uuid-rtms-1');
      },
    });
    const first = await signed(started());
    expect(first.status).toBe(200);
    expect(await bodyOf(first)).toEqual({ ok: true });
    // Zoom's retry of the same notice is answered from the replay cache, so a handler that always fails is not called again.
    expect((await signed(started())).status).toBe(200);
    expect(calls).toBe(1);
    expect(logs).toEqual(['zoom rtms handler failed']);
  });

  it('refuses a forged, stale or malformed one with the one answer of the route, and reaches nothing', async () => {
    const { post, signed, seen, calls } = app();
    const text = started();
    const refusals = [
      await post(text),
      await post(text, { 'x-zm-signature': 'v0=' + '0'.repeat(64), 'x-zm-request-timestamp': TS }),
      await signed(text, TS, 'zoom-secret-token-wrong-not-real-9'),
      // Stale and from the future, outside the five minutes.
      await signed(text, String(Number(TS) - 6 * 60)),
      await signed(text, String(Number(TS) + 6 * 60)),
      // A body Zoom signed that is no notice.
      await signed('not json'),
    ];
    expect(refusals.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 400]);
    for (const refused of refusals.slice(0, 5)) expect(await bodyOf(refused)).toEqual({ code: 'WEBHOOK_SIGNATURE' });
    expect(seen).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('answers a replay of a signed notice without calling the handler again, and a later instance or event is its own notice', async () => {
    const { signed, seen } = app();
    const first = await signed(started());
    const again = await signed(started());
    expect(await bodyOf(again)).toEqual(await bodyOf(first));
    expect(seen).toHaveLength(1);
    await signed(started({ meeting_uuid: 'uuid-rtms-2' }));
    await signed(JSON.stringify({ event: 'meeting.rtms_stopped', event_ts: 1764676860000, payload: { meeting_uuid: 'uuid-rtms-1', rtms_stream_id: 'stream-1' } }));
    expect(seen.map((n) => [n.event, n.uuid])).toEqual([
      ['meeting.rtms_started', 'uuid-rtms-1'],
      ['meeting.rtms_started', 'uuid-rtms-2'],
      ['meeting.rtms_stopped', 'uuid-rtms-1'],
    ]);
  });

  it('forgets a replay after its window, and a notice with no meeting id or event time is answered and dropped', async () => {
    let clock = NOW;
    const replays = new ZoomReplayCache(() => clock);
    const { signed, seen } = app({ replays });
    await signed(started());
    await signed(started());
    expect(seen).toHaveLength(1);
    clock += ZOOM_REPLAY_WINDOW_MS + 1;
    await signed(started());
    expect(seen).toHaveLength(2);
    // No meeting id, or no event time: nothing to guard a replay with, so nothing is handed on, and the answer is the same.
    const before = seen.length;
    expect(await bodyOf(await signed(started({ meeting_uuid: undefined })))).toEqual({ ok: true });
    expect(await bodyOf(await signed(JSON.stringify({ event: 'meeting.rtms_started', payload: { meeting_uuid: 'uuid-x' } })))).toEqual({ ok: true });
    expect(seen).toHaveLength(before);
  });
});
