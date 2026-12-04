// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant tests for optional Meta *_PREVIOUS signature verification cutover (#5969, #6020):
// when cut over (globally, per app, or via expired/malformed timed window), webhook HMAC and
// data deletion signed_request verification reject *_PREVIOUS signatures with 401 before touching replay caches or DB,
// while current-secret deletion requests keep queuing platformUserHash(previous, userId) for pre-rotation connections.
// Self-contained under test/invariant/: imports only package dependencies and the code under test.
import { createHmac } from 'node:crypto';
import { CompiledQuery, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type QueryResult } from 'kysely';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { platformUserHash } from '@ludy/ad-platform';
import type { Db } from '@ludy/db';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { ADS_DELETION_PATH } from '../../src/ads-deletion.ts';
import { loadConfig } from '../../src/config.ts';
import { acceptFacebookWebhook, FACEBOOK_SIGNATURE_HEADER, FACEBOOK_WEBHOOK_PATH } from '../../src/facebook-webhook.ts';
import { createHttpApp } from '../../src/http.ts';
import { acceptMetaDeletion } from '../../src/meta-deletion.ts';
import { acceptWhatsAppWebhook, WHATSAPP_SIGNATURE_HEADER, WHATSAPP_WEBHOOK_PATH } from '../../src/whatsapp-webhook.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' };

const PAGES_CUR = 'pages-current-secret-0123456789ab';
const PAGES_PREV = 'pages-previous-secret-0123456789a';
const IG_CUR = 'ig-current-secret-0123456789abcdef';
const IG_PREV = 'ig-previous-secret-0123456789abcde';
const THREADS_CUR = 'threads-current-secret-0123456789';
const THREADS_PREV = 'threads-previous-secret-012345678';
const WA_CUR = 'whatsapp-current-secret-012345678';
const WA_PREV = 'whatsapp-previous-secret-01234567';
const ADS_CUR = 'ads-current-secret-0123456789abcd';
const ADS_PREV = 'ads-previous-secret-0123456789abc';
const ADS_WRITE_CUR = 'ads-write-current-secret-01234567';
const ADS_WRITE_PREV = 'ads-write-previous-secret-0123456';
const VERIFY_TOKEN = 'verify-token-0123456789abcdef';

function signHub(body: Uint8Array, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function signDeletion(secret: string, userId = '7001', nowSec = Math.floor(Date.now() / 1000)): string {
  const encoded = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', issued_at: nowSec, user_id: userId })).toString('base64url');
  return new URLSearchParams({ signed_request: `${createHmac('sha256', secret).update(encoded).digest('base64url')}.${encoded}` }).toString();
}

function capturingDeletionRuntime() {
  const calls: Array<readonly unknown[]> = [];
  const connection: DatabaseConnection = {
    executeQuery: async <R>(query: CompiledQuery) => {
      calls.push(query.parameters);
      return { rows: [{ code: '0123456789abcdef0123456789abcdef', ads_ok: true, conv_ok: true }] } as QueryResult<R>;
    },
    streamQuery: () => {
      throw new Error('not used');
    },
  };
  const fakeDb = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => connection,
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Db;
  const runtime = {
    installed: () => true,
    modules: () => ['kernel', 'ads', 'social'],
    orgless: async <T>(fn: (db: Db) => Promise<T>) => fn(fakeDb),
  } as unknown as Runtime;
  return { runtime, calls };
}

describe('Meta webhook and deletion previous-secret signature cutover invariants (#5969)', () => {
  it('cuts over Facebook, Instagram, and Threads webhook HMAC verification when verifyPreviousSignatures is false', async () => {
    const never = {} as Runtime;
    const pageBody = new TextEncoder().encode(JSON.stringify({ object: 'page', entry: [] }));
    const igBody = new TextEncoder().encode(JSON.stringify({ object: 'instagram', entry: [] }));
    const threadsBody = new TextEncoder().encode(JSON.stringify({ object: 'threads', entry: [] }));
    const baseCfg = {
      appSecret: PAGES_CUR,
      appSecretPrevious: PAGES_PREV,
      instagramAppSecret: IG_CUR,
      instagramAppSecretPrevious: IG_PREV,
      threadsAppSecret: THREADS_CUR,
      threadsAppSecretPrevious: THREADS_PREV,
    };

    expect(await acceptFacebookWebhook(never, baseCfg, { signature: signHub(pageBody, PAGES_PREV), body: pageBody })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, baseCfg, { signature: signHub(igBody, IG_PREV), body: igBody })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, baseCfg, { signature: signHub(threadsBody, THREADS_PREV), body: threadsBody })).toEqual({ status: 200, parked: false });

    const cutOverCfg = { ...baseCfg, verifyPreviousSignatures: false };
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(pageBody, PAGES_PREV), body: pageBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(igBody, IG_PREV), body: igBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(threadsBody, THREADS_PREV), body: threadsBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(pageBody, PAGES_CUR), body: pageBody })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(igBody, IG_CUR), body: igBody })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, cutOverCfg, { signature: signHub(threadsBody, THREADS_CUR), body: threadsBody })).toEqual({ status: 200, parked: false });
  });

  it('cuts over WhatsApp webhook HMAC verification when verifyPreviousSignatures is false', async () => {
    const never = {} as Runtime;
    const waBody = new TextEncoder().encode(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));
    const baseCfg = { appSecret: WA_CUR, appSecretPrevious: WA_PREV };

    expect(await acceptWhatsAppWebhook(never, baseCfg, { signature: signHub(waBody, WA_PREV), body: waBody })).toEqual({ status: 200, parked: false });
    expect(await acceptWhatsAppWebhook(never, { ...baseCfg, verifyPreviousSignatures: false }, { signature: signHub(waBody, WA_PREV), body: waBody })).toEqual({
      status: 401,
      code: 'WEBHOOK_SIGNATURE',
    });
    expect(await acceptWhatsAppWebhook(never, { ...baseCfg, verifyPreviousSignatures: false }, { signature: signHub(waBody, WA_CUR), body: waBody })).toEqual({
      status: 200,
      parked: false,
    });
  });

  it('rejects *_PREVIOUS signed_request signatures after cutover while keeping platformUserHash(previous, userId) deletion lookup active', async () => {
    const { runtime, calls } = capturingDeletionRuntime();
    const apps = {
      ads: ADS_CUR,
      adsPrevious: ADS_PREV,
      adsWrite: ADS_WRITE_CUR,
      adsWritePrevious: ADS_WRITE_PREV,
      conversations: PAGES_CUR,
      conversationsPrevious: PAGES_PREV,
      instagram: IG_CUR,
      instagramPrevious: IG_PREV,
      threads: THREADS_CUR,
      threadsPrevious: THREADS_PREV,
      verifyPreviousSignatures: false,
    };

    for (const prevSecret of [ADS_PREV, ADS_WRITE_PREV, PAGES_PREV, IG_PREV, THREADS_PREV]) {
      expect(await acceptMetaDeletion(runtime, apps, signDeletion(prevSecret, '7001'))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
    }
    expect(calls).toHaveLength(0);

    // Current-secret signed_request succeeds and still queues both current and previous platformUserHash values.
    expect(await acceptMetaDeletion(runtime, apps, signDeletion(PAGES_CUR, '7001'))).toEqual({
      status: 200,
      code: '0123456789abcdef0123456789abcdef',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([]);
    expect(calls[0]?.[5]).toEqual([platformUserHash(PAGES_CUR, '7001'), platformUserHash(PAGES_PREV, '7001')]);
    expect(calls[0]?.[7]).toEqual([true, false]);

    // Same for Ads current secret: queues both current and previous Ads user hashes.
    calls.length = 0;
    expect(await acceptMetaDeletion(runtime, apps, signDeletion(ADS_CUR, '7002'))).toEqual({
      status: 200,
      code: '0123456789abcdef0123456789abcdef',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[1]).toEqual([platformUserHash(ADS_CUR, '7002'), platformUserHash(ADS_PREV, '7002')]);
    expect(calls[0]?.[3]).toEqual([true, false]);

    // Per-app cutover only disables *_PREVIOUS signature verification for the cut-over app.
    calls.length = 0;
    const perApp = { ...apps, verifyPreviousSignatures: true, adsVerifyPrevious: false };
    expect(await acceptMetaDeletion(runtime, perApp, signDeletion(ADS_PREV, '7003'))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
    expect(await acceptMetaDeletion(runtime, perApp, signDeletion(PAGES_PREV, '7003'))).toEqual({
      status: 200,
      code: '0123456789abcdef0123456789abcdef',
    });
    expect(calls[0]?.[5]).toEqual([platformUserHash(PAGES_CUR, '7003'), platformUserHash(PAGES_PREV, '7003')]);
    expect(calls[0]?.[7]).toEqual([false, true]);
  });

  it('enforces CHANNEL_META_PREVIOUS_SIGNATURES=false across HTTP webhook and data deletion routes', async () => {
    const buildApp = (cutover: boolean) => {
      const { runtime, calls } = capturingDeletionRuntime();
      const app = createHttpApp({
        config: loadConfig({
          ...BASE,
          ...(cutover ? { CHANNEL_META_PREVIOUS_SIGNATURES: 'false' } : {}),
        }),
        runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        facebookWebhook: {
          appSecret: PAGES_CUR,
          appSecretPrevious: PAGES_PREV,
          instagramAppSecret: IG_CUR,
          instagramAppSecretPrevious: IG_PREV,
          threadsAppSecret: THREADS_CUR,
          threadsAppSecretPrevious: THREADS_PREV,
          verifyToken: VERIFY_TOKEN,
        },
        whatsappWebhook: {
          appSecret: WA_CUR,
          appSecretPrevious: WA_PREV,
          verifyToken: VERIFY_TOKEN,
        },
        adsDeletion: { appSecret: ADS_CUR, appSecretPrevious: ADS_PREV },
        adsWriteDeletion: { appSecret: ADS_WRITE_CUR, appSecretPrevious: ADS_WRITE_PREV },
        conversationsDeletion: {
          appSecret: PAGES_CUR,
          appSecretPrevious: PAGES_PREV,
          instagramAppSecret: IG_CUR,
          instagramAppSecretPrevious: IG_PREV,
          threadsAppSecret: THREADS_CUR,
          threadsAppSecretPrevious: THREADS_PREV,
        },
      });
      return { app, calls };
    };

    const pageBody = new TextEncoder().encode(JSON.stringify({ object: 'page', entry: [] }));
    const igBody = new TextEncoder().encode(JSON.stringify({ object: 'instagram', entry: [] }));
    const threadsBody = new TextEncoder().encode(JSON.stringify({ object: 'threads', entry: [] }));
    const waBody = new TextEncoder().encode(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));

    // Default (unset): *_PREVIOUS works on every route with zero extra setup.
    const defaultStack = buildApp(false);
    for (const [body, secret] of [
      [pageBody, PAGES_PREV],
      [igBody, IG_PREV],
      [threadsBody, THREADS_PREV],
    ] as const) {
      expect(
        (
          await defaultStack.app.request(FACEBOOK_WEBHOOK_PATH, {
            method: 'POST',
            headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(body, secret) },
            body,
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await defaultStack.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_PREV) },
          body: waBody,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await defaultStack.app.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(ADS_PREV, '8001'),
        })
      ).status,
    ).toBe(200);
    expect(defaultStack.calls).toHaveLength(1);

    // Cut over (CHANNEL_META_PREVIOUS_SIGNATURES=false): *_PREVIOUS signatures are refused on all routes, while current deletion keeps previous hash lookup.
    const cutOverStack = buildApp(true);
    for (const [body, prevSecret, curSecret] of [
      [pageBody, PAGES_PREV, PAGES_CUR],
      [igBody, IG_PREV, IG_CUR],
      [threadsBody, THREADS_PREV, THREADS_CUR],
    ] as const) {
      expect(
        (
          await cutOverStack.app.request(FACEBOOK_WEBHOOK_PATH, {
            method: 'POST',
            headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(body, prevSecret) },
            body,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await cutOverStack.app.request(FACEBOOK_WEBHOOK_PATH, {
            method: 'POST',
            headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(body, curSecret) },
            body,
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await cutOverStack.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_PREV) },
          body: waBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await cutOverStack.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_CUR) },
          body: waBody,
        })
      ).status,
    ).toBe(200);
    for (const prevSecret of [ADS_PREV, ADS_WRITE_PREV, PAGES_PREV, IG_PREV, THREADS_PREV]) {
      expect(
        (
          await cutOverStack.app.request(ADS_DELETION_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: signDeletion(prevSecret, '8001'),
          })
        ).status,
      ).toBe(401);
    }
    expect(cutOverStack.calls).toHaveLength(0);

    const deletionOk = await cutOverStack.app.request(ADS_DELETION_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: signDeletion(PAGES_CUR, '8001'),
    });
    expect(deletionOk.status).toBe(200);
    expect(cutOverStack.calls).toHaveLength(1);
    expect(cutOverStack.calls[0]?.[5]).toEqual([platformUserHash(PAGES_CUR, '8001'), platformUserHash(PAGES_PREV, '8001')]);
  });

  it('isolates per-app webhook and deletion cutovers and enforces timed auto-expiry (fail-closed when expired or malformed, #6020)', async () => {
    const never = {} as Runtime;
    const pageBody = new TextEncoder().encode(JSON.stringify({ object: 'page', entry: [] }));
    const igBody = new TextEncoder().encode(JSON.stringify({ object: 'instagram', entry: [] }));
    const threadsBody = new TextEncoder().encode(JSON.stringify({ object: 'threads', entry: [] }));
    const waBody = new TextEncoder().encode(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));

    // Handler-level per-app isolation + timed auto-expiry across clock boundary without restart.
    const expiryMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    const expiryIso = '2026-12-06T12:00:00Z';
    let clock = expiryMs - 10_000;
    const fbCfg = {
      appSecret: PAGES_CUR,
      appSecretPrevious: PAGES_PREV,
      instagramAppSecret: IG_CUR,
      instagramAppSecretPrevious: IG_PREV,
      threadsAppSecret: THREADS_CUR,
      threadsAppSecretPrevious: THREADS_PREV,
      verifyPreviousSignatures: false,
      threadsVerifyPrevious: true,
      threadsVerifyPreviousUntil: expiryIso,
      now: () => clock,
    };

    // Before expiry: Pages and IG remain cut over (401); Threads accepts *_PREVIOUS (200).
    expect(await acceptFacebookWebhook(never, fbCfg, { signature: signHub(pageBody, PAGES_PREV), body: pageBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, fbCfg, { signature: signHub(igBody, IG_PREV), body: igBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, fbCfg, { signature: signHub(threadsBody, THREADS_PREV), body: threadsBody })).toEqual({ status: 200, parked: false });

    // Once clock reaches expiry instant: Threads automatically rejects *_PREVIOUS without restart; current secret stays 200.
    clock = expiryMs;
    expect(await acceptFacebookWebhook(never, fbCfg, { signature: signHub(threadsBody, THREADS_PREV), body: threadsBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, fbCfg, { signature: signHub(threadsBody, THREADS_CUR), body: threadsBody })).toEqual({ status: 200, parked: false });

    // Malformed expiry strings fail closed across Facebook, WhatsApp, and Meta deletion.
    for (const badUntil of ['not-a-date', '2026-12-06T12:00:00', '2026-02-30T00:00:00Z', '', Number.NaN]) {
      expect(
        await acceptFacebookWebhook(
          never,
          { appSecret: PAGES_CUR, appSecretPrevious: PAGES_PREV, verifyPreviousUntil: badUntil },
          { signature: signHub(pageBody, PAGES_PREV), body: pageBody },
        ),
      ).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
      expect(
        await acceptWhatsAppWebhook(
          never,
          { appSecret: WA_CUR, appSecretPrevious: WA_PREV, verifyPreviousUntil: badUntil },
          { signature: signHub(waBody, WA_PREV), body: waBody },
        ),
      ).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    }

    // WhatsApp valid window -> expired window transition, and explicit false overriding a future window.
    let waClock = expiryMs - 1;
    const waCfg = { appSecret: WA_CUR, appSecretPrevious: WA_PREV, verifyPreviousUntil: expiryIso, now: () => waClock };
    expect(await acceptWhatsAppWebhook(never, waCfg, { signature: signHub(waBody, WA_PREV), body: waBody })).toEqual({ status: 200, parked: false });
    waClock = expiryMs;
    expect(await acceptWhatsAppWebhook(never, waCfg, { signature: signHub(waBody, WA_PREV), body: waBody })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(
      await acceptWhatsAppWebhook(
        never,
        { appSecret: WA_CUR, appSecretPrevious: WA_PREV, verifyPreviousSignatures: false, verifyPreviousUntil: expiryIso, now: () => expiryMs - 10_000 },
        { signature: signHub(waBody, WA_PREV), body: waBody },
      ),
    ).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });

    // Meta deletion per-app isolation + timed expiry + malformed expiry fail-closed + hash preservation.
    const { runtime, calls } = capturingDeletionRuntime();
    const deletionApps = {
      ads: ADS_CUR,
      adsPrevious: ADS_PREV,
      adsWrite: ADS_WRITE_CUR,
      adsWritePrevious: ADS_WRITE_PREV,
      conversations: PAGES_CUR,
      conversationsPrevious: PAGES_PREV,
      instagram: IG_CUR,
      instagramPrevious: IG_PREV,
      threads: THREADS_CUR,
      threadsPrevious: THREADS_PREV,
      verifyPreviousSignatures: false,
      threadsVerifyPrevious: true,
      threadsVerifyPreviousUntil: expiryIso,
      adsVerifyPreviousUntil: 'malformed-until',
    };
    const beforeExpirySec = Math.floor((expiryMs - 5_000) / 1000);
    // Ads (malformed until), AdsWrite (inherited false), Pages (inherited false), IG (inherited false) all fail closed with 401 and zero DB calls.
    for (const prev of [ADS_PREV, ADS_WRITE_PREV, PAGES_PREV, IG_PREV]) {
      expect(await acceptMetaDeletion(runtime, deletionApps, signDeletion(prev, '9001', beforeExpirySec), expiryMs - 5_000)).toEqual({
        status: 401,
        code: 'DELETION_SIGNATURE',
      });
    }
    expect(calls).toHaveLength(0);
    // Threads works before expiry, fails closed at expiry, and current secret continues queuing both current and previous hashes.
    expect(await acceptMetaDeletion(runtime, deletionApps, signDeletion(THREADS_PREV, '9001', beforeExpirySec), expiryMs - 5_000)).toEqual({
      status: 200,
      code: '0123456789abcdef0123456789abcdef',
    });
    expect(calls).toHaveLength(1);
    calls.length = 0;
    const atExpirySec = Math.floor(expiryMs / 1000);
    expect(await acceptMetaDeletion(runtime, deletionApps, signDeletion(THREADS_PREV, '9001', atExpirySec), expiryMs)).toEqual({
      status: 401,
      code: 'DELETION_SIGNATURE',
    });
    expect(calls).toHaveLength(0);
    expect(await acceptMetaDeletion(runtime, deletionApps, signDeletion(THREADS_CUR, '9001', atExpirySec), expiryMs)).toEqual({
      status: 200,
      code: '0123456789abcdef0123456789abcdef',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[5]).toEqual([platformUserHash(THREADS_CUR, '9001'), platformUserHash(THREADS_PREV, '9001')]);
  });

  it('enforces per-app config isolation, valid/expired/malformed windows, shared app IDs, and IG-only fallback across HTTP routes (#6020)', async () => {
    const pageBody = new TextEncoder().encode(JSON.stringify({ object: 'page', entry: [] }));
    const igBody = new TextEncoder().encode(JSON.stringify({ object: 'instagram', entry: [] }));
    const threadsBody = new TextEncoder().encode(JSON.stringify({ object: 'threads', entry: [] }));
    const waBody = new TextEncoder().encode(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));

    const buildWithEnv = (extraEnv: Record<string, string>, bypassLoadConfig = false) => {
      const { runtime, calls } = capturingDeletionRuntime();
      const baseConfig = loadConfig({ ...BASE, ...(bypassLoadConfig ? {} : extraEnv) });
      const config = bypassLoadConfig ? ({ ...baseConfig, ...extraEnv } as ReturnType<typeof loadConfig>) : baseConfig;
      const app = createHttpApp({
        config,
        runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        facebookWebhook: {
          appSecret: PAGES_CUR,
          appSecretPrevious: PAGES_PREV,
          instagramAppSecret: IG_CUR,
          instagramAppSecretPrevious: IG_PREV,
          threadsAppSecret: THREADS_CUR,
          threadsAppSecretPrevious: THREADS_PREV,
          verifyToken: VERIFY_TOKEN,
        },
        whatsappWebhook: {
          appSecret: WA_CUR,
          appSecretPrevious: WA_PREV,
          verifyToken: VERIFY_TOKEN,
        },
        adsDeletion: { appSecret: ADS_CUR, appSecretPrevious: ADS_PREV },
        adsWriteDeletion: { appSecret: ADS_WRITE_CUR, appSecretPrevious: ADS_WRITE_PREV },
        conversationsDeletion: {
          appSecret: PAGES_CUR,
          appSecretPrevious: PAGES_PREV,
          instagramAppSecret: IG_CUR,
          instagramAppSecretPrevious: IG_PREV,
          threadsAppSecret: THREADS_CUR,
          threadsAppSecretPrevious: THREADS_PREV,
        },
      });
      return { app, calls };
    };

    // Scenario 1: Global cutover false (Pages/IG/WA/Ads/AdsWrite stay closed), while Threads rotates with a valid future window.
    const futureUntil = new Date(Date.now() + 3_600_000).toISOString();
    const pastUntil = new Date(Date.now() - 60_000).toISOString();
    const secondAppRotating = buildWithEnv({
      CHANNEL_META_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES: 'true',
      CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL: futureUntil,
    });
    expect(
      (
        await secondAppRotating.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(pageBody, PAGES_PREV) },
          body: pageBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await secondAppRotating.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(igBody, IG_PREV) },
          body: igBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await secondAppRotating.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(threadsBody, THREADS_PREV) },
          body: threadsBody,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await secondAppRotating.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_PREV) },
          body: waBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await secondAppRotating.app.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(PAGES_PREV, '9101'),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await secondAppRotating.app.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(THREADS_PREV, '9101'),
        })
      ).status,
    ).toBe(200);

    // Scenario 2: Default global true, Pages manually cut over false, WhatsApp expired window -> Pages/WA closed while IG/Threads/Ads stay open.
    const selectiveCutover = buildWithEnv({
      CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL: pastUntil,
    });
    expect(
      (
        await selectiveCutover.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(pageBody, PAGES_PREV) },
          body: pageBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await selectiveCutover.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_PREV) },
          body: waBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await selectiveCutover.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(igBody, IG_PREV) },
          body: igBody,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await selectiveCutover.app.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(ADS_PREV, '9102'),
        })
      ).status,
    ).toBe(200);

    // Scenario 3: Malformed expiry or boolean in unvalidated config passed directly to createHttpApp still fails closed.
    const malformedDirect = buildWithEnv({ CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL: 'invalid-date' }, true);
    expect(
      (
        await malformedDirect.app.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(pageBody, PAGES_PREV) },
          body: pageBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await malformedDirect.app.request(WHATSAPP_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [WHATSAPP_SIGNATURE_HEADER]: signHub(waBody, WA_PREV) },
          body: waBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await malformedDirect.app.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(ADS_PREV, '9103'),
        })
      ).status,
    ).toBe(401);

    // Scenario 4: Shared Meta app ID propagates cutover across both surfaces (Pages + Ads sharing one app ID).
    const sharedRuntime = capturingDeletionRuntime();
    const sharedConfig = loadConfig({
      ...BASE,
      CHANNEL_META_APP_ID: '111222333',
      CHANNEL_META_APP_SECRET: PAGES_CUR,
      CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
      CHANNEL_META_ADS_APP_ID: '111222333',
      CHANNEL_META_ADS_APP_SECRET: PAGES_CUR,
      CHANNEL_META_ADS_APP_SECRET_PREVIOUS: PAGES_PREV,
      CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
    });
    const sharedApp = createHttpApp({
      config: sharedConfig,
      runtime: sharedRuntime.runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
      facebookWebhook: { appSecret: PAGES_CUR, appSecretPrevious: PAGES_PREV, verifyToken: VERIFY_TOKEN },
      adsDeletion: { appSecret: PAGES_CUR, appSecretPrevious: PAGES_PREV },
      conversationsDeletion: { appSecret: PAGES_CUR, appSecretPrevious: PAGES_PREV },
    });
    expect(
      (
        await sharedApp.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(PAGES_PREV, '9104'),
        })
      ).status,
    ).toBe(401);
    expect(sharedRuntime.calls).toHaveLength(0);

    // Scenario 5: Instagram-only deployment (Pages unset) obeys CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES=false.
    const igOnlyRuntime = capturingDeletionRuntime();
    const igOnlyConfig = loadConfig({
      ...BASE,
      CHANNEL_INSTAGRAM_APP_ID: '444555666',
      CHANNEL_INSTAGRAM_APP_SECRET: IG_CUR,
      CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: IG_PREV,
      CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES: 'false',
    });
    const igOnlyApp = createHttpApp({
      config: igOnlyConfig,
      runtime: igOnlyRuntime.runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
      facebookWebhook: { appSecret: IG_CUR, appSecretPrevious: IG_PREV, verifyToken: VERIFY_TOKEN },
      conversationsDeletion: { appSecret: IG_CUR, appSecretPrevious: IG_PREV },
    });
    expect(
      (
        await igOnlyApp.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(igBody, IG_PREV) },
          body: igBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await igOnlyApp.request(ADS_DELETION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: signDeletion(IG_PREV, '9105'),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await igOnlyApp.request(FACEBOOK_WEBHOOK_PATH, {
          method: 'POST',
          headers: { [FACEBOOK_SIGNATURE_HEADER]: signHub(igBody, IG_CUR) },
          body: igBody,
        })
      ).status,
    ).toBe(200);
    expect(igOnlyRuntime.calls).toHaveLength(0);
  });
});
