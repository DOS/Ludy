// SPDX-License-Identifier: AGPL-3.0-only
// The Ludy extension's sign-in request: what the page accepts, where it sends the code, and how long it keeps a request
// while the member signs in (#2582, ADR-0047 point 10).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_CLIENT_ID } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  PENDING_CONNECT_TTL_MS,
  connectRedirect,
  filterScopesForModules,
  forgetConnect,
  forgetDesktopSignInOff,
  isDesktopSignInOffRequest,
  parseConnectRequest,
  pendingConnect,
  pendingDesktopSignInOff,
  rememberConnect,
  rememberDesktopSignInOff,
} from '../src/lib/extension-connect.ts';

const mockConfig = vi.hoisted(() => ({
  current: {
    extensionIds: [] as string[],
    modules: ['kernel', 'meetings'],
    desktopSignIn: true,
    meetingsDesktopCapture: false,
  },
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: { me: { get: { queryOptions: () => ({ queryKey: ['me', 'get'], queryFn: () => Promise.reject(new Error('not fetched')) }) } } },
  apiFetch: () => Promise.reject(new Error('not fetched')),
  errorMessage: String,
  takeOrgLeftNotice: () => null,
}));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => mockConfig.current,
}));

const { ExtensionConnectPage } = await import('../src/routes/extension-connect.tsx');

const EXTENSION = 'abcdefghijklmnopabcdefghijklmnop';
const ALLOWED = [EXTENSION];
const REDIRECT = `https://${EXTENSION}.chromiumapp.org/ludy`;
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const query = (over: Record<string, string | undefined> = {}) => {
  const params = new URLSearchParams();
  const all: Record<string, string | undefined> = { code_challenge: CHALLENGE, code_challenge_method: 'S256', redirect_uri: REDIRECT, state: 'st_1-A', scope: 'meetings', device: 'Chrome  trên máy bàn', ...over };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) params.set(k, v);
  return `?${params.toString()}`;
};

describe('parseConnectRequest', () => {
  it('accepts the extension\'s request and tidies its device name', () => {
    expect(parseConnectRequest(query(), ALLOWED)).toEqual({ client: 'extension', extensionId: EXTENSION, codeChallenge: CHALLENGE, redirect: REDIRECT, state: 'st_1-A', scopes: ['meetings'], deviceName: 'Chrome trên máy bàn' });
    expect(parseConnectRequest(query({ scope: undefined }), ALLOWED)?.scopes).toEqual(['meetings']);
    // The agenda scope (B2) rides with meetings: both is fine, agenda alone is not a request.
    expect(parseConnectRequest(query({ scope: 'meetings agenda' }), ALLOWED)?.scopes).toEqual(['agenda', 'meetings']);
    expect(parseConnectRequest(query({ scope: 'notes' }), ALLOWED)?.scopes).toEqual(['notes']);
    expect(parseConnectRequest(query({ scope: 'meetings agenda notes' }), ALLOWED)?.scopes).toEqual(['agenda', 'meetings', 'notes']);
    expect(parseConnectRequest(query({ scope: 'notes agenda' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ scope: 'agenda' }), ALLOWED)).toBeNull();
    expect(filterScopesForModules(['agenda', 'meetings', 'notes'], ['notes'])).toEqual(['notes']);
    expect(filterScopesForModules(['agenda', 'meetings', 'notes'], ['meetings'])).toEqual(['agenda', 'meetings']);
    expect(filterScopesForModules(['agenda', 'meetings', 'notes'], ['crm'])).toEqual([]);
    expect(filterScopesForModules(['agenda', 'notes'], ['notes'])).toEqual(['notes']);
    expect(parseConnectRequest(query({ device: undefined }), ALLOWED)?.deviceName).toBe('');
    expect(parseConnectRequest(query({ device: 'x'.repeat(200) }), ALLOWED)?.deviceName).toHaveLength(80);
  });

  it('refuses a redirect that is not an extension\'s, a bad challenge, method, state or scope', () => {
    for (const redirect of [
      'https://evil.example/ludy',
      `http://${EXTENSION}.chromiumapp.org/`,
      `https://${EXTENSION}.chromiumapp.org.evil.example/`,
      `https://${EXTENSION}x.chromiumapp.org/`,
      `https://${EXTENSION.toUpperCase()}.chromiumapp.org/`,
      `https://${'q'.repeat(32)}.chromiumapp.org/`,
      `https://user@${EXTENSION}.chromiumapp.org/`,
      `https://${EXTENSION}.chromiumapp.org/a?b=c`,
      `https://${EXTENSION}.chromiumapp.org`,
    ]) {
      expect(parseConnectRequest(query({ redirect_uri: redirect }), ALLOWED), redirect).toBeNull();
    }
    expect(parseConnectRequest(query({ code_challenge: 'short' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ code_challenge_method: 'plain' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ code_challenge_method: undefined }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ state: '' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ state: 'a b' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ scope: 'meetings crm' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ scope: 'notifications' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ scope: 'meetings notifications' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ scope: '' }), ALLOWED)).toBeNull();
    expect(parseConnectRequest('', ALLOWED)).toBeNull();
  });
});

describe('the extension page address of a tab sign-in (#4662)', () => {
  const PAGE = `chrome-extension://${EXTENSION}/connected.html`;

  it('accepts the landing page of an allowed extension, and only that page', () => {
    const request = parseConnectRequest(query({ redirect_uri: PAGE }), ALLOWED);
    expect(request).toMatchObject({ client: 'extension', extensionId: EXTENSION, redirect: PAGE });
    for (const redirect of [
      `chrome-extension://${EXTENSION}/popup.html`,
      `chrome-extension://${EXTENSION}/connected.html?x=1`,
      `chrome-extension://${EXTENSION}/connected.html#x`,
      `chrome-extension://${EXTENSION}/connected.html/`,
      `chrome-extension://${EXTENSION}/a/connected.html`,
      `chrome-extension://${EXTENSION}`,
      `chrome-extension://${'q'.repeat(32)}/connected.html`,
      `chrome-extension://${EXTENSION.toUpperCase()}/connected.html`,
      `chrome-extension://${EXTENSION}x/connected.html`,
      `chrome-extension://user@${EXTENSION}/connected.html`,
      `chrome-extension://${EXTENSION}.evil.example/connected.html`,
      `moz-extension://${EXTENSION}/connected.html`,
      `http://${EXTENSION}/connected.html`,
    ]) {
      expect(parseConnectRequest(query({ redirect_uri: redirect }), ALLOWED), redirect).toBeNull();
    }
  });

  it('an extension the deployment does not list does not get the code in this form either', () => {
    const other = 'ponmlkjihgfedcbaponmlkjihgfedcba'.slice(0, 32);
    expect(parseConnectRequest(query({ redirect_uri: `chrome-extension://${other}/connected.html` }), ALLOWED)).toBeNull();
    expect(parseConnectRequest(query({ redirect_uri: `chrome-extension://${other}/connected.html` }), [other])?.extensionId).toBe(other);
  });

  it('sends the code, the org and the state to the landing page, or the refusal, and keeps the request while the member signs in', () => {
    const request = parseConnectRequest(query({ redirect_uri: PAGE }), ALLOWED)!;
    expect(connectRedirect(request, { code: 'crc_x', org: 'acme' })).toBe(`${PAGE}?code=crc_x&org=acme&state=st_1-A`);
    expect(connectRedirect(request, { error: 'access_denied' })).toBe(`${PAGE}?error=access_denied&state=st_1-A`);
  });
});

describe('connectRedirect', () => {
  it('sends the code, the org and the state back to the extension, or the refusal', () => {
    const request = parseConnectRequest(query(), ALLOWED)!;
    expect(connectRedirect(request, { code: 'crc_x', org: 'acme' })).toBe(`${REDIRECT}?code=crc_x&org=acme&state=st_1-A`);
    expect(connectRedirect(request, { error: 'access_denied' })).toBe(`${REDIRECT}?error=access_denied&state=st_1-A`);
  });

  it('includes sanitized org_name when provided and omits it when absent or blank (#7089)', () => {
    const request = parseConnectRequest(query(), ALLOWED)!;
    const withName = new URL(connectRedirect(request, { code: 'crc_x', org: 'cong-ty-abc', orgName: '  Công ty\u0000 ABC\n\u007f  ' }));
    expect(withName.searchParams.get('org')).toBe('cong-ty-abc');
    expect(withName.searchParams.get('org_name')).toBe('Công ty ABC');
    expect(withName.searchParams.get('state')).toBe('st_1-A');

    const longName = new URL(connectRedirect(request, { code: 'crc_x', org: 'acme', orgName: 'A'.repeat(150) }));
    expect(longName.searchParams.get('org_name')).toBe('A'.repeat(120));

    for (const blank of [undefined, '', '   ', '\u0000\n\t\u007f']) {
      const omitted = new URL(connectRedirect(request, { code: 'crc_x', org: 'acme', orgName: blank }));
      expect(omitted.searchParams.has('org_name')).toBe(false);
    }
  });
});

describe('the allow-list of extension ids (#2740)', () => {
  it('refuses a well-formed chromiumapp.org address of an extension the deployment does not list', () => {
    const other = 'ponmlkjihgfedcbaponmlkjihgfedcba'.slice(0, 32).padEnd(32, 'p');
    expect(parseConnectRequest(query({ redirect_uri: `https://${other}.chromiumapp.org/ludy` }), ALLOWED)).toBeNull();
    // An empty list (an EXTENSION_IDS setting cannot make one; this is the fail-closed shape) refuses every extension.
    expect(parseConnectRequest(query(), [])).toBeNull();
    expect(parseConnectRequest(query({ redirect_uri: `https://${other}.chromiumapp.org/ludy` }), [other, EXTENSION])?.extensionId).toBe(other);
  });

  it('drops a kept request whose extension left the list', () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    const request = parseConnectRequest(query(), ALLOWED)!;
    rememberConnect(request, 1_700_000_000_000);
    expect(pendingConnect([], 1_700_000_000_000)).toBeNull();
  });
});

describe('the request kept while the member signs in', () => {
  const store = new Map<string, string>();
  const original = globalThis.sessionStorage;
  beforeEach(() => {
    store.clear();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
  });
  afterEach(() => Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: original }));

  it('keeps it for ten minutes in this tab, then forgets it', () => {
    const request = parseConnectRequest(query(), ALLOWED)!;
    const now = 1_700_000_000_000;
    rememberConnect(request, now);
    expect(pendingConnect(ALLOWED, now + 1000)).toEqual(request);
    expect(pendingConnect(ALLOWED, now + PENDING_CONNECT_TTL_MS)).toBeNull();
    expect(store.size).toBe(0);
    rememberConnect(request, now);
    forgetConnect();
    expect(pendingConnect(ALLOWED, now)).toBeNull();
  });

  it('keeps a request for an extension page address (#4662) the same way, and checks it again as the address was checked', () => {
    const request = parseConnectRequest(query({ redirect_uri: `chrome-extension://${EXTENSION}/connected.html` }), ALLOWED)!;
    const now = 1_700_000_000_000;
    rememberConnect(request, now);
    expect(pendingConnect(ALLOWED, now + 1000)).toEqual(request);
    // The extension left the list while the member signed in, or storage was changed to another page of the extension: dropped.
    expect(pendingConnect([], now + 1000)).toBeNull();
    store.set('ludy-pending-extension-connect', JSON.stringify({ request: { ...request, redirect: `chrome-extension://${EXTENSION}/popup.html` }, savedAt: now }));
    expect(pendingConnect(ALLOWED, now + 1000)).toBeNull();
  });

  it('checks what storage holds as it checked the address', () => {
    store.set('ludy-pending-extension-connect', JSON.stringify({ request: { extensionId: EXTENSION, codeChallenge: CHALLENGE, redirect: 'https://evil.example/', state: 's', scopes: ['meetings'], deviceName: '' }, savedAt: Date.now() }));
    expect(pendingConnect(ALLOWED)).toBeNull();
    store.set('ludy-pending-extension-connect', 'not json');
    expect(pendingConnect(ALLOWED)).toBeNull();
    const request = parseConnectRequest(query(), ALLOWED)!;
    const now = 1_700_000_000_000;
    store.set('crove-pending-extension-connect', JSON.stringify({ request, savedAt: now }));
    expect(pendingConnect(ALLOWED, now + 1000)).toEqual(request);
    expect(store.has('ludy-pending-extension-connect')).toBe(true);
    expect(store.has('crove-pending-extension-connect')).toBe(false);
  });
});

describe('Ludy Desktop sign-in (ADR-0055 slice 2, #4515)', () => {
  const LOOPBACK = 'http://127.0.0.1:49152/ludy-desktop/callback';
  const desktop = (over: Record<string, string | undefined> = {}) => query({ client: 'desktop', redirect_uri: LOOPBACK, scope: undefined, device: 'Ludy Desktop, Windows', ...over });

  it('accepts a loopback request with no scope, bound to the reserved desktop id, whatever the extension list holds', () => {
    expect(parseConnectRequest(desktop(), [])).toEqual({
      client: 'desktop',
      extensionId: DESKTOP_CLIENT_ID,
      codeChallenge: CHALLENGE,
      redirect: LOOPBACK,
      state: 'st_1-A',
      scopes: [],
      deviceName: 'Ludy Desktop, Windows',
    });
    // Least privilege: when desktop capture is off, meetings/agenda stay refused while notes/notifications are allowed (#4886).
    for (const scope of ['meetings', 'agenda', 'meetings agenda', 'crm']) expect(parseConnectRequest(desktop({ scope }), []), scope).toBeNull();
    expect(parseConnectRequest(desktop({ scope: 'notifications' }), [])?.scopes).toEqual(['notifications']);
    expect(parseConnectRequest(desktop({ scope: 'notes notifications' }), [])?.scopes).toEqual(['notes', 'notifications']);
  });

  it('allows meetings and agenda for Ludy Desktop only when desktop capture is enabled, alongside notes and notifications', () => {
    expect(parseConnectRequest(desktop(), [], { desktopCapture: true })?.scopes).toEqual([]);
    expect(parseConnectRequest(desktop({ scope: 'meetings' }), [], { desktopCapture: true })?.scopes).toEqual(['meetings']);
    expect(parseConnectRequest(desktop({ scope: 'meetings agenda' }), [], { desktopCapture: true })?.scopes).toEqual(['agenda', 'meetings']);
    expect(parseConnectRequest(desktop({ scope: 'notes' }), [], { desktopCapture: true })?.scopes).toEqual(['notes']);
    expect(parseConnectRequest(desktop({ scope: 'notifications' }), [], { desktopCapture: true })?.scopes).toEqual(['notifications']);
    expect(parseConnectRequest(desktop({ scope: 'meetings agenda notes notifications' }), [], { desktopCapture: true })?.scopes).toEqual([
      'agenda',
      'meetings',
      'notes',
      'notifications',
    ]);
    for (const scope of ['agenda', 'crm']) {
      expect(parseConnectRequest(desktop({ scope }), [], { desktopCapture: true }), scope).toBeNull();
    }
    const scoped = parseConnectRequest(desktop({ scope: 'meetings' }), [], { desktopCapture: true })!;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    rememberConnect(scoped, 1_700_000_000_000);
    expect(pendingConnect([], 1_700_000_000_500, { desktopCapture: true })).toEqual(scoped);
    rememberConnect(scoped, 1_700_000_000_000);
    expect(pendingConnect([], 1_700_000_000_500)).toBeNull();
  });

  it('refuses a redirect that is not exactly the loopback callback, and any other client', () => {
    for (const redirect of [
      'http://127.0.0.1:49152/other',
      'http://127.0.0.1:49152/ludy-desktop/callback?x=1',
      'http://localhost:49152/ludy-desktop/callback',
      'http://127.0.0.2:49152/ludy-desktop/callback',
      'https://127.0.0.1:49152/ludy-desktop/callback',
      'http://127.0.0.1/ludy-desktop/callback',
      'http://127.0.0.1:80/ludy-desktop/callback',
      'http://127.0.0.1:65536/ludy-desktop/callback',
      'http://user@127.0.0.1:49152/ludy-desktop/callback',
      'http://127.0.0.1:49152@evil.example/ludy-desktop/callback',
      'https://evil.example/ludy-desktop/callback',
      REDIRECT,
    ]) {
      expect(parseConnectRequest(desktop({ redirect_uri: redirect }), []), redirect).toBeNull();
    }
    expect(parseConnectRequest(desktop({ client: 'mobile' }), [])).toBeNull();
    expect(parseConnectRequest(desktop({ code_challenge_method: 'plain' }), [])).toBeNull();
    expect(parseConnectRequest(desktop({ state: '' }), [])).toBeNull();
    // A loopback redirect without the desktop marker is not an extension's request.
    expect(parseConnectRequest(query({ redirect_uri: LOOPBACK }), ALLOWED)).toBeNull();
  });

  it('sends the code back to the loopback address and keeps the marker while the member signs in', () => {
    const request = parseConnectRequest(desktop(), [])!;
    expect(connectRedirect(request, { code: 'crc_x', org: 'acme' })).toBe(`${LOOPBACK}?code=crc_x&org=acme&state=st_1-A`);
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    rememberConnect(request, 1_700_000_000_000);
    expect(pendingConnect([], 1_700_000_000_500)).toEqual(request);
  });

  it('refuses desktop requests when desktopSignIn is false while keeping browser extensions working (#4586)', () => {
    expect(parseConnectRequest(desktop(), [], { desktopSignIn: false })).toBeNull();
    expect(parseConnectRequest(desktop({ scope: 'meetings' }), [], { desktopSignIn: false, desktopCapture: true })).toBeNull();
    expect(parseConnectRequest(query(), ALLOWED, { desktopSignIn: false })?.extensionId).toBe(EXTENSION);

    const request = parseConnectRequest(desktop(), [], { desktopSignIn: true })!;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    rememberConnect(request, 1_700_000_000_000);
    expect(pendingConnect([], 1_700_000_000_500, { desktopSignIn: false })).toBeNull();
  });

  it('tracks desktopSignIn=false requests and renders the desktop_sign_in_off notice instead of generic lost (#5588)', () => {
    const store = new Map<string, string>();
    const original = globalThis.sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    try {
      expect(isDesktopSignInOffRequest(desktop(), { desktopSignIn: false })).toBe(true);
      expect(isDesktopSignInOffRequest('?client=desktop', { desktopSignIn: false })).toBe(true);
      expect(isDesktopSignInOffRequest(desktop(), { desktopSignIn: true })).toBe(false);
      expect(isDesktopSignInOffRequest(desktop())).toBe(false);
      expect(isDesktopSignInOffRequest(query(), { desktopSignIn: false })).toBe(false);
      expect(isDesktopSignInOffRequest('?client=mobile', { desktopSignIn: false })).toBe(false);

      const now = 1_700_000_000_000;
      rememberDesktopSignInOff(now);
      expect(pendingDesktopSignInOff(now + 1000, { desktopSignIn: false })).toBe(true);
      expect(pendingDesktopSignInOff(now + PENDING_CONNECT_TTL_MS, { desktopSignIn: false })).toBe(false);
      rememberDesktopSignInOff(now);
      expect(pendingDesktopSignInOff(now + 1000, { desktopSignIn: true })).toBe(false);
      rememberDesktopSignInOff(now);
      forgetDesktopSignInOff();
      expect(pendingDesktopSignInOff(now + 1000, { desktopSignIn: false })).toBe(false);

      const Page: ComponentType<{ initialSearch?: string }> = ExtensionConnectPage;
      const renderConnect = (locale: 'vi' | 'en', initialSearch: string) =>
        renderToStaticMarkup(
          createElement(QueryClientProvider, {
            client: new QueryClient(),
            children: createElement(IntlProvider, {
              locale,
              messages: catalog(locale),
              children: createElement(Page, { initialSearch }),
            }),
          }),
        );

      mockConfig.current = { extensionIds: ALLOWED, modules: ['kernel', 'meetings'], desktopSignIn: false, meetingsDesktopCapture: false };
      for (const search of [desktop(), '?client=desktop']) {
        const htmlVi = renderConnect('vi', search);
        expect(htmlVi, search).toContain('Kết nối ứng dụng máy tính Ludy');
        expect(htmlVi, search).toContain('Đăng nhập từ Ludy Desktop hiện đang tắt trên máy chủ này.');
        expect(htmlVi, search).not.toContain('Yêu cầu kết nối không hợp lệ hoặc đã hết hạn');

        const htmlEn = renderConnect('en', search);
        expect(htmlEn, search).toContain('Connect the Ludy desktop app');
        expect(htmlEn, search).toContain('Signing in from Ludy Desktop is currently turned off on this server.');
        expect(htmlEn, search).not.toContain('This connection request is not valid or has expired');
      }

      // Persisted state after beforeLoad strips the query string also renders the desktop_sign_in_off notice.
      rememberDesktopSignInOff(Date.now());
      const htmlStored = renderConnect('vi', '');
      expect(htmlStored).toContain('Kết nối ứng dụng máy tính Ludy');
      expect(htmlStored).toContain('Đăng nhập từ Ludy Desktop hiện đang tắt trên máy chủ này.');
      forgetDesktopSignInOff();

      // Malformed non-desktop requests still show the generic lost message when desktopSignIn is false.
      expect(renderConnect('vi', '?client=mobile')).toContain('Yêu cầu kết nối không hợp lệ hoặc đã hết hạn');

      // Malformed desktop requests when desktopSignIn is on still show the generic lost message.
      mockConfig.current = { extensionIds: ALLOWED, modules: ['kernel', 'meetings'], desktopSignIn: true, meetingsDesktopCapture: false };
      const htmlMalformedOn = renderConnect('vi', '?client=desktop');
      expect(htmlMalformedOn).toContain('Yêu cầu kết nối không hợp lệ hoặc đã hết hạn');
      expect(htmlMalformedOn).not.toContain('Đăng nhập từ Ludy Desktop hiện đang tắt trên máy chủ này.');
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: original });
    }
  });
});
