// SPDX-License-Identifier: AGPL-3.0-only
// A separate Meta app for Instagram (#2212): optional, and when unset Instagram keeps using the Pages app. Covers the start-up checks,
// which app the Instagram dialog names, and that the webhook and the data deletion callback also take what the Instagram app signs.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { acceptFacebookWebhook } from '../src/facebook-webhook.ts';
import { channelConnectors, channelPublishers, instagramMetaApp, metaConversationSecrets, metaWriteAppShared } from '../src/kernel.ts';
import { acceptMetaDeletion } from '../src/meta-deletion.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' };
// Made-up apps (the shape of a Meta app id and secret, nothing real).
const PAGES = { CHANNEL_META_APP_ID: '1111111111', CHANNEL_META_APP_SECRET: 'pages-app-secret-0123456789abcdef' };
const INSTAGRAM = { CHANNEL_INSTAGRAM_APP_ID: '2222222223', CHANNEL_INSTAGRAM_APP_SECRET: 'instagram-app-secret-0123456789ab' };
const REDIRECT = 'https://app.example.com/channels/oauth/x/callback';
const clientId = (url: string) => new URL(url).searchParams.get('client_id');
const dialog = (provider: string, config: ReturnType<typeof loadConfig>) =>
  channelConnectors(config)[provider]?.authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: null }) ?? '';

describe('CHANNEL_INSTAGRAM_APP_ID and CHANNEL_INSTAGRAM_APP_SECRET', () => {
  it('keep Instagram on the Pages app when unset: both providers name the Pages app', () => {
    const config = loadConfig({ ...BASE, ...PAGES });
    expect(Object.keys(channelConnectors(config)).sort()).toEqual(['facebook_page', 'instagram']);
    expect(clientId(dialog('facebook_page', config))).toBe(PAGES.CHANNEL_META_APP_ID);
    expect(clientId(dialog('instagram', config))).toBe(PAGES.CHANNEL_META_APP_ID);
    expect(instagramMetaApp(config)).toEqual({ appId: PAGES.CHANNEL_META_APP_ID, appSecret: PAGES.CHANNEL_META_APP_SECRET });
    expect(Object.keys(channelPublishers(config)).sort()).toEqual(expect.arrayContaining(['facebook_page', 'instagram']));
  });

  it('name the Instagram app in the Instagram dialog and the Pages app in the Facebook one when both are set', () => {
    const config = loadConfig({ ...BASE, ...PAGES, ...INSTAGRAM });
    expect(clientId(dialog('facebook_page', config))).toBe(PAGES.CHANNEL_META_APP_ID);
    expect(clientId(dialog('instagram', config))).toBe(INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID);
    expect(instagramMetaApp(config)?.appSecret).toBe(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET);
    expect(Object.keys(channelPublishers(config))).toEqual(expect.arrayContaining(['facebook_page', 'instagram']));
  });

  it('offer Instagram alone when only the Instagram app is set', () => {
    const config = loadConfig({ ...BASE, ...INSTAGRAM });
    expect(Object.keys(channelConnectors(config))).toEqual(['instagram']);
    expect(clientId(dialog('instagram', config))).toBe(INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID);
    expect(Object.keys(channelPublishers(config))).toContain('instagram');
    expect(Object.keys(channelPublishers(config))).not.toContain('facebook_page');
  });

  it('refuse one half of the pair, a non-numeric id, and one app id with two secrets', () => {
    expect(() => loadConfig({ ...BASE, ...PAGES, CHANNEL_INSTAGRAM_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID })).toThrow(/both CHANNEL_INSTAGRAM_APP_ID and CHANNEL_INSTAGRAM_APP_SECRET/);
    expect(() => loadConfig({ ...BASE, ...PAGES, CHANNEL_INSTAGRAM_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET })).toThrow(/both CHANNEL_INSTAGRAM_APP_ID and CHANNEL_INSTAGRAM_APP_SECRET/);
    expect(() => loadConfig({ ...BASE, ...PAGES, ...INSTAGRAM, CHANNEL_INSTAGRAM_APP_ID: 'abc' })).toThrow(/numeric id/);
    expect(() => loadConfig({ ...BASE, ...PAGES, CHANNEL_INSTAGRAM_APP_ID: PAGES.CHANNEL_META_APP_ID, CHANNEL_INSTAGRAM_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET })).toThrow(/one Meta app has one secret/);
    expect(() => loadConfig({ ...BASE, ...PAGES, CHANNEL_INSTAGRAM_APP_ID: PAGES.CHANNEL_META_APP_ID, CHANNEL_INSTAGRAM_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET })).not.toThrow();
  });

  it('let the webhook verify token go with the Instagram app alone, and still need an app', () => {
    const token = { CHANNEL_META_WEBHOOK_VERIFY_TOKEN: 'verify-token-0123456789' };
    expect(() => loadConfig({ ...BASE, ...INSTAGRAM, ...token })).not.toThrow();
    expect(() => loadConfig({ ...BASE, ...token })).toThrow(/needs CHANNEL_META_APP_ID/);
  });

  it('let the previous webhook secret go with the Instagram app alone, and refuse it without any app or equal to the current one', () => {
    const previous = { CHANNEL_META_APP_SECRET_PREVIOUS: 'previous-secret-aaaaaaaaaaaaaaaa' };
    expect(() => loadConfig({ ...BASE, ...INSTAGRAM, ...previous })).not.toThrow();
    expect(() => loadConfig({ ...BASE, ...previous })).toThrow(/set without CHANNEL_META_APP_SECRET/);
    expect(() => loadConfig({ ...BASE, ...INSTAGRAM, CHANNEL_META_APP_SECRET_PREVIOUS: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET })).toThrow(/same as CHANNEL_META_APP_SECRET/);
  });

  it('count the Instagram app as shared with the ads write app, as the Pages app is', () => {
    const config = (write: string, instagram: string | undefined) => ({ CHANNEL_META_ADS_WRITE_APP_ID: write, CHANNEL_META_ADS_APP_ID: undefined, CHANNEL_META_APP_ID: undefined, CHANNEL_INSTAGRAM_APP_ID: instagram });
    expect(metaWriteAppShared(config('2222222223', '2222222223'))).toBe(true);
    expect(metaWriteAppShared(config('3333333334', '2222222223'))).toBe(false);
    expect(() =>
      loadConfig({ ...BASE, ...INSTAGRAM, CHANNEL_META_ADS_WRITE_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID, CHANNEL_META_ADS_WRITE_APP_SECRET: 'another-secret-0123456789abcdef' }),
    ).toThrow(/one Meta app has one secret/);
    // The same app and secret: refused as the Pages app is, unless it is also the read ads app.
    expect(() =>
      loadConfig({ ...BASE, ...INSTAGRAM, CHANNEL_META_ADS_WRITE_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID, CHANNEL_META_ADS_WRITE_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET }),
    ).toThrow(/is the Instagram app but not the read ads app/);
  });

  it('name the secrets Meta may sign with: the Pages app first, the Instagram app when it is another one', () => {
    expect(metaConversationSecrets(loadConfig({ ...BASE }))).toBeUndefined();
    expect(metaConversationSecrets(loadConfig({ ...BASE, ...PAGES }))).toEqual({ primary: PAGES.CHANNEL_META_APP_SECRET });
    expect(metaConversationSecrets(loadConfig({ ...BASE, ...PAGES, ...INSTAGRAM }))).toEqual({ primary: PAGES.CHANNEL_META_APP_SECRET, instagram: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET });
    expect(metaConversationSecrets(loadConfig({ ...BASE, ...INSTAGRAM }))).toEqual({ primary: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET });
    expect(
      metaConversationSecrets(
        loadConfig({
          ...BASE,
          ...PAGES,
          ...INSTAGRAM,
          CHANNEL_META_APP_SECRET_PREVIOUS: 'pages-previous-secret-0123456789',
          CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: 'instagram-previous-secret-012345',
        }),
      ),
    ).toEqual({
      primary: PAGES.CHANNEL_META_APP_SECRET,
      primaryPrevious: 'pages-previous-secret-0123456789',
      instagram: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      instagramPrevious: 'instagram-previous-secret-012345',
    });
    expect(
      metaConversationSecrets(
        loadConfig({
          ...BASE,
          ...INSTAGRAM,
          CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: 'instagram-previous-secret-012345',
        }),
      ),
    ).toEqual({
      primary: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      primaryPrevious: 'instagram-previous-secret-012345',
    });
  });

  it('validates *_PREVIOUS Meta secrets for Instagram, Threads, Ads read, and Ads write (#2776)', () => {
    const THREADS = { CHANNEL_THREADS_APP_ID: '3333333333', CHANNEL_THREADS_APP_SECRET: 'threads-app-secret-0123456789abcd' };
    const ADS = { CHANNEL_META_ADS_APP_ID: '4444444444', CHANNEL_META_ADS_APP_SECRET: 'ads-read-app-secret-0123456789ab' };
    const WRITE = { CHANNEL_META_ADS_WRITE_APP_ID: '5555555555', CHANNEL_META_ADS_WRITE_APP_SECRET: 'ads-write-app-secret-0123456789a' };
    const OLD = 'previous-app-secret-0123456789ab';

    for (const [prevKey, curCfg, curKey] of [
      ['CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS', INSTAGRAM, 'CHANNEL_INSTAGRAM_APP_SECRET'],
      ['CHANNEL_THREADS_APP_SECRET_PREVIOUS', THREADS, 'CHANNEL_THREADS_APP_SECRET'],
      ['CHANNEL_META_ADS_APP_SECRET_PREVIOUS', ADS, 'CHANNEL_META_ADS_APP_SECRET'],
      ['CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS', WRITE, 'CHANNEL_META_ADS_WRITE_APP_SECRET'],
    ] as const) {
      expect(loadConfig({ ...BASE, ...curCfg, [prevKey]: OLD })[prevKey]).toBe(OLD);
      expect(() => loadConfig({ ...BASE, [prevKey]: OLD })).toThrow(new RegExp(`${prevKey} is set without ${curKey}`));
      expect(() => loadConfig({ ...BASE, ...curCfg, [prevKey]: 'short' })).toThrow(new RegExp(`${prevKey} is a Meta app secret`));
      expect(() => loadConfig({ ...BASE, ...curCfg, [prevKey]: (curCfg as Record<string, string>)[curKey] })).toThrow(new RegExp(`${prevKey} is the same as ${curKey}`));
    }

    // One Meta app has one previous secret when IDs are shared.
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_INSTAGRAM_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_INSTAGRAM_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
        CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: 'another-previous-secret-01234567',
      }),
    ).toThrow(/previous secret is not CHANNEL_META_APP_SECRET_PREVIOUS/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...ADS,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_WRITE_APP_ID: ADS.CHANNEL_META_ADS_APP_ID,
        CHANNEL_META_ADS_WRITE_APP_SECRET: ADS.CHANNEL_META_ADS_APP_SECRET,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: 'another-previous-secret-01234567',
      }),
    ).toThrow(/previous secret is not CHANNEL_META_ADS_APP_SECRET_PREVIOUS/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_META_ADS_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
      }),
    ).toThrow(/previous secret is not CHANNEL_META_APP_SECRET_PREVIOUS/);

    // Public deployment rejects a write previous secret reused from a read/Pages/IG app.
    const publicEnv = { ...BASE, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(() =>
      loadConfig({
        ...publicEnv,
        ...ADS,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: OLD,
        ...WRITE,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: OLD,
      }),
    ).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app/);
    expect(() =>
      loadConfig({
        ...publicEnv,
        ...PAGES,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        ...WRITE,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: OLD,
      }),
    ).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app/);
    expect(() =>
      loadConfig({
        ...publicEnv,
        ...INSTAGRAM,
        CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: OLD,
        ...WRITE,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: OLD,
      }),
    ).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app/);
  });

  it('uses the effective Instagram previous secret for shared-ID checks and allows shared-ID rotation (#5904)', () => {
    const OLD = 'previous-app-secret-0123456789ab';
    // When CHANNEL_META_APP_SECRET is unset, Instagram inherits CHANNEL_META_APP_SECRET_PREVIOUS: shared Ads/Write IDs match against it.
    expect(() =>
      loadConfig({
        ...BASE,
        ...INSTAGRAM,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_WRITE_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_WRITE_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: OLD,
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({
        ...BASE,
        ...INSTAGRAM,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      }),
    ).toThrow(/previous secret is not CHANNEL_META_APP_SECRET_PREVIOUS/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...INSTAGRAM,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_WRITE_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_WRITE_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      }),
    ).toThrow(/previous secret is not CHANNEL_META_APP_SECRET_PREVIOUS/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...INSTAGRAM,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_WRITE_APP_ID: INSTAGRAM.CHANNEL_INSTAGRAM_APP_ID,
        CHANNEL_META_ADS_WRITE_APP_SECRET: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      }),
    ).toThrow(/previous secret is not CHANNEL_META_ADS_APP_SECRET_PREVIOUS/);

    // When CHANNEL_META_APP_ID is also set with the same ID, both settings must declare the same *_PREVIOUS value.
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_INSTAGRAM_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_INSTAGRAM_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
      }),
    ).toThrow(/previous secret is not CHANNEL_META_APP_SECRET_PREVIOUS/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_META_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_INSTAGRAM_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_INSTAGRAM_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
        CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_META_ADS_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: OLD,
        CHANNEL_META_ADS_WRITE_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_META_ADS_WRITE_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: OLD,
      }),
    ).not.toThrow();
  });

  it('rejects a Meta *_PREVIOUS secret equal to another distinct Meta app current secret (#5904)', () => {
    const THREADS = { CHANNEL_THREADS_APP_ID: '3333333333', CHANNEL_THREADS_APP_SECRET: 'threads-app-secret-0123456789abcd' };
    const ADS = { CHANNEL_META_ADS_APP_ID: '4444444444', CHANNEL_META_ADS_APP_SECRET: 'ads-read-app-secret-0123456789ab' };
    const WRITE = { CHANNEL_META_ADS_WRITE_APP_ID: '5555555555', CHANNEL_META_ADS_WRITE_APP_SECRET: 'ads-write-app-secret-0123456789a' };
    const publicEnv = { ...BASE, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };

    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        ...INSTAGRAM,
        CHANNEL_META_APP_SECRET_PREVIOUS: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_META_APP_SECRET_PREVIOUS is the same as CHANNEL_INSTAGRAM_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        ...INSTAGRAM,
        CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: PAGES.CHANNEL_META_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS is the same as CHANNEL_META_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...INSTAGRAM,
        ...THREADS,
        CHANNEL_META_APP_SECRET_PREVIOUS: THREADS.CHANNEL_THREADS_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_META_APP_SECRET_PREVIOUS is the same as CHANNEL_THREADS_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        ...THREADS,
        CHANNEL_THREADS_APP_SECRET_PREVIOUS: PAGES.CHANNEL_META_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_THREADS_APP_SECRET_PREVIOUS is the same as CHANNEL_META_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...ADS,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: WRITE.CHANNEL_META_ADS_WRITE_APP_SECRET,
        ...WRITE,
      }),
    ).toThrow(/CHANNEL_META_ADS_APP_SECRET_PREVIOUS is the same as CHANNEL_META_ADS_WRITE_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...ADS,
        ...WRITE,
        CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: ADS.CHANNEL_META_ADS_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS is the same as CHANNEL_META_ADS_APP_SECRET of another Meta app/);
    // Symmetric check on public deployment when write current secret reuses a read/social previous secret.
    expect(() =>
      loadConfig({
        ...publicEnv,
        ...ADS,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: WRITE.CHANNEL_META_ADS_WRITE_APP_SECRET,
        ...WRITE,
      }),
    ).toThrow(/CHANNEL_META_ADS_APP_SECRET_PREVIOUS is the same as CHANNEL_META_ADS_WRITE_APP_SECRET of another Meta app/);
    // Threads sharing an app ID must also follow one-app-one-secret rules.
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_THREADS_APP_ID: PAGES.CHANNEL_META_APP_ID,
        CHANNEL_THREADS_APP_SECRET: THREADS.CHANNEL_THREADS_APP_SECRET,
      }),
    ).toThrow(/one Meta app has one secret/);

    // WhatsApp participates in the cross-app previous-secret check while still allowing shared Pages/WhatsApp secrets.
    const WHATSAPP = { CHANNEL_WHATSAPP_APP_SECRET: 'whatsapp-app-secret-0123456789abcd' };
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        CHANNEL_WHATSAPP_APP_SECRET: PAGES.CHANNEL_META_APP_SECRET,
        CHANNEL_META_APP_SECRET_PREVIOUS: 'previous-app-secret-0123456789ab',
        CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: 'previous-app-secret-0123456789ab',
      }),
    ).not.toThrow();
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        ...WHATSAPP,
        CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: PAGES.CHANNEL_META_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is the same as CHANNEL_META_APP_SECRET of another Meta app/);
    expect(() =>
      loadConfig({
        ...BASE,
        ...PAGES,
        ...WHATSAPP,
        CHANNEL_META_APP_SECRET_PREVIOUS: WHATSAPP.CHANNEL_WHATSAPP_APP_SECRET,
      }),
    ).toThrow(/CHANNEL_META_APP_SECRET_PREVIOUS is the same as CHANNEL_WHATSAPP_APP_SECRET/);
  });
});

describe('the Page and Instagram webhook with an Instagram app of its own', () => {
  // A verified notice with nothing to park answers 200 without touching the database, so a runtime that is never reached will do.
  const never = {} as Runtime;
  const body = new TextEncoder().encode(JSON.stringify({ object: 'instagram', entry: [] }));
  const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const config = {
    appSecret: PAGES.CHANNEL_META_APP_SECRET,
    instagramAppSecret: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET,
    instagramAppSecretPrevious: 'instagram-previous-secret-012345',
    threadsAppSecret: 'threads-app-secret-0123456789abcd',
    threadsAppSecretPrevious: 'threads-previous-secret-01234567',
  };

  it('takes a notice signed by either app (including previous secrets) and refuses any other signature', async () => {
    expect(await acceptFacebookWebhook(never, config, { signature: sign(PAGES.CHANNEL_META_APP_SECRET), body })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, config, { signature: sign(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET), body })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, config, { signature: sign('instagram-previous-secret-012345'), body })).toEqual({ status: 200, parked: false });
    const threadsBody = new TextEncoder().encode(JSON.stringify({ object: 'threads', entry: [] }));
    const signThreads = (secret: string) => `sha256=${createHmac('sha256', secret).update(threadsBody).digest('hex')}`;
    expect(await acceptFacebookWebhook(never, config, { signature: signThreads('threads-previous-secret-01234567'), body: threadsBody })).toEqual({ status: 200, parked: false });
    expect(await acceptFacebookWebhook(never, config, { signature: sign('another-secret-0123456789abcdef'), body })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
    expect(await acceptFacebookWebhook(never, config, { signature: undefined, body })).toEqual({ status: 401, code: 'WEBHOOK_SIGNATURE' });
  });

  it('refuses the Instagram app’s signature when no Instagram app is configured', async () => {
    expect(await acceptFacebookWebhook(never, { appSecret: PAGES.CHANNEL_META_APP_SECRET }, { signature: sign(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET), body })).toEqual({
      status: 401,
      code: 'WEBHOOK_SIGNATURE',
    });
  });

  it('does not park Instagram notices signed only by the Pages secret or Page notices signed only by the Instagram secret (#12845)', async () => {
    const igCommentBody = new TextEncoder().encode(
      JSON.stringify({
        object: 'instagram',
        entry: [{ id: 'ig-1', changes: [{ field: 'comments', value: { id: 'cmt-1', text: 'ib' } }] }],
      }),
    );
    const pageCommentBody = new TextEncoder().encode(
      JSON.stringify({
        object: 'page',
        entry: [{ id: 'page-1', changes: [{ field: 'feed', value: { item: 'comment', comment_id: 'cmt-2', message: 'ib' } }] }],
      }),
    );
    const signBuf = (secret: string, buf: Uint8Array) => `sha256=${createHmac('sha256', secret).update(buf).digest('hex')}`;
    // Valid HMAC under the other product's secret returns 200 without reaching the DB (`never`) or parking notices.
    expect(
      await acceptFacebookWebhook(never, config, {
        signature: signBuf(PAGES.CHANNEL_META_APP_SECRET, igCommentBody),
        body: igCommentBody,
      }),
    ).toEqual({ status: 200, parked: false });
    expect(
      await acceptFacebookWebhook(never, config, {
        signature: signBuf(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET, pageCommentBody),
        body: pageCommentBody,
      }),
    ).toEqual({ status: 200, parked: false });
  });
});

describe('Meta’s data deletion callback with an Instagram app of its own', () => {
  const signed = (secret: string) => {
    const encoded = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', issued_at: Math.floor(Date.now() / 1000), user_id: '7001' })).toString('base64url');
    return new URLSearchParams({ signed_request: `${createHmac('sha256', secret).update(encoded).digest('base64url')}.${encoded}` }).toString();
  };
  // A request that verifies reaches the database, which this runtime refuses with a marker; one that does not never gets that far.
  const reached = new Error('reached the database');
  const runtime = { orgless: () => Promise.reject(reached) } as unknown as Runtime;
  const apps = { conversations: PAGES.CHANNEL_META_APP_SECRET, instagram: INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET };

  it('verifies a request against the Pages app and the Instagram app, and refuses another', async () => {
    await expect(acceptMetaDeletion(runtime, apps, signed(PAGES.CHANNEL_META_APP_SECRET))).rejects.toBe(reached);
    await expect(acceptMetaDeletion(runtime, apps, signed(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET))).rejects.toBe(reached);
    expect(await acceptMetaDeletion(runtime, apps, signed('another-secret-0123456789abcdef'))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
    expect(await acceptMetaDeletion(runtime, { conversations: PAGES.CHANNEL_META_APP_SECRET }, signed(INSTAGRAM.CHANNEL_INSTAGRAM_APP_SECRET))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
  });

  it('verifies a request signed with the Threads app’s secret (#3138), and refuses it when no Threads app is configured', async () => {
    const THREADS_SECRET = 'threads-app-secret-0123456789abcdef';
    await expect(acceptMetaDeletion(runtime, { ...apps, threads: THREADS_SECRET }, signed(THREADS_SECRET))).rejects.toBe(reached);
    // A Threads-only deployment holds no Pages secret at all.
    await expect(acceptMetaDeletion(runtime, { threads: THREADS_SECRET }, signed(THREADS_SECRET))).rejects.toBe(reached);
    expect(await acceptMetaDeletion(runtime, apps, signed(THREADS_SECRET))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
  });

  it('verifies a request signed with any configured *_PREVIOUS secret across Pages, Instagram, Threads, and Ads (#2776)', async () => {
    const prevApps = {
      ...apps,
      conversationsPrevious: 'pages-previous-secret-0123456789',
      instagramPrevious: 'instagram-previous-secret-012345',
      threads: 'threads-app-secret-0123456789abcdef',
      threadsPrevious: 'threads-previous-secret-01234567',
      ads: 'ads-read-app-secret-0123456789ab',
      adsPrevious: 'ads-read-previous-secret-0123456',
      adsWrite: 'ads-write-app-secret-0123456789a',
      adsWritePrevious: 'ads-write-previous-secret-012345',
    };
    for (const secret of [
      prevApps.conversationsPrevious,
      prevApps.instagramPrevious,
      prevApps.threadsPrevious,
      prevApps.adsPrevious,
      prevApps.adsWritePrevious,
    ]) {
      await expect(acceptMetaDeletion(runtime, prevApps, signed(secret)), secret).rejects.toBe(reached);
    }
    expect(await acceptMetaDeletion(runtime, prevApps, signed('unknown-secret-0123456789abcdef'))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
  });
});
