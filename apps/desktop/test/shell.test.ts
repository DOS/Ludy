// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RELEASE_MANIFEST_SCRIPT_FILENAME } from '../src/authenticode.ts';
import type { DesktopConfig } from '../src/config.ts';
import type { FetchLike } from '../src/exchange.ts';
import type { LoopbackListener, LoopbackOptions } from '../src/loopback.ts';
import { probeUnifiedConnect } from '../src/server-api.ts';
import { createShell, SESSION_CHECK_INTERVAL_MS, type Shell } from '../src/shell.ts';
import { describeTray } from '../src/tray-model.ts';
import { createSessionStore, type FileIO, type SecretBox } from '../src/token-store.ts';
import { createUpdater, type AutoUpdaterLike, type UpdaterEvents } from '../src/updater.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LUDY = 'https://ludy.example.vn';
const TOKEN = `crx_${'t'.repeat(43)}`;
const CODE = `crc_${'c'.repeat(43)}`;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup(options: { config?: Partial<DesktopConfig>; boxAvailable?: boolean; fetchImpl?: FetchLike } = {}) {
  const files = new Map<string, Uint8Array>();
  const io: FileIO = { read: async (p) => files.get(p) ?? null, write: async (p, d) => void files.set(p, d), remove: async (p) => void files.delete(p) };
  const box: SecretBox = {
    isAvailable: () => options.boxAvailable ?? true,
    encrypt: (plain) => Buffer.from(plain).reverse(),
    decrypt: (blob) => Buffer.from(blob).reverse().toString('utf8'),
  };
  const store = createSessionStore({ file: 's.bin', box, io });
  const opened: string[] = [];
  const requests: Array<{ url: string; method: string; hasAuth: boolean }> = [];
  const loopbackCalls: LoopbackOptions[] = [];
  let meStatus = 200;
  let exchangeStatus = 200;
  const fetchImpl: FetchLike =
    options.fetchImpl ??
    (async (url, init) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(url), method: init?.method ?? 'GET', hasAuth: headers.has('authorization') });
      if (String(url).endsWith('/assets/connect-meta.json')) return json(404, {});
      if (String(url).endsWith('/api/extension/token')) return exchangeStatus === 200 ? json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' }) : json(exchangeStatus, { code: 'EXTENSION_CODE_INVALID' });
      return meStatus === 200 ? json(200, { client: 'desktop' }) : json(meStatus, {});
    });
  // The sign-in listener is a fake the test answers like the browser would.
  let answer: (value: Awaited<LoopbackListener['result']>) => void = () => {};
  let closed = false;
  const listener: LoopbackListener = {
    redirectUri: 'http://127.0.0.1:5555/ludy-desktop/callback',
    result: new Promise((resolve) => (answer = resolve)),
    close: () => {
      closed = true;
      answer({ error: 'closed' });
    },
  };
  const timers: Array<() => void> = [];
  const updater = createUpdater({ updater: { setFeedURL: () => undefined, checkForUpdates: () => undefined, quitAndInstall: () => undefined, subscribe: () => undefined }, feedUrl: null, supported: false });
  const shell: Shell = createShell({
    config: { ludyUrl: LUDY, updateUrl: null, problems: [], ...options.config },
    store,
    updater,
    fetch: fetchImpl,
    openExternal: async (url) => void opened.push(url),
    deviceName: 'Ludy Desktop, Windows, PC',
    startLoopback: async (loopbackOpts) => {
      loopbackCalls.push(loopbackOpts);
      return listener;
    },
    newPkce: () => ({ verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), state: 'state-x' }),
    setInterval: (cb) => timers.push(cb),
    clearInterval: () => undefined,
  });
  return { shell, files, store, opened, requests, loopbackCalls, answer: (v: Awaited<LoopbackListener['result']>) => answer(v), timers, closed: () => closed, setMe: (s: number) => (meStatus = s), setExchange: (s: number) => (exchangeStatus = s) };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitUntil = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !check(); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(check()).toBe(true);
};

describe('shell sign-in', () => {
  it('opens the system browser at the Ludy sign-in, exchanges the code and keeps the token in the key store only', async () => {
    const t = setup();
    await t.shell.start();
    const pending = t.shell.signIn();
    await flush();
    expect(t.shell.model().auth.kind).toBe('signing-in');
    const url = new URL(t.opened[0]!);
    expect(url.origin).toBe(LUDY);
    expect(url.searchParams.get('client')).toBe('desktop');
    expect(url.searchParams.get('state')).toBe('state-x');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:5555/ludy-desktop/callback');
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    expect(t.shell.model().auth).toEqual({ kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true });
    expect(t.requests.find((r) => r.url.endsWith('/token'))?.method).toBe('POST');
    // The token is in an encrypted blob and nowhere else.
    expect(Buffer.from(t.files.get('s.bin')!).toString('utf8')).not.toContain(TOKEN);
    expect(JSON.stringify(t.shell.model())).not.toContain(TOKEN);
  });

  it('reports a refusal, a timeout and a bad code, and ends signed out each time', async () => {
    for (const [result, text] of [[{ error: 'access_denied' }, 'từ chối'], [{ error: 'timeout' }, 'Hết thời gian']] as const) {
      const t = setup();
      const pending = t.shell.signIn();
      await flush();
      t.answer(result);
      await pending;
      expect(t.shell.model().auth.kind).toBe('signed-out');
      expect(t.shell.model().notice).toContain(text);
    }
    const t = setup();
    t.setExchange(400);
    const pending = t.shell.signIn();
    await flush();
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    expect(t.shell.model().auth.kind).toBe('signed-out');
    expect(t.shell.model().notice).toContain('Mã đăng nhập không hợp lệ');
    expect(t.files.size).toBe(0);
  });

  it('cancelling closes the listener with no message', async () => {
    const t = setup();
    const pending = t.shell.signIn();
    await flush();
    t.shell.cancelSignIn();
    await pending;
    expect(t.closed()).toBe(true);
    expect(t.shell.model()).toMatchObject({ auth: { kind: 'signed-out' }, notice: null });
  });

  it('stays in memory only when the OS cannot encrypt', async () => {
    const t = setup({ boxAvailable: false });
    const pending = t.shell.signIn();
    await flush();
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    expect(t.shell.model().auth).toMatchObject({ kind: 'signed-in', persisted: false });
    expect(t.files.size).toBe(0);
  });

  it('does nothing without a configured Ludy address', async () => {
    const t = setup({ config: { ludyUrl: null } });
    await t.shell.signIn();
    await t.shell.openLudy();
    expect(t.opened).toEqual([]);
    expect(t.shell.model().configured).toBe(false);
  });

  it('opens only the configured Ludy address for "Mở Ludy"', async () => {
    const t = setup();
    await t.shell.openLudy();
    expect(t.opened).toEqual([LUDY]);
  });

  it('refuses desktop sign-in locally without opening a browser when desktopSignIn is false in /api/config', async () => {
    const t = setup({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/config')) return json(200, { desktopSignIn: false });
        return json(200, {});
      },
    });
    await t.shell.signIn();
    expect(t.opened).toEqual([]);
    expect(t.shell.model().auth.kind).toBe('signed-out');
    expect(t.shell.model().notice).toContain('đã bị tắt');
  });

  it('uses ludyUrl for browser connect/open and ludyApiUrl for all HTTP API calls in split-origin mode (#7061)', async () => {
    const appOrigin = 'https://app.ludy.vn';
    const apiOrigin = 'https://api.ludy.vn';
    const t = setup({ config: { ludyUrl: appOrigin, ludyApiUrl: apiOrigin } });
    await t.shell.start();
    const pending = t.shell.signIn();
    await flush();
    expect(new URL(t.opened[0]!).origin).toBe(appOrigin);
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    await t.shell.checkSessionNow();
    expect(t.shell.currentSession()).toMatchObject({ ludyUrl: appOrigin, apiUrl: apiOrigin });
    await t.shell.openLudy();
    expect(t.opened[1]).toBe(appOrigin);
    await t.shell.signOut();
    const probeRequests = t.requests.filter((r) => new URL(r.url).pathname === '/assets/connect-meta.json');
    const apiRequests = t.requests.filter((r) => new URL(r.url).pathname !== '/assets/connect-meta.json');
    expect(probeRequests).toEqual([{ url: `${appOrigin}/assets/connect-meta.json`, method: 'GET', hasAuth: false }]);
    expect(apiRequests.length).toBeGreaterThanOrEqual(4);
    for (const req of apiRequests) {
      expect(new URL(req.url).origin).toBe(apiOrigin);
    }
    expect(apiRequests.some((r) => r.url === `${apiOrigin}/api/config`)).toBe(true);
    expect(apiRequests.some((r) => r.url === `${apiOrigin}/api/extension/token`)).toBe(true);
    expect(apiRequests.some((r) => r.url === `${apiOrigin}/api/extension/me`)).toBe(true);
    expect(apiRequests.some((r) => r.url === `${apiOrigin}/api/extension/revoke`)).toBe(true);
    t.shell.stop();
  });

  it('fails closed when ludyApiUrl is explicitly null', async () => {
    const t = setup({ config: { ludyUrl: 'https://app.ludy.vn', ludyApiUrl: null } });
    await t.shell.start();
    expect(t.shell.model().configured).toBe(false);
    await t.shell.signIn();
    expect(t.opened).toEqual([]);
    expect(t.requests).toEqual([]);
    expect(t.shell.currentSession()).toBeNull();
    t.shell.stop();
  });
});

describe('shell token check', () => {
  async function signedIn() {
    const t = setup();
    const pending = t.shell.signIn();
    await flush();
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    return t;
  }

  it('a revoked token signs the shell out at its next check and removes the stored token', async () => {
    const t = await signedIn();
    t.setMe(401);
    await t.shell.checkSessionNow();
    expect(t.shell.model().auth.kind).toBe('signed-out');
    expect(t.shell.model().notice).toContain('ngắt kết nối');
    expect(t.files.size).toBe(0);
  });

  it('ignores the answer of a check that was in flight when the member signed out', async () => {
    let release: (r: Response) => void = () => {};
    const fetchImpl: FetchLike = async (url) => {
      if (String(url).endsWith('/assets/connect-meta.json')) return json(404, {});
      if (String(url).endsWith('/api/config')) return json(200, {});
      if (String(url).endsWith('/api/extension/token')) return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' });
      if (String(url).endsWith('/api/extension/revoke')) return json(200, { tokenId: 'tid', revoked: true });
      return new Promise<Response>((resolve) => (release = resolve));
    };
    const t = setup({ fetchImpl });
    const pending = t.shell.signIn();
    await flush();
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    const check = t.shell.checkSessionNow();
    await flush();
    await t.shell.signOut();
    release(json(401, {}));
    await check;
    expect(t.shell.model()).toMatchObject({ auth: { kind: 'signed-out' }, notice: null });
  });

  it('keeps the count of recordings kept on this computer when the member signs out (#5860)', async () => {
    const t = await signedIn();
    t.shell.setCaptureState({ pendingRecordings: 2 });
    await t.shell.signOut();
    expect(t.shell.model()).toMatchObject({ auth: { kind: 'signed-out' }, capture: { pendingRecordings: 2, phase: 'idle', enabled: false } });
  });

  it('a server error does not sign out, it only marks the server unreachable', async () => {
    const t = await signedIn();
    t.setMe(503);
    await t.shell.checkSessionNow();
    expect(t.shell.model().auth).toMatchObject({ kind: 'signed-in', online: false });
    t.setMe(200);
    await t.shell.checkSessionNow();
    expect(t.shell.model().auth).toMatchObject({ kind: 'signed-in', online: true });
  });

  it('a new process picks the stored session up and signs out at start when the token was revoked meanwhile', async () => {
    const first = await signedIn();
    const second = setup();
    for (const [k, v] of first.files) second.files.set(k, v);
    second.setMe(401);
    await second.shell.start();
    expect(second.shell.model().auth.kind).toBe('signed-out');
    expect(second.files.size).toBe(0);
    const third = setup();
    for (const [k, v] of first.files) third.files.set(k, v);
    await third.shell.start();
    expect(third.shell.model().auth).toMatchObject({ kind: 'signed-in', orgSlug: 'acme' });
    expect(third.timers).toHaveLength(1);
    expect(SESSION_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000);
  });

  it('signing out revokes the token on the server best-effort and clears it locally', async () => {
    const t = await signedIn();
    await t.shell.signOut();
    expect(t.requests.some((r) => r.method === 'POST' && r.url === `${LUDY}/api/extension/revoke`)).toBe(true);
    expect(t.shell.model().auth.kind).toBe('signed-out');
    expect(t.files.size).toBe(0);

    // Offline or server errors during revoke never block local sign-out.
    const offline = setup({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/extension/token')) return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' });
        if (String(url).endsWith('/api/extension/revoke')) throw new Error('network down');
        return json(200, {});
      },
    });
    const pending = offline.shell.signIn();
    await flush();
    offline.answer({ code: CODE, org: 'acme' });
    await pending;
    await offline.shell.signOut();
    expect(offline.shell.model().auth.kind).toBe('signed-out');
    expect(offline.files.size).toBe(0);
  });
});

describe('shell update checks', () => {
  it('propagates verified update availability to the tray model and triggers quitAndInstall only on restart', async () => {
    const feed = 'https://updates.example.vn/desktop';
    const payload = Buffer.from('verified-shell-update-nupkg');
    const sha1 = createHash('sha1').update(payload).digest('hex');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const thumb = 'e'.repeat(40);
    const stagingDir = mkdtempSync(join(tmpdir(), 'ludy-shell-upd-'));
    tempDirs.push(stagingDir);
    const calls: string[] = [];
    let events: UpdaterEvents | null = null;
    const autoUpdater: AutoUpdaterLike = {
      setFeedURL: (url) => void calls.push(`feed:${url}`),
      checkForUpdates: () => void calls.push('check'),
      quitAndInstall: () => void calls.push('quitAndInstall'),
      subscribe: (e) => {
        events = e;
      },
    };
    const updateFetch: FetchLike = async (url) => {
      const s = String(url);
      if (s.endsWith('/RELEASES')) {
        return new Response(`${sha1.toUpperCase()} LudyDesktop-0.1.1-full.nupkg ${payload.length}\n`, { status: 200 });
      }
      if (s.endsWith('/release-manifest.json')) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            product: 'ludy-desktop',
            platform: 'win32',
            arch: 'x64',
            version: '0.1.1',
            signed: true,
            signing: { algorithm: 'sha256', timestampServer: 'http://timestamp.digicert.com', publisherThumbprint: thumb },
            installer: { file: 'LudyDesktop-Setup.exe', sha256: 'a'.repeat(64), size: 9000 },
            packages: [{ file: 'LudyDesktop-0.1.1-full.nupkg', kind: 'full', version: '0.1.1', sha1, sha256, size: payload.length }],
          }),
          { status: 200 },
        );
      }
      if (s.endsWith(`/${RELEASE_MANIFEST_SCRIPT_FILENAME}`)) {
        return new Response('# signed manifest script', { status: 200 });
      }
      if (s.endsWith('/LudyDesktop-0.1.1-full.nupkg')) {
        return new Response(payload, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };
    const files = new Map<string, Uint8Array>();
    const store = createSessionStore({
      file: 's.bin',
      box: { isAvailable: () => true, encrypt: (p) => Buffer.from(p), decrypt: (b) => Buffer.from(b).toString('utf8') },
      io: { read: async (p) => files.get(p) ?? null, write: async (p, d) => void files.set(p, d), remove: async (p) => void files.delete(p) },
    });
    const updater = createUpdater({
      updater: autoUpdater,
      feedUrl: feed,
      supported: true,
      fetch: updateFetch,
      allowedOrigin: 'https://updates.example.vn',
      expectedPublisherThumbprint: thumb,
      currentVersion: '0.1.0',
      stagingDir,
      verifySignedManifest: async () => undefined,
      verifySignedPackage: async () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const shell = createShell({
      config: { ludyUrl: LUDY, updateUrl: feed, problems: [] },
      store,
      updater,
      fetch: async () => json(200, {}),
      openExternal: async () => undefined,
      deviceName: 'Ludy Desktop, Windows, TEST',
      setInterval: () => 0,
      clearInterval: () => undefined,
    });

    await shell.start();
    await waitUntil(() => calls.length === 2);
    expect(calls[0]).toMatch(/^feed:http:\/\/127\.0\.0\.1:\d+$/);
    expect(calls[1]).toBe('check');
    events!.available();
    expect(shell.model().update).toEqual({ kind: 'downloading' });
    events!.downloaded('0.1.1');
    expect(shell.model().update).toEqual({ kind: 'ready', version: '0.1.1' });
    const tray = describeTray(shell.model());
    expect(tray.icon).toBe('update');
    expect(tray.items.some((item) => item.kind === 'action' && item.id === 'restart')).toBe(true);
    expect(calls).not.toContain('quitAndInstall');
    expect(shell.restartForUpdate()).toBe(true);
    expect(calls.at(-1)).toBe('quitAndInstall');
    shell.stop();
  });

  it('fails closed when shell.checkForUpdates sees an unsigned production manifest', async () => {
    const feed = 'https://updates.example.vn/desktop';
    const sha1 = '1'.repeat(40);
    const thumb = 'e'.repeat(40);
    const stagingDir = mkdtempSync(join(tmpdir(), 'ludy-shell-unsigned-'));
    tempDirs.push(stagingDir);
    const calls: string[] = [];
    const autoUpdater: AutoUpdaterLike = {
      setFeedURL: (url) => void calls.push(`feed:${url}`),
      checkForUpdates: () => void calls.push('check'),
      quitAndInstall: () => void calls.push('quitAndInstall'),
      subscribe: () => undefined,
    };
    const unsignedFetch: FetchLike = async (url) => {
      if (String(url).endsWith('/RELEASES')) {
        return new Response(`${sha1} LudyDesktop-0.1.1-full.nupkg 5000\n`, { status: 200 });
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          product: 'ludy-desktop',
          platform: 'win32',
          arch: 'x64',
          version: '0.1.1',
          signed: false,
          signing: { algorithm: 'sha256', timestampServer: null, publisherThumbprint: null },
          installer: { file: 'LudyDesktop-Setup.exe', sha256: 'a'.repeat(64), size: 9000 },
          packages: [{ file: 'LudyDesktop-0.1.1-full.nupkg', kind: 'full', version: '0.1.1', sha1, sha256: 'b'.repeat(64), size: 5000 }],
        }),
        { status: 200 },
      );
    };
    const files = new Map<string, Uint8Array>();
    const store = createSessionStore({
      file: 's.bin',
      box: { isAvailable: () => true, encrypt: (p) => Buffer.from(p), decrypt: (b) => Buffer.from(b).toString('utf8') },
      io: { read: async (p) => files.get(p) ?? null, write: async (p, d) => void files.set(p, d), remove: async (p) => void files.delete(p) },
    });
    const updater = createUpdater({
      updater: autoUpdater,
      feedUrl: feed,
      supported: true,
      fetch: unsignedFetch,
      expectedPublisherThumbprint: thumb,
      stagingDir,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const shell = createShell({
      config: { ludyUrl: LUDY, updateUrl: feed, problems: [] },
      store,
      updater,
      fetch: async () => json(200, {}),
      openExternal: async () => undefined,
      deviceName: 'Ludy Desktop, Windows, TEST',
      setInterval: () => 0,
      clearInterval: () => undefined,
    });

    shell.checkForUpdates();
    await waitUntil(() => shell.model().update.kind === 'failed');
    expect(shell.model().update.kind).toBe('failed');
    expect((shell.model().update as { kind: 'failed'; message: string }).message).toMatch(/signed/i);
    expect(calls).toEqual([]);
    expect(shell.restartForUpdate()).toBe(false);
    shell.stop();
  });

  it('requests notifications and notes scopes cleanly and exposes D3 capability flags on currentSession()', async () => {
    const t = setup({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/config')) {
          return json(200, { modules: ['notes'], meetingsDesktopCapture: false, uploads: 'direct' });
        }
        if (String(url).endsWith('/api/extension/token')) {
          return json(200, {
            token: TOKEN,
            tokenId: 'tid',
            orgId: 'oid',
            userId: 'uid-1',
            scopes: ['notifications', 'notes'],
            expiresAt: '2027-02-01T00:00:00.000Z',
          });
        }
        return json(200, {
          tokenId: 'tid',
          orgId: 'oid',
          userId: 'uid-1',
          client: 'desktop',
          scopes: ['notifications', 'notes'],
          expiresAt: '2027-02-01T00:00:00.000Z',
          features: { meetings: false, agenda: false, notes: true },
        });
      },
    });
    const pending = t.shell.signIn();
    await flush();
    const connectUrl = new URL(t.opened[0]!);
    expect(connectUrl.searchParams.get('scope')).toBe('notifications notes');
    t.answer({ code: CODE, org: 'acme' });
    await pending;
    expect(t.shell.currentSession()).toMatchObject({
      orgId: 'oid',
      userId: 'uid-1',
      notificationsEnabled: true,
      notesEnabled: true,
      d3ReconnectNeeded: false,
    });
    await t.shell.checkSessionNow();
    expect(t.shell.currentSession()?.userId).toBe('uid-1');
    t.shell.stop();
  });

  it('preserves signed-in auth state if loopback listener fails during reconnectForCapture (#6597)', async () => {
    let failLoopback = false;
    const files = new Map<string, Uint8Array>();
    const io: FileIO = { read: async (p) => files.get(p) ?? null, write: async (p, d) => void files.set(p, d), remove: async (p) => void files.delete(p) };
    const box: SecretBox = {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain),
      decrypt: (blob) => Buffer.from(blob).toString('utf8'),
    };
    const store = createSessionStore({ file: 's.bin', box, io });
    let answer: (value: Awaited<LoopbackListener['result']>) => void = () => {};
    const updater = createUpdater({
      updater: { setFeedURL: () => undefined, checkForUpdates: () => undefined, quitAndInstall: () => undefined, subscribe: () => undefined },
      feedUrl: null,
      supported: false,
    });
    const shell = createShell({
      config: { ludyUrl: LUDY, updateUrl: null, problems: [] },
      store,
      updater,
      fetch: async (url) => {
        if (String(url).endsWith('/api/config')) return json(200, { desktopSignIn: true, meetingsDesktopCapture: true, uploads: 'direct', modules: ['meetings'] });
        if (String(url).endsWith('/api/extension/token')) return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' });
        return json(200, { client: 'desktop', scopes: [], features: { meetings: true, agenda: false, notes: false } });
      },
      openExternal: async () => undefined,
      deviceName: 'Ludy Desktop, Windows, PC',
      startLoopback: async () => {
        if (failLoopback) throw new Error('EADDRINUSE');
        return {
          redirectUri: 'http://127.0.0.1:5555/ludy-desktop/callback',
          result: new Promise((resolve) => (answer = resolve)),
          close: () => answer({ error: 'closed' }),
        };
      },
      newPkce: () => ({ verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), state: 'state-x' }),
      setInterval: () => 0,
      clearInterval: () => undefined,
    });

    const pending = shell.signIn();
    await flush();
    answer({ code: CODE, org: 'acme' });
    await pending;
    expect(shell.model().auth).toEqual({ kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true });

    failLoopback = true;
    await shell.reconnectForCapture();
    expect(shell.model().auth).toEqual({ kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true });
    expect(shell.model().notice).toContain('Máy chủ Ludy trả lời không như mong đợi');
    expect(shell.currentSession()).not.toBeNull();
    shell.stop();
  });

  it('probes /assets/connect-meta.json strictly and switches between /connect and legacy /-/extension/connect (#8612)', async () => {
    expect(
      await probeUnifiedConnect(async () => json(200, { connectPath: '/connect', donePath: '/connect/done' }), LUDY),
    ).toBe(true);
    expect(await probeUnifiedConnect(async () => json(404, {}), LUDY)).toBe(false);
    expect(
      await probeUnifiedConnect(async () => new Response('not-json', { status: 200 }), LUDY),
    ).toBe(false);
    expect(
      await probeUnifiedConnect(
        async () => json(200, { connectPath: '//evil.example/connect', donePath: '/connect/done' }),
        LUDY,
      ),
    ).toBe(false);
    expect(
      await probeUnifiedConnect(async () => json(200, { connectPath: '/connect', donePath: '/other' }), LUDY),
    ).toBe(false);
    expect(
      await probeUnifiedConnect(async () => {
        throw new Error('network down');
      }, LUDY),
    ).toBe(false);

    // Unified server: opens /connect and configures loopback doneRedirectBase to /connect/done.
    const unified = setup({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/assets/connect-meta.json')) {
          return json(200, { connectPath: '/connect', donePath: '/connect/done' });
        }
        if (String(url).endsWith('/api/config')) return json(200, { desktopSignIn: true });
        if (String(url).endsWith('/api/extension/token')) {
          return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' });
        }
        return json(200, { client: 'desktop' });
      },
    });
    const unifiedSignIn = unified.shell.signIn();
    await flush();
    expect(new URL(unified.opened[0]!).pathname).toBe('/connect');
    expect(unified.loopbackCalls[0]?.doneRedirectBase).toBe(`${LUDY}/connect/done`);
    unified.answer({ code: CODE, org: 'acme' });
    await unifiedSignIn;
    unified.shell.stop();

    // Legacy server (404 on connect-meta.json): falls back to /-/extension/connect with no doneRedirectBase.
    const legacy = setup();
    const legacySignIn = legacy.shell.signIn();
    await flush();
    expect(new URL(legacy.opened[0]!).pathname).toBe('/-/extension/connect');
    expect(legacy.loopbackCalls[0]?.doneRedirectBase).toBeUndefined();
    legacy.answer({ code: CODE, org: 'acme' });
    await legacySignIn;
    legacy.shell.stop();
  });
});
