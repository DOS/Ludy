// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant tests for optional Meta *_PREVIOUS signature verification cutover (#5969):
// when cut over (verifyPreviousSignatures=false / CHANNEL_META_PREVIOUS_SIGNATURES=false), webhook HMAC and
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
});
