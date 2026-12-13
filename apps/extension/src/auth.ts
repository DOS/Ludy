// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in through the app (ADR-0047 point 10, M8 #2582): the extension opens the Ludy sign-in in a browser tab (or, as a fallback, a
// window) with its PKCE challenge, the member approves one org there, and the app returns to the extension's redirect address with a
// one-time code, which the extension trades for its token (src/signin.ts). The password and the app's session never reach the extension.
import { ludyUrl, parseAddress } from './ludy-address.ts';
import { FEATURES } from './features.ts';
import { signInScopes } from './agenda.ts';

const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export interface Pkce {
  verifier: string;
  challenge: string;
  state: string;
}

export async function newPkce(): Promise<Pkce> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge, state: b64url(crypto.getRandomValues(new Uint8Array(16))) };
}

// Conservative fallback for older deployments without `modules` in /api/config or stalled config discovery (#3742):
// requesting only `meetings` preserves sign-in compatibility on pre-notes servers.
export const FALLBACK_EXTENSION_SCOPES = ['meetings'] as const;

export const LEGACY_CONNECT_PATH = '/-/extension/connect';
export const UNIFIED_CONNECT_PATH = '/connect';
export const UNIFIED_DONE_PATH = '/connect/done';
const CONNECT_META_TIMEOUT_MS = 2_000;

export type ConnectFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Probes the configured Ludy App origin for `/assets/connect-meta.json` (`credentials: 'omit'`, `redirect: 'error'`)
 * so the extension upgrades automatically to `/connect` + `/connect/done` without requiring extra host permissions
 * and falls back safely to `/-/extension/connect` against older live deployments (#8624).
 */
export async function probeUnifiedConnect(
  appAddress: string,
  fetchImpl: ConnectFetchLike = (input, init) => fetch(input, init),
): Promise<boolean> {
  try {
    const parsed = parseAddress(appAddress, { allowLoopbackIp: true });
    if ('problem' in parsed || parsed.origin !== appAddress) return false;
    const metaUrl = ludyUrl(parsed.origin, '/assets/connect-meta.json');
    const response = await fetchImpl(metaUrl, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(CONNECT_META_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      return false;
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return body?.connectPath === UNIFIED_CONNECT_PATH && body?.donePath === UNIFIED_DONE_PATH;
  } catch {
    return false;
  }
}

export function buildConnectDoneUrl(appAddress: string, status: 'ok' | 'denied'): string | null {
  try {
    const parsed = parseAddress(appAddress, { allowLoopbackIp: true });
    if ('problem' in parsed || parsed.origin !== appAddress) return null;
    const base = ludyUrl(parsed.origin, UNIFIED_DONE_PATH);
    return `${base}?client=extension&status=${status}`;
  } catch {
    return null;
  }
}

export function resolveSignInScopes(availableModules: readonly string[] | undefined | null): readonly string[] {
  if (!availableModules) return FALLBACK_EXTENSION_SCOPES;
  const matched = FEATURES.map((f) => f.scope).filter((scope) => availableModules.includes(scope));
  return matched.length > 0 ? matched : FALLBACK_EXTENSION_SCOPES;
}

// `withAgenda`: the member chose to see their next meetings (B2), so the consent page also lists the agenda scope; the plain sign-in never asks for it.
export function connectUrl(
  address: string,
  pkce: Pkce,
  redirectUri: string,
  deviceName: string,
  withAgenda = false,
  featureScopes: readonly string[] = FEATURES.map((f) => f.scope),
  connectPath: string = LEGACY_CONNECT_PATH,
): string {
  const requested = featureScopes.length > 0 ? featureScopes : FALLBACK_EXTENSION_SCOPES;
  const params = new URLSearchParams({
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    redirect_uri: redirectUri,
    state: pkce.state,
    scope: signInScopes(requested, withAgenda).join(' '),
    device: deviceName,
  });
  const safePath = connectPath === UNIFIED_CONNECT_PATH ? UNIFIED_CONNECT_PATH : LEGACY_CONNECT_PATH;
  return `${ludyUrl(address, safePath)}?${params.toString()}`;
}

// Strip ASCII control characters, trim whitespace, and cap length for org display names coming from redirect params or /me.
export function sanitizeOrgName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += raw[i];
  }
  return out.trim().slice(0, 120);
}

// The code and org slug the window came back with, or why not. A different state is another flow's answer: refused.
export function parseConnectResult(returnedUrl: string, pkce: Pkce, redirectUri: string): { code: string; org: string; orgName?: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(returnedUrl);
  } catch {
    return { error: 'invalid' };
  }
  // Scheme, host and path, not url.origin: an extension page (chrome-extension://<id>/connected.html) has no origin in every URL parser.
  if (`${url.protocol}//${url.host}${url.pathname}` !== redirectUri || url.searchParams.get('state') !== pkce.state) return { error: 'invalid' };
  const error = url.searchParams.get('error');
  if (error !== null) return { error: error === 'access_denied' ? 'access_denied' : 'invalid' };
  const code = url.searchParams.get('code');
  const org = url.searchParams.get('org');
  if (!code || !org) return { error: 'invalid' };
  const orgName = sanitizeOrgName(url.searchParams.get('org_name'));
  return { code, org, ...(orgName ? { orgName } : {}) };
}

export function deviceName(userAgent: string): string {
  const browser = /Edg\//.test(userAgent) ? 'Edge' : 'Chrome';
  const os = /Windows/.test(userAgent) ? 'Windows' : /Mac OS X/.test(userAgent) ? 'macOS' : /Linux/.test(userAgent) ? 'Linux' : 'máy tính';
  return `Tiện ích Ludy, ${browser} trên ${os}`;
}
