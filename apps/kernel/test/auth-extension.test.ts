// SPDX-License-Identifier: AGPL-3.0-only
// The extension token's credential format, its route list and the edge's scope check (#2582, ADR-0047 point 10).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ExtensionClient } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import {
  EXTENSION_ROUTES,
  EXTENSION_TOKEN_PREFIX,
  authorizeExtensionRoute,
  hashExtensionSecret,
  isExtensionBearer,
  matchExtensionRoute,
  newExtensionCode,
  newExtensionToken,
  refuseOutsideScopes,
  wellFormedChallenge,
  wellFormedExtensionCode,
  wellFormedVerifier,
} from '../src/auth-extension.ts';

const ID = '0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('extension secrets', () => {
  it('makes 256-bit tokens and codes of their own kind, hashed with SHA-256 and never equal', () => {
    const token = newExtensionToken();
    const code = newExtensionCode();
    expect(token.value).toMatch(/^crx_[A-Za-z0-9_-]{43}$/);
    expect(code.value).toMatch(/^crc_[A-Za-z0-9_-]{43}$/);
    expect(token.hash).toEqual(createHash('sha256').update(token.value).digest());
    expect(token.hash).toHaveLength(32);
    expect(hashExtensionSecret(token.value)).toEqual(token.hash);
    expect(newExtensionToken().value).not.toBe(token.value);
    expect(isExtensionBearer(token.value)).toBe(true);
    expect(isExtensionBearer(code.value)).toBe(false);
    expect(isExtensionBearer('eyJhbGciOiJIUzI1NiJ9.e30.x')).toBe(false);
    expect(token.value.startsWith(EXTENSION_TOKEN_PREFIX)).toBe(true);
  });

  it('checks the shape of a code, a verifier and a challenge before anything else', () => {
    expect(wellFormedExtensionCode(newExtensionCode().value)).toBe(true);
    expect(wellFormedExtensionCode(newExtensionToken().value)).toBe(false);
    expect(wellFormedExtensionCode(`crc_${'A'.repeat(42)}`)).toBe(false);
    expect(wellFormedExtensionCode(undefined)).toBe(false);
    expect(wellFormedVerifier('v'.repeat(43))).toBe(true);
    expect(wellFormedVerifier('v'.repeat(128))).toBe(true);
    expect(wellFormedVerifier('v'.repeat(42))).toBe(false);
    expect(wellFormedVerifier('v'.repeat(129))).toBe(false);
    expect(wellFormedVerifier(`${'v'.repeat(42)}!`)).toBe(false);
    expect(wellFormedChallenge('A'.repeat(43))).toBe(true);
    expect(wellFormedChallenge('A'.repeat(44))).toBe(false);
  });
});

describe('the routes an extension token may reach', () => {
  it('lists each route with its reason and write classification, the meetings ones with the meetings scope', () => {
    const listed = EXTENSION_ROUTES.map((r) => `${r.method} ${r.path} ${r.scope} write=${r.write}`);
    expect(listed).toEqual([
      'GET /api/extension/me null write=false',
      'POST /api/extension/revoke null write=true',
      'POST /api/rpc/meetings/create meetings write=true',
      'POST /api/rpc/meetings/extensionStatus meetings write=false',
      'POST /api/rpc/meetings/linkTargets meetings write=false',
      'POST /api/rpc/meetings/recordingStopped meetings write=true',
      'POST /api/rpc/meetings/notesAppend meetings write=true',
      'POST /api/rpc/meetings/captureHeartbeat meetings write=true',
      'POST /api/rpc/meetings/agenda/next agenda write=false',
      'POST /api/rpc/meetings/agenda/prep agenda write=false',
      'POST /api/rpc/meetings/captureSuggest agenda write=false',
      'POST /api/rpc/meetings/captureDetachEvent meetings write=true',
      'POST /api/files/uploads meetings write=true',
      'POST /api/meetings/:id/media meetings write=true',
      'POST /api/meetings/:id/live-chunk meetings write=true',
      'POST /api/meetings/:id/live-assemble meetings write=true',
      'POST /api/rpc/notes/clip notes write=true',
      'POST /api/rpc/notes/todos/quickCapture notes write=true',
      'POST /api/rpc/notifications/desktopFeed notifications write=false',
    ]);
    expect(EXTENSION_ROUTES.every((r) => r.why.length > 20)).toBe(true);
    const checked = authorizeExtensionRoute(['notes'], 'POST', '/api/rpc/notes/clip', 'extension');
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.route.write).toBe(true);
    const desktopNotes = authorizeExtensionRoute(['notes'], 'POST', '/api/rpc/notes/clip', 'desktop');
    expect(desktopNotes.ok).toBe(true);
    if (desktopNotes.ok) expect(desktopNotes.route.write).toBe(true);
    const desktopNotify = authorizeExtensionRoute(['notifications'], 'POST', '/api/rpc/notifications/desktopFeed', 'desktop');
    expect(desktopNotify.ok).toBe(true);
    if (desktopNotify.ok) expect(desktopNotify.route.write).toBe(false);
  });

  it('matches a listed method and path exactly, with one UUID for an id', () => {
    expect(matchExtensionRoute('POST', `/api/meetings/${ID}/media`)?.scope).toBe('meetings');
    expect(matchExtensionRoute('POST', `/api/meetings/${ID}/live-chunk`)?.scope).toBe('meetings');
    expect(matchExtensionRoute('POST', '/api/rpc/notes/clip')?.scope).toBe('notes');
    expect(matchExtensionRoute('POST', '/api/rpc/notes/todos/quickCapture')?.scope).toBe('notes');
    expect(matchExtensionRoute('POST', '/api/rpc/notifications/desktopFeed')?.scope).toBe('notifications');
    expect(matchExtensionRoute('GET', '/api/rpc/notifications/desktopFeed')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notifications/list')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notifications/read')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notifications/mute')).toBeNull();
    expect(matchExtensionRoute('GET', '/api/rpc/notes/clip')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notes/list')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notes/get')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notes/todos/list')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/notes/todos/get')).toBeNull();
    expect(matchExtensionRoute('GET', `/api/meetings/${ID}/live-chunk`)).toBeNull();
    expect(matchExtensionRoute('POST', '/api/meetings/x/live-chunk')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/meetings/x/media')).toBeNull();
    expect(matchExtensionRoute('POST', `/api/meetings/${ID}/media/`)).toBeNull();
    expect(matchExtensionRoute('GET', `/api/meetings/${ID}/audio`)).toBeNull();
    expect(matchExtensionRoute('GET', '/api/extension/me')?.scope).toBeNull();
    expect(matchExtensionRoute('POST', '/api/extension/me')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/extension/revoke')?.scope).toBeNull();
    expect(matchExtensionRoute('POST', '/api/extension/revoke')?.write).toBe(true);
    expect(matchExtensionRoute('GET', '/api/extension/revoke')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/linkTargets')?.scope).toBe('meetings');
    expect(matchExtensionRoute('GET', '/api/rpc/meetings/linkTargets')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/agenda/prep')).toMatchObject({ scope: 'agenda', write: false });
    expect(matchExtensionRoute('GET', '/api/rpc/meetings/agenda/prep')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/agenda/prep/extra')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/notesAppend')).toMatchObject({ scope: 'meetings', write: true });
    expect(matchExtensionRoute('GET', '/api/rpc/meetings/notesAppend')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/notesGet')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/notesSave')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/results/notesGet')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/results/notesSave')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/projects/extensionLinkTargets')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/get')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/create/extra')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/create?x=1'.split('?')[0] ?? '')?.scope).toBe('meetings');
    // A percent sign anywhere is no route: the router would decode it to a path the list does not name.
    expect(matchExtensionRoute('POST', '/api/rpc/meetings%2Fcreate')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/%6deetings/create')).toBeNull();
    expect(matchExtensionRoute('POST', '/api/rpc/meetings/create/../get')).toBeNull();
  });

  it('refuses outside the token\'s scopes with a 403 that names the rule, and passes nothing else', () => {
    const refused = refuseOutsideScopes(['meetings'], 'GET', `/api/meetings/${ID}/audio`, 'extension');
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });
    expect(refuseOutsideScopes(['meetings'], 'POST', '/api/rpc/meetings/create', 'extension')).toBeNull();
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/clip', 'extension')).toBeNull();
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/todos/quickCapture', 'extension')).toBeNull();
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/meetings/create', 'extension')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['meetings'], 'POST', '/api/rpc/notes/clip', 'extension')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/list', 'extension')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['other'], 'POST', '/api/rpc/meetings/create', 'extension')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes([], 'POST', '/api/rpc/meetings/create', 'extension')).toMatchObject({ status: 403 });
    // A route open to any token still needs a token that is valid, which authenticate() has settled before this runs.
    expect(refuseOutsideScopes([], 'GET', '/api/extension/me', 'extension')).toBeNull();
    expect(refuseOutsideScopes([], 'POST', '/api/extension/revoke', 'extension')).toBeNull();
    // Ludy Desktop tokens share meetings, agenda, notes (write-only), and notifications when scoped, and never reach ungranted routes.
    expect(refuseOutsideScopes([], 'GET', '/api/extension/me', 'desktop')).toBeNull();
    expect(refuseOutsideScopes([], 'POST', '/api/extension/revoke', 'desktop')).toBeNull();
    expect(refuseOutsideScopes([], 'POST', '/api/rpc/meetings/create', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes([], 'POST', '/api/rpc/notifications/desktopFeed', 'desktop')).toMatchObject({ status: 403 });
    for (const [method, path] of [
      ['POST', '/api/rpc/meetings/create'],
      ['POST', '/api/rpc/meetings/extensionStatus'],
      ['POST', '/api/rpc/meetings/recordingStopped'],
      ['POST', '/api/rpc/meetings/notesAppend'],
      ['POST', '/api/rpc/meetings/captureHeartbeat'],
      ['POST', '/api/rpc/meetings/captureDetachEvent'],
      ['POST', '/api/files/uploads'],
      ['POST', `/api/meetings/${ID}/media`],
      ['POST', `/api/meetings/${ID}/live-chunk`],
    ] as const) {
      expect(refuseOutsideScopes(['meetings'], method, path, 'desktop'), `${method} ${path}`).toBeNull();
    }
    expect(refuseOutsideScopes(['meetings', 'agenda'], 'POST', '/api/rpc/meetings/agenda/next', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['agenda'], 'POST', '/api/rpc/meetings/agenda/prep', 'extension')).toBeNull();
    expect(refuseOutsideScopes(['agenda'], 'POST', '/api/rpc/meetings/agenda/prep', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['meetings'], 'POST', '/api/rpc/meetings/agenda/prep', 'extension')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/meetings/agenda/prep', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notifications'], 'POST', '/api/rpc/meetings/agenda/prep', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes([], 'POST', '/api/rpc/meetings/agenda/prep', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['agenda'], 'POST', '/api/rpc/meetings/captureSuggest', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['meetings'], 'POST', '/api/rpc/meetings/captureSuggest', 'desktop')).not.toBeNull();
    expect(refuseOutsideScopes(['meetings'], 'GET', `/api/meetings/${ID}/audio`, 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/clip', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/todos/quickCapture', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['notes'], 'POST', '/api/rpc/notes/list', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notifications'], 'POST', '/api/rpc/notifications/desktopFeed', 'desktop')).toBeNull();
    expect(refuseOutsideScopes(['notifications'], 'POST', '/api/rpc/notifications/list', 'desktop')).toMatchObject({ status: 403 });
    expect(refuseOutsideScopes(['notifications'], 'POST', '/api/rpc/notes/clip', 'desktop')).toMatchObject({ status: 403 });
  });

  it('fails closed at runtime when client is not an allowed ExtensionClient (#4690)', () => {
    const invalidClients = [
      undefined as unknown as ExtensionClient,
      'other' as unknown as ExtensionClient,
      '' as unknown as ExtensionClient,
    ];
    const cases = [
      { scopes: ['notes'], method: 'POST', path: '/api/rpc/notes/clip' },
      { scopes: ['meetings'], method: 'POST', path: '/api/rpc/meetings/create' },
      { scopes: [], method: 'GET', path: '/api/extension/me' },
      { scopes: [], method: 'POST', path: '/api/extension/revoke' },
    ] as const;
    for (const invalidClient of invalidClients) {
      for (const { scopes, method, path } of cases) {
        const checked = authorizeExtensionRoute(scopes, method, path, invalidClient);
        expect(checked.ok, `${String(invalidClient)} ${method} ${path}`).toBe(false);
        if (!checked.ok) {
          expect(checked.error).toBeInstanceOf(DomainError);
          expect(checked.error).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });
        }
        const refused = refuseOutsideScopes(scopes, method, path, invalidClient);
        expect(refused, `${String(invalidClient)} ${method} ${path}`).toBeInstanceOf(DomainError);
        expect(refused).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });
      }
    }
  });
});
