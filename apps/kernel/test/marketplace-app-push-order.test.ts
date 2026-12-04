// SPDX-License-Identifier: AGPL-3.0-only
// The app-level marketplace push route (#5491, slice 4; hardened in #5550) in its order: the adapter, the route's OWN per-address limit, the 16 KB cap, the signature, and only then the seller's and the provider's budgets.
// What this file holds that the database test cannot show cheaply: the per-address limit is the app route's own (neither route spends the other's), a limited address is answered without reading its chunked body, a body over
// the cap is dropped before any database call even when it is genuinely signed, and the budgets are charged by VERIFIED pushes alone (junk spends nothing the platform's pushes use; the seller is charged before the provider).
// Every answer is an EMPTY 200, never a 429. The runtime is a fake: `orgless` counts the database calls and does nothing else, so a call is a push that was accepted for storage.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import type { PartnerApp } from '../src/marketplace-partner-app.ts';
import { MAX_MARKETPLACE_PUSH_BYTES, acceptMarketplaceAppPush, acceptMarketplacePush } from '../src/marketplace-push-hook.ts';
import { marketplacePushSignature } from '../src/marketplace-push.ts';
import { RateLimiter } from '../src/rate-limit.ts';

const APP_KEY = '900001';
const APP_SECRET = 'deployment-only-lazada-secret';
const APP: PartnerApp = { publicField: 'appKey', publicId: APP_KEY, fill: { appKey: APP_KEY, appSecret: APP_SECRET } };
const SELLER = '1000100';
const PATH = '/api/marketplace/lazada/webhook';
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const KEY_PATH = `/api/marketplace/lazada/webhook/${KEY}`;

const enc = (text: string) => new TextEncoder().encode(text);
const sign = (body: string, secret = APP_SECRET) => marketplacePushSignature('lazada', { appKey: APP_KEY, key: secret }, enc(body));
const push = (n: number, seller = SELLER, over: Record<string, unknown> = {}) => JSON.stringify({ seller_id: seller, message_type: 0, timestamp: Date.now(), data: { n }, ...over });
// A genuinely signed push of exactly `bytes` bytes (ASCII, so characters are bytes).
function pushOfSize(bytes: number): string {
  const bare = JSON.stringify({ seller_id: SELLER, message_type: 0, timestamp: Date.now(), data: { pad: '' } });
  return JSON.stringify({ seller_id: SELLER, message_type: 0, timestamp: Date.now(), data: { pad: 'x'.repeat(bytes - bare.length) } });
}

interface Limits {
  limit?: RateLimiter;
  budget?: RateLimiter;
  appLimit?: RateLimiter;
  appBudget?: RateLimiter;
}

function fixture(limits: Limits = {}) {
  const calls = { orgless: 0 };
  const runtime = {
    installed: (name: string) => name === 'kernel' || name === 'finance',
    modules: () => ['kernel', 'finance'],
    // A call is a push that passed every check ahead of the database (the key route's lookup finds no hook and answers 404, the app route's put stores).
    orgless: async () => {
      calls.orgless += 1;
      return undefined;
    },
  } as unknown as Runtime;
  const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' });
  const http = createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate: (async () => {
      throw new Error('a push must not authenticate a user');
    }) as never,
    pool: {} as pg.Pool,
    aiEnabled: false,
    marketplacePush: { adapters: ['lazada'], apps: { lazada: APP }, ...limits },
  });
  // `null` sends no Authorization header at all (an omitted argument signs the body properly).
  const post = (body: string, authorization: string | null = sign(body), path = PATH) => http.request(path, { method: 'POST', headers: authorization === null ? {} : { authorization }, body });
  return { http, calls, post };
}

describe('the app-level marketplace push route: the per-address limit is its own, the cap comes before the signature', () => {
  it('limits an address on its own, without reading its chunked body, and answers an empty 200', async () => {
    const { http, calls, post } = fixture({ appLimit: new RateLimiter({ perMinute: 2 }) });
    expect((await post(push(1))).status).toBe(200);
    expect((await post(push(2))).status).toBe(200);
    expect(calls.orgless).toBe(2);
    // The third request of the address is over its limit: an empty 200, the database untouched, and a chunked body is not pulled whole.
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(enc('x'.repeat(1024)));
        if (pulled > 3) controller.close();
      },
    });
    const limited = await http.request(PATH, { method: 'POST', headers: { authorization: sign('x'), 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
    expect(limited.status).toBe(200);
    expect(await limited.text()).toBe('');
    expect(pulled).toBeLessThanOrEqual(1);
    expect((await post(push(3))).status).toBe(200);
    expect(calls.orgless).toBe(2);
  });

  it('does not share the limit with the key route: neither spends the other\'s tokens', async () => {
    // The key route's address limit is one a minute; the app route's is far above it. Spending the key route's token leaves the app route whole.
    const { calls, post, http } = fixture({ limit: new RateLimiter({ perMinute: 1 }), appLimit: new RateLimiter({ perMinute: 100 }) });
    const keyPost = () => http.request(KEY_PATH, { method: 'POST', headers: { authorization: 'a'.repeat(64) }, body: 'x' });
    expect((await keyPost()).status).toBe(404);
    expect(calls.orgless).toBe(1);
    expect((await keyPost()).status).toBe(200);
    expect(calls.orgless).toBe(1);
    for (let n = 1; n <= 5; n++) expect((await post(push(n))).status).toBe(200);
    expect(calls.orgless).toBe(6);
    // And the other way: the app route's one token spent leaves the key route's own limit untouched.
    const other = fixture({ limit: new RateLimiter({ perMinute: 100 }), appLimit: new RateLimiter({ perMinute: 1 }) });
    expect((await other.post(push(1))).status).toBe(200);
    expect((await other.post(push(2))).status).toBe(200);
    expect(other.calls.orgless).toBe(1);
    const reached = await other.http.request(KEY_PATH, { method: 'POST', headers: { authorization: 'a'.repeat(64) }, body: 'x' });
    expect(reached.status).toBe(404);
    expect(other.calls.orgless).toBe(2);
  });

  it('drops a body over the 16 KB cap before any signature work or database call, even a genuinely signed one, and takes one exactly at the cap', async () => {
    const { calls, post, http } = fixture();
    const over = pushOfSize(MAX_MARKETPLACE_PUSH_BYTES + 1);
    expect(over.length).toBe(MAX_MARKETPLACE_PUSH_BYTES + 1);
    const refused = await post(over);
    expect(refused.status).toBe(200);
    expect(await refused.text()).toBe('');
    expect(calls.orgless).toBe(0);
    // The ROUTE's own cap (acceptMarketplaceAppPush would refuse the body too, but only after the whole of it was read): a chunked body of 4 MB (no Content-Length) is cut off at the cap, not read whole. A handler that
    // read it all would pull every one of the 4096 chunks; the cap stops the read after about sixteen.
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 4096) controller.close();
        else controller.enqueue(enc('x'.repeat(1024)));
      },
    });
    const chunked = await http.request(PATH, { method: 'POST', headers: { authorization: sign(over), 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
    expect(chunked.status).toBe(200);
    expect(await chunked.text()).toBe('');
    expect(pulled).toBeLessThan(64);
    expect(calls.orgless).toBe(0);
    // A push of exactly the cap is a push: it is verified and stored.
    const exact = pushOfSize(MAX_MARKETPLACE_PUSH_BYTES);
    expect(exact.length).toBe(MAX_MARKETPLACE_PUSH_BYTES);
    expect((await post(exact)).status).toBe(200);
    expect(calls.orgless).toBe(1);
  });
});

describe('the app-level marketplace push route: the budgets are charged by verified pushes only', () => {
  it('gives a seller\'s token back when the provider budget then drops its push, and takes nothing from either for a forged one', async () => {
    const calls = { orgless: 0 };
    const runtime = {
      orgless: async () => {
        calls.orgless += 1;
        return undefined;
      },
    } as unknown as Runtime;
    const taken: string[] = [];
    const refunded: string[] = [];
    const seller = {
      take: (key: string) => {
        taken.push(key);
        return { allowed: true, retryAfterSeconds: 0 };
      },
      refund: (key: string) => void refunded.push(key),
    };
    const providerTaken: string[] = [];
    const provider = {
      take: (key: string) => {
        providerTaken.push(key);
        return { allowed: false, retryAfterSeconds: 1 };
      },
    };
    const good = push(1);
    const verified = await acceptMarketplaceAppPush(runtime, 'lazada', APP, { authorization: sign(good), body: enc(good) }, { seller, provider }, 'http://localhost:8080');
    expect(verified).toEqual({ status: 200 });
    // The seller was charged first, the provider refused, so the seller's token went back; nothing was stored.
    expect(taken).toEqual([`lazada:${SELLER}`]);
    expect(providerTaken).toEqual(['lazada']);
    expect(refunded).toEqual([`lazada:${SELLER}`]);
    expect(calls.orgless).toBe(0);
    // A forged push touches neither budget.
    const forged = await acceptMarketplaceAppPush(runtime, 'lazada', APP, { authorization: sign(good, 'another-secret'), body: enc(good) }, { seller, provider }, 'http://localhost:8080');
    expect(forged).toEqual({ status: 200 });
    expect(taken).toHaveLength(1);
    expect(providerTaken).toHaveLength(1);
    expect(refunded).toHaveLength(1);
  });

  it('lets junk spend nothing of the provider budget the platform\'s genuine pushes use', async () => {
    const { calls, post } = fixture({ appBudget: new RateLimiter({ perMinute: 2 }) });
    const good = push(1);
    // Forged (another secret), signed over another body, no header, not a digest, not JSON, no seller: all answered with an empty 200 and none reaches the database or the provider budget.
    for (let i = 0; i < 6; i++) expect((await post(good, sign(good, `another-secret-${i}`))).status).toBe(200);
    expect((await post(good, sign(push(99)))).status).toBe(200);
    expect((await post(good, null)).status).toBe(200);
    expect((await post(good, 'not-a-signature')).status).toBe(200);
    // Genuinely signed but stale (three hours old): it never verifies as a push, so it spends nothing either.
    const stale = push(98, SELLER, { timestamp: Date.now() - 3 * 3_600_000 });
    expect((await post(stale)).status).toBe(200);
    expect((await post('not json at all')).status).toBe(200);
    expect((await post(JSON.stringify({ timestamp: Date.now(), data: {} }))).status).toBe(200);
    expect(calls.orgless).toBe(0);
    // The budget is whole: two genuine pushes are stored, the third is dropped (the budget is spent by verified pushes alone).
    expect((await post(push(2))).status).toBe(200);
    expect((await post(push(3))).status).toBe(200);
    expect(calls.orgless).toBe(2);
    expect((await post(push(4))).status).toBe(200);
    expect(calls.orgless).toBe(2);
    // Junk after the budget is spent changes nothing and is still an empty 200.
    expect((await post(good, sign(good, 'another-secret'))).status).toBe(200);
    expect(calls.orgless).toBe(2);
  });

  it('charges a seller\'s own budget before the provider\'s, so one noisy seller cannot spend the provider budget beyond its own', async () => {
    // Per seller one push a minute; for the whole app two.
    const { calls, post } = fixture({ budget: new RateLimiter({ perMinute: 1 }), appBudget: new RateLimiter({ perMinute: 2 }) });
    expect((await post(push(1, 'seller-a'))).status).toBe(200);
    expect(calls.orgless).toBe(1);
    // Seller A's burst is dropped at its own budget and takes nothing more of the app's.
    for (let n = 2; n <= 6; n++) expect((await post(push(n, 'seller-a'))).status).toBe(200);
    expect(calls.orgless).toBe(1);
    // So the app's second token is still there for another seller; the third seller finds it spent.
    expect((await post(push(7, 'seller-b'))).status).toBe(200);
    expect(calls.orgless).toBe(2);
    expect((await post(push(8, 'seller-c'))).status).toBe(200);
    expect(calls.orgless).toBe(2);
  });
});

describe('the key route: the signature cap holds on the lower-case form too (#5550 cleanup)', () => {
  it('drops, before any database call, a header within the cap as sent but longer once lower-cased, and lets a plain one of the same length through to the lookup', async () => {
    const calls = { orgless: 0 };
    const runtime = {
      orgless: async () => {
        calls.orgless += 1;
        return undefined;
      },
    } as unknown as Runtime;
    const budget = { take: () => ({ allowed: true, retryAfterSeconds: 1 }) };
    const body = enc(push(1));
    // U+0130 (capital I with a dot) lower-cases to TWO code points, so 200 of them are 200 as sent and 400 once lower-cased: over the 256 cap on the form that would be stored.
    const expanding = 'İ'.repeat(200);
    expect(expanding.length).toBe(200);
    expect(expanding.toLowerCase().length).toBe(400);
    expect(await acceptMarketplacePush(runtime, 'lazada', { key: KEY, authorization: expanding, body }, budget, 'http://localhost:8080')).toEqual({ status: 200 });
    expect(calls.orgless).toBe(0);
    // A plain header of the same length is not an expansion: it reaches the lookup (the fake finds no hook, so the answer is the bare 404).
    expect(await acceptMarketplacePush(runtime, 'lazada', { key: KEY, authorization: 'a'.repeat(200), body }, budget, 'http://localhost:8080')).toEqual({ status: 404 });
    expect(calls.orgless).toBe(1);
  });
});
