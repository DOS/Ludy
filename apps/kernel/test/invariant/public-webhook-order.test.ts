// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #4092): public webhook and callback routes must enforce pre-body auth and rate-limit
// guards before bodyLimit reads chunked streams, close connections on pre-body and rate-limit refusals, and keep
// refusal-only webhook limiters from dropping validly signed notices after forged bursts from the same client IP.
// Keep this directory self-contained: no imports from outside test/invariant/ besides app/package code under test.
import { createHash, createHmac } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { BankFeedWebhookRejected, type BankFeedProvider } from '@ludy/bank-feed';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { WebhookRejected, type MailProvider } from '@ludy/mail';
import { ADS_DELETION_PATH } from '../../src/ads-deletion.ts';
import { loadConfig } from '../../src/config.ts';
import { FACEBOOK_SIGNATURE_HEADER, FACEBOOK_WEBHOOK_PATH } from '../../src/facebook-webhook.ts';
import { createHttpApp, type HttpDeps } from '../../src/http.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import { WHATSAPP_SIGNATURE_HEADER, WHATSAPP_WEBHOOK_PATH } from '../../src/whatsapp-webhook.ts';
import {
  SOCIAL_LISTENING_DELIVERY_HEADER,
  SOCIAL_LISTENING_SIGNATURE_HEADER,
  SOCIAL_LISTENING_TIMESTAMP_HEADER,
} from '../../src/social-listening-webhook.ts';
import { ZALO_SIGNATURE_HEADER, ZALO_WEBHOOK_PATH } from '../../src/zalo-webhook.ts';
import { ZOOM_SIGNATURE_HEADER, ZOOM_TIMESTAMP_HEADER, ZOOM_WEBHOOK_PATH } from '../../src/zoom-webhook.ts';

const CLIENT_IP = '198.51.100.10';
const INBOUND_SECRET = 'i'.repeat(32);
const MISA_CLIENT_ID = 'misa-client-id-0001';
const ZALO_APP_ID = '1234567890';
const ZALO_SECRET = 'z'.repeat(32);
const ZOOM_SECRET = 'k'.repeat(32);
const META_SECRET = 'm'.repeat(32);
const META_VERIFY_TOKEN = 'v'.repeat(24);
const WA_SECRET = 'w'.repeat(32);
const WA_VERIFY_TOKEN = 't'.repeat(24);
const FIXED_NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const ZOOM_TIMESTAMP = String(Math.floor(FIXED_NOW_MS / 1000));

function chunkedStream(): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  let count = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      count += 1;
      controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      if (count > 3) controller.close();
    },
  });
  return { body, pulled: () => count };
}

function buildApp(over: Partial<HttpDeps> = {}) {
  const runtime = {
    installed: (name: string) => name === 'kernel' || name === 'finance' || name === 'ads' || name === 'meetings',
    modules: () => ['kernel', 'finance', 'ads', 'meetings'],
    orgless: async () => {
      throw new Error('public-webhook-order invariant test must not hit the database');
    },
  } as unknown as Runtime;
  const config = loadConfig({
    DATABASE_URL: 'postgres://localhost/x',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    AUTH_ISSUER: 'ludy-auth',
    WEB_DIST: '/nonexistent',
    INBOUND_DOMAIN: 'in.test',
    INBOUND_SECRET,
    TRUSTED_PROXY_HOPS: '1',
  });
  const mailer: MailProvider = {
    name: 'ses',
    enabled: true,
    sendRetrySafety: 'never',
    send: async () => ({ status: 'accepted' }),
    parseWebhook: async () => {
      throw new WebhookRejected('signature');
    },
  };
  const bankFeedProvider = {
    id: 'fake',
    verifyWebhook: () => {
      throw new BankFeedWebhookRejected('malformed');
    },
    hookTimestampFresh: () => true,
  } as unknown as BankFeedProvider;

  return createHttpApp({
    config,
    runtime,
    store: {} as BlobStore,
    authenticate: (async () => {
      throw new Error('public webhooks must not call authenticate');
    }) as never,
    pool: {} as pg.Pool,
    aiEnabled: false,
    mailer,
    mailWebhookLimit: new RateLimiter({ perMinute: 1 }),
    bankFeedWebhooks: { fake: bankFeedProvider },
    bankFeedWebhookLimit: new RateLimiter({ perMinute: 1 }),
    bankFeedHooks: { fake: bankFeedProvider },
    bankFeedHookLimit: new RateLimiter({ perMinute: 1 }),
    misaAmisCallback: { clientId: MISA_CLIENT_ID },
    misaAmisCallbackLimit: new RateLimiter({ perMinute: 1 }),
    misaAmisCallbackUnsignedLimit: new RateLimiter({ perMinute: 100 }),
    zaloWebhook: { appId: ZALO_APP_ID, oaSecretKey: ZALO_SECRET, now: () => FIXED_NOW_MS },
    zaloWebhookLimit: new RateLimiter({ perMinute: 1 }),
    zoomWebhook: { secretToken: ZOOM_SECRET, now: () => FIXED_NOW_MS },
    zoomWebhookLimit: new RateLimiter({ perMinute: 1 }),
    facebookWebhook: { appSecret: META_SECRET, verifyToken: META_VERIFY_TOKEN, now: () => FIXED_NOW_MS },
    facebookWebhookLimit: new RateLimiter({ perMinute: 1 }),
    whatsappWebhook: { appSecret: WA_SECRET, verifyToken: WA_VERIFY_TOKEN, now: () => FIXED_NOW_MS },
    whatsappWebhookLimit: new RateLimiter({ perMinute: 1 }),
    adsDeletion: { appSecret: META_SECRET },
    adsDeletionLimit: new RateLimiter({ perMinute: 1 }),
    ...over,
  });
}

describe('public webhook middleware ordering and connection close invariants (#4092)', () => {
  it('refuses unauthenticated chunked POST /api/inbound/email before bodyLimit with 401 and connection: close', async () => {
    const http = buildApp();
    const { body, pulled } = chunkedStream();
    const res = await http.request('/api/inbound/email', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, authorization: 'Bearer wrong-secret' },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(401);
    expect(res.headers.get('connection')).toBe('close');
    expect(await res.json()).toEqual({ code: 'UNAUTHENTICATED' });
    expect(pulled()).toBeLessThanOrEqual(1);
  });

  it('refuses rate-limited chunked POST /api/ads/meta/data-deletion before bodyLimit with 429 and connection: close', async () => {
    const http = buildApp();
    const first = await http.request(ADS_DELETION_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(first.status).toBe(400);

    const { body, pulled } = chunkedStream();
    const limited = await http.request(ADS_DELETION_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/x-www-form-urlencoded' },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('connection')).toBe('close');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(pulled()).toBeLessThanOrEqual(1);

    const limitedGet = await http.request(`${ADS_DELETION_PATH}?code=${'a'.repeat(32)}`, {
      headers: { 'x-forwarded-for': CLIENT_IP },
    });
    expect(limitedGet.status).toBe(429);
    expect(limitedGet.headers.get('connection')).toBe('close');
  });

  it('sets connection: close and stops chunked reads on pre-body 404, 429, and 503 refusals', async () => {
    const http = buildApp();

    // 1. Unknown mail provider (404) before rate limiting and bodyLimit.
    const mailUnknownStream = chunkedStream();
    const mailUnknown = await http.request('/webhooks/mail/resend', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: mailUnknownStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(mailUnknown.status).toBe(404);
    expect(mailUnknown.headers.get('connection')).toBe('close');
    expect(await mailUnknown.json()).toEqual({ code: 'NOT_FOUND' });
    expect(mailUnknownStream.pulled()).toBeLessThanOrEqual(1);

    // Known mail provider: spend 1 token, then chunked request gets 429 + connection: close.
    expect((await http.request('/webhooks/mail/ses', { method: 'POST', headers: { 'x-forwarded-for': CLIENT_IP }, body: '{}' })).status).toBe(401);
    const mailLimitedStream = chunkedStream();
    const mailLimited = await http.request('/webhooks/mail/ses', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: mailLimitedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(mailLimited.status).toBe(429);
    expect(mailLimited.headers.get('connection')).toBe('close');
    expect(mailLimitedStream.pulled()).toBeLessThanOrEqual(1);

    // 2. Unknown bank-feed provider (404) and limited known bank-feed provider (429).
    const bankUnknownStream = chunkedStream();
    const bankUnknown = await http.request('/api/bank-feed/nobody/webhook', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: bankUnknownStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(bankUnknown.status).toBe(404);
    expect(bankUnknown.headers.get('connection')).toBe('close');
    expect(await bankUnknown.json()).toEqual({ code: 'NOT_FOUND' });
    expect(bankUnknownStream.pulled()).toBeLessThanOrEqual(1);

    expect((await http.request('/api/bank-feed/fake/webhook', { method: 'POST', headers: { 'x-forwarded-for': CLIENT_IP }, body: 'x' })).status).toBe(400);
    const bankLimitedStream = chunkedStream();
    const bankLimited = await http.request('/api/bank-feed/fake/webhook', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: bankLimitedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(bankLimited.status).toBe(429);
    expect(bankLimited.headers.get('connection')).toBe('close');
    expect(bankLimitedStream.pulled()).toBeLessThanOrEqual(1);

    // 3. Unknown bank-feed hook provider (404) and limited known bank-feed hook provider (429).
    const hookUnknownStream = chunkedStream();
    const hookUnknown = await http.request('/api/bank-feed/nobody/webhook/bad-key', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: hookUnknownStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(hookUnknown.status).toBe(404);
    expect(hookUnknown.headers.get('connection')).toBe('close');
    expect(await hookUnknown.json()).toEqual({ code: 'NOT_FOUND' });
    expect(hookUnknownStream.pulled()).toBeLessThanOrEqual(1);

    expect((await http.request('/api/bank-feed/fake/webhook/bad-key', { method: 'POST', headers: { 'x-forwarded-for': CLIENT_IP }, body: 'x' })).status).toBe(404);
    const hookLimitedStream = chunkedStream();
    const hookLimited = await http.request('/api/bank-feed/fake/webhook/bad-key', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: hookLimitedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(hookLimited.status).toBe(429);
    expect(hookLimited.headers.get('connection')).toBe('close');
    expect(hookLimitedStream.pulled()).toBeLessThanOrEqual(1);

    // 4. MISA AMIS callback per-IP 429 before bodyLimit.
    expect((await http.request('/api/webhooks/misa-amis', { method: 'POST', headers: { 'x-forwarded-for': CLIENT_IP }, body: 'not-json' })).status).toBe(400);
    const misaLimitedStream = chunkedStream();
    const misaLimited = await http.request('/api/webhooks/misa-amis', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: misaLimitedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(misaLimited.status).toBe(429);
    expect(misaLimited.headers.get('connection')).toBe('close');
    expect(misaLimitedStream.pulled()).toBeLessThanOrEqual(1);

    // 5. MISA AMIS callback global unsigned overload shed (503) before bodyLimit.
    const shedApp = buildApp({
      misaAmisCallbackLimit: new RateLimiter({ perMinute: 100 }),
      misaAmisCallbackUnsignedLimit: new RateLimiter({ perMinute: 1 }),
    });
    expect((await shedApp.request('/api/webhooks/misa-amis', { method: 'POST', headers: { 'x-forwarded-for': CLIENT_IP }, body: 'not-json' })).status).toBe(400);
    const misaShedStream = chunkedStream();
    const misaShed = await shedApp.request('/api/webhooks/misa-amis', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: misaShedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(misaShed.status).toBe(503);
    expect(misaShed.headers.get('connection')).toBe('close');
    expect(await misaShed.json()).toEqual({ code: 'CALLBACK_UNAVAILABLE' });
    expect(misaShedStream.pulled()).toBeLessThanOrEqual(1);
  });

  it('closes connections on 429 for forged bursts on Zalo, Zoom, Facebook, and WhatsApp without dropping validly signed notices from the same IP', async () => {
    const http = buildApp();

    // Zalo: exhaust per-IP refusal bucket, verify 429 + connection: close, then verify valid signed notice returns 200.
    const zaloForged1 = await http.request(ZALO_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZALO_SIGNATURE_HEADER]: 'mac=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(zaloForged1.status).toBe(401);
    const zaloForged2 = await http.request(ZALO_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZALO_SIGNATURE_HEADER]: 'mac=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(zaloForged2.status).toBe(429);
    expect(zaloForged2.headers.get('connection')).toBe('close');

    const zaloTimestamp = String(FIXED_NOW_MS);
    const zaloBody = JSON.stringify({ event_name: 'follow', timestamp: zaloTimestamp });
    const zaloMac = createHash('sha256')
      .update(ZALO_APP_ID + zaloBody + zaloTimestamp + ZALO_SECRET)
      .digest('hex');
    const zaloValid = await http.request(ZALO_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZALO_SIGNATURE_HEADER]: `mac=${zaloMac}` },
      body: zaloBody,
    });
    expect(zaloValid.status).toBe(200);
    expect(await zaloValid.json()).toEqual({ ok: true });

    // Zoom: exhaust per-IP refusal bucket, verify 429 + connection: close, then verify valid signed notice returns 200.
    const zoomForged1 = await http.request(ZOOM_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZOOM_SIGNATURE_HEADER]: 'v0=00', [ZOOM_TIMESTAMP_HEADER]: ZOOM_TIMESTAMP },
      body: '{}',
    });
    expect(zoomForged1.status).toBe(401);
    const zoomForged2 = await http.request(ZOOM_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZOOM_SIGNATURE_HEADER]: 'v0=00', [ZOOM_TIMESTAMP_HEADER]: ZOOM_TIMESTAMP },
      body: '{}',
    });
    expect(zoomForged2.status).toBe(429);
    expect(zoomForged2.headers.get('connection')).toBe('close');

    const zoomBody = JSON.stringify({ event: 'meeting.ended', payload: {} });
    const zoomSig = `v0=${createHmac('sha256', ZOOM_SECRET).update(`v0:${ZOOM_TIMESTAMP}:${zoomBody}`).digest('hex')}`;
    const zoomValid = await http.request(ZOOM_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [ZOOM_SIGNATURE_HEADER]: zoomSig, [ZOOM_TIMESTAMP_HEADER]: ZOOM_TIMESTAMP },
      body: zoomBody,
    });
    expect(zoomValid.status).toBe(200);
    expect(await zoomValid.json()).toEqual({ ok: true });

    // Facebook: exhaust per-IP refusal bucket, verify 429 + connection: close on POST and GET, then verify valid POST and GET still return 200.
    const fbForged1 = await http.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(fbForged1.status).toBe(401);
    const fbForged2 = await http.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(fbForged2.status).toBe(429);
    expect(fbForged2.headers.get('connection')).toBe('close');

    const fbForgedGet = await http.request(`${FACEBOOK_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch`, {
      headers: { 'x-forwarded-for': CLIENT_IP },
    });
    expect(fbForgedGet.status).toBe(429);
    expect(fbForgedGet.headers.get('connection')).toBe('close');

    const fbBody = JSON.stringify({ object: 'page', entry: [] });
    const fbSig = `sha256=${createHmac('sha256', META_SECRET).update(fbBody).digest('hex')}`;
    const fbValid = await http.request(FACEBOOK_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [FACEBOOK_SIGNATURE_HEADER]: fbSig },
      body: fbBody,
    });
    expect(fbValid.status).toBe(200);
    expect(await fbValid.json()).toEqual({ ok: true });

    const fbValidGet = await http.request(`${FACEBOOK_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=${META_VERIFY_TOKEN}&hub.challenge=ok-fb`, {
      headers: { 'x-forwarded-for': CLIENT_IP },
    });
    expect(fbValidGet.status).toBe(200);
    expect(await fbValidGet.text()).toBe('ok-fb');

    // WhatsApp: exhaust per-IP refusal bucket, verify 429 + connection: close on POST and GET, then verify valid POST and GET still return 200.
    const waForged1 = await http.request(WHATSAPP_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [WHATSAPP_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(waForged1.status).toBe(401);
    const waForged2 = await http.request(WHATSAPP_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [WHATSAPP_SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) },
      body: '{}',
    });
    expect(waForged2.status).toBe(429);
    expect(waForged2.headers.get('connection')).toBe('close');

    const waForgedGet = await http.request(`${WHATSAPP_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch`, {
      headers: { 'x-forwarded-for': CLIENT_IP },
    });
    expect(waForgedGet.status).toBe(429);
    expect(waForgedGet.headers.get('connection')).toBe('close');

    const waBody = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const waSig = `sha256=${createHmac('sha256', WA_SECRET).update(waBody).digest('hex')}`;
    const waValid = await http.request(WHATSAPP_WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json', [WHATSAPP_SIGNATURE_HEADER]: waSig },
      body: waBody,
    });
    expect(waValid.status).toBe(200);
    expect(await waValid.json()).toEqual({ ok: true });

    const waValidGet = await http.request(`${WHATSAPP_WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=${WA_VERIFY_TOKEN}&hub.challenge=ok-wa`, {
      headers: { 'x-forwarded-for': CLIENT_IP },
    });
    expect(waValidGet.status).toBe(200);
    expect(await waValidGet.text()).toBe('ok-wa');
  });

  it('refuses invalid hookKey, missing/stale signature headers, and rate-limited chunked POST /api/social/listening/webhook/:hookKey before bodyLimit with connection: close (#9894)', async () => {
    const socialRuntime = {
      installed: (name: string) => name === 'kernel' || name === 'social',
      modules: () => ['kernel', 'social'],
      orgless: async () => {
        throw new Error('public-webhook-order invariant test must not hit the database');
      },
    } as unknown as Runtime;
    const http = buildApp({
      runtime: socialRuntime,
      broker: { id: 'k1-test' } as never,
      socialListeningWebhookLimits: { address: new RateLimiter({ perMinute: 1 }) },
      socialListeningNow: () => FIXED_NOW_MS,
    });
    const validHookKey = 'a'.repeat(32);

    // 1. Invalid hookKey syntax -> 404 + connection: close before rate limiter and bodyLimit.
    const badKeyStream = chunkedStream();
    const badKey = await http.request('/api/social/listening/webhook/bad-key', {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: badKeyStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(badKey.status).toBe(404);
    expect(badKey.headers.get('connection')).toBe('close');
    expect(badKeyStream.pulled()).toBeLessThanOrEqual(1);

    // 2. Valid hookKey syntax with missing signature headers -> 401 + connection: close before bodyLimit (consumes 1 IP token).
    const badHeadersStream = chunkedStream();
    const badHeaders = await http.request(`/api/social/listening/webhook/${validHookKey}`, {
      method: 'POST',
      headers: { 'x-forwarded-for': CLIENT_IP, 'content-type': 'application/json' },
      body: badHeadersStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(badHeaders.status).toBe(401);
    expect(badHeaders.headers.get('connection')).toBe('close');
    expect(badHeadersStream.pulled()).toBeLessThanOrEqual(1);

    // 3. Second request from same IP hits per-IP limiter -> 429 + retry-after + connection: close before bodyLimit.
    const limitedStream = chunkedStream();
    const limited = await http.request(`/api/social/listening/webhook/${validHookKey}`, {
      method: 'POST',
      headers: {
        'x-forwarded-for': CLIENT_IP,
        'content-type': 'application/json',
        [SOCIAL_LISTENING_SIGNATURE_HEADER]: `sha256=${'0'.repeat(64)}`,
        [SOCIAL_LISTENING_TIMESTAMP_HEADER]: String(Math.floor(FIXED_NOW_MS / 1000)),
        [SOCIAL_LISTENING_DELIVERY_HEADER]: 'del-1',
      },
      body: limitedStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('connection')).toBe('close');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(limitedStream.pulled()).toBeLessThanOrEqual(1);

    // 4. Stale timestamp from a fresh IP -> 401 + connection: close before bodyLimit.
    const staleStream = chunkedStream();
    const stale = await http.request(`/api/social/listening/webhook/${validHookKey}`, {
      method: 'POST',
      headers: {
        'x-forwarded-for': '198.51.100.11',
        'content-type': 'application/json',
        [SOCIAL_LISTENING_SIGNATURE_HEADER]: `sha256=${'0'.repeat(64)}`,
        [SOCIAL_LISTENING_TIMESTAMP_HEADER]: String(Math.floor(FIXED_NOW_MS / 1000) - 600),
        [SOCIAL_LISTENING_DELIVERY_HEADER]: 'del-stale',
      },
      body: staleStream.body,
      duplex: 'half',
    } as RequestInit);
    expect(stale.status).toBe(401);
    expect(stale.headers.get('connection')).toBe('close');
    expect(staleStream.pulled()).toBeLessThanOrEqual(1);
  });
});
