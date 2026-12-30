// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for unified public org subdomains (#13922, docs/plan/public-org-subdomain.md):
// - PUBLIC_SUBDOMAIN_BASE and PUBLIC_SUBDOMAIN_ALIASES validate strictly and fail boot closed.
// - Authoritative host parser rejects nested subdomains, punycode, forbidden chars, trailing dots, ports, and reserved slugs.
// - Rewritten paths enforce hostSlug === pathSlug and return opaque null for /login, /settings, /api/rpc, /bio, and sentinel mutations.
// - Reserved slug mirror in apps/desktop stays strictly identical to RESERVED_ORG_SLUGS.
// - Every Set-Cookie formatter in apps/kernel remains strictly host-only (zero Domain= attribute).
// - buildPublicPortalUrl falls back to origin + fallbackPath when subdomainBase is unset (self-hosted docker compose up).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  RESERVED_ORG_SLUGS,
  buildPublicPortalUrl,
  mapOrgSubdomainPath,
  parseOrgSubdomainHost,
} from '@ludy/kernel-contract';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { loadConfig, publicSubdomainBases } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import {
  resolveDefaultPublicRoadmapBoard,
} from '../../src/projects-public-roadmap.ts';
import {
  formatClearNoteShareSessionCookie,
  formatClearWikiShareSessionCookie,
  formatNoteShareSessionSetCookie,
  formatWikiShareSessionSetCookie,
} from '../../src/notes-share-link.ts';
import {
  formatClearPortalSessionCookie,
  formatPortalSessionSetCookie,
} from '../../src/projects-portal.ts';

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  WEB_DIST: '/nonexistent',
};

const DESKTOP_WINDOW_PATH = fileURLToPath(
  new URL('../../../../apps/desktop/src/workspace-window.ts', import.meta.url),
);
const OAUTH_SERVER_PATH = fileURLToPath(new URL('../../src/oauth-server.ts', import.meta.url));
const PORTAL_PATH = fileURLToPath(new URL('../../src/projects-portal.ts', import.meta.url));
const NOTES_SHARE_PATH = fileURLToPath(new URL('../../src/notes-share-link.ts', import.meta.url));

describe('public org subdomain security invariants (#13922)', () => {
  it('validates PUBLIC_SUBDOMAIN_BASE and PUBLIC_SUBDOMAIN_ALIASES strictly at boot', () => {
    const unset = loadConfig({ ...BASE_ENV, PUBLIC_URL: 'http://localhost:8080' });
    expect(unset.PUBLIC_SUBDOMAIN_BASE).toBeUndefined();
    expect(unset.PUBLIC_SUBDOMAIN_ALIASES).toEqual([]);
    expect(publicSubdomainBases(unset)).toEqual([]);

    const configured = loadConfig({
      ...BASE_ENV,
      PUBLIC_URL: 'https://api.ludy.vn',
      AUTH_UPSTREAM_URL: 'http://auth:9999',
      PUBLIC_SUBDOMAIN_BASE: 'LUDY.VN',
      PUBLIC_SUBDOMAIN_ALIASES: 'ludy.so, ludy.vn, portal.ludy.vn',
    });
    expect(configured.PUBLIC_SUBDOMAIN_BASE).toBe('ludy.vn');
    expect(publicSubdomainBases(configured)).toEqual(['ludy.vn', 'ludy.so', 'portal.ludy.vn']);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        PUBLIC_URL: 'https://api.ludy.vn',
        AUTH_UPSTREAM_URL: 'http://auth:9999',
        PUBLIC_SUBDOMAIN_ALIASES: 'ludy.so',
      }),
    ).toThrow(/PUBLIC_SUBDOMAIN_ALIASES requires PUBLIC_SUBDOMAIN_BASE/);

    for (const bad of [
      '*.ludy.vn',
      '.ludy.vn',
      'ludy.vn.',
      'https://ludy.vn',
      'ludy.vn/path',
      'ludy.vn:443',
      'localhost',
      '127.0.0.1',
    ]) {
      expect(() => loadConfig({ ...BASE_ENV, PUBLIC_SUBDOMAIN_BASE: bad }), bad).toThrow(/PUBLIC_SUBDOMAIN_BASE/);
      expect(
        () => loadConfig({ ...BASE_ENV, PUBLIC_SUBDOMAIN_BASE: 'ludy.vn', PUBLIC_SUBDOMAIN_ALIASES: bad }),
        bad,
      ).toThrow(/PUBLIC_SUBDOMAIN_ALIASES/);
    }
  });

  it('rejects host spoofing, nested subdomains, punycode, forbidden chars, and forged x-forwarded-host', () => {
    const bases = ['ludy.vn', 'ludy.so'] as const;
    const spoofedHosts = [
      'a.b.ludy.vn',
      'app.evil.ludy.vn',
      'xn--ludy-abc.ludy.vn',
      'dos--corp.ludy.vn',
      `${'evil'}@${'dos.ludy.vn'}`,
      'dos.ludy.vn/roadmap',
      'dos.ludy.vn\\roadmap',
      'dos.ludy.vn,other.ludy.vn',
      'dos.ludy.vn:8080',
      'dos.ludy.vn.',
      ' dos.ludy.vn',
      'dos.ludy.vn ',
      'dos.ludy.other',
      'dos.ludy.vn.attacker.test',
    ];
    for (const host of spoofedHosts) {
      expect(parseOrgSubdomainHost(host, bases), host).toBeNull();
    }

    // Passing a forged comma-separated X-Forwarded-Host header value never resolves an org subdomain.
    expect(parseOrgSubdomainHost('dos.ludy.vn, victim.ludy.vn', bases)).toBeNull();
    expect(parseOrgSubdomainHost('victim.ludy.vn', ['ludy.vn'])).toEqual({
      orgSlug: 'victim',
      base: 'ludy.vn',
    });

    // hostSlug !== pathSlug is always denied across all allowlisted public API prefixes.
    const crossOrgPaths = [
      '/api/projects/public-roadmap/other/main',
      '/api/projects/public-roadmap/other/main/otp/request',
      '/api/projects/public-roadmap/other/main/otp/verify',
      '/api/projects/public-roadmap/other/main/ideas',
      '/api/projects/public-roadmap/other/main/votes',
      '/api/booking/other/call-30',
      '/api/hr/careers/other',
      '/api/hr/careers/other/01950000-0000-7000-8000-000000000001/apply',
      '/api/help-center/other',
      '/api/help-center/other/articles/faq-1',
      '/api/help-center/other/articles/faq-1/vote',
      '/api/help-center/other/inquiry',
      '/api/sign/public-hub/other',
    ];
    for (const path of crossOrgPaths) {
      expect(mapOrgSubdomainPath('dos', path), path).toBeNull();
    }
  });

  it('blocks every RESERVED_ORG_SLUGS entry and keeps apps/desktop mirror identical', () => {
    const bases = ['ludy.vn', 'ludy.so'] as const;
    for (const slug of RESERVED_ORG_SLUGS) {
      expect(parseOrgSubdomainHost(`${slug}.ludy.vn`, bases), slug).toBeNull();
      expect(mapOrgSubdomainPath(slug, '/roadmap'), slug).toBeNull();
      expect(
        buildPublicPortalUrl({
          origin: 'https://app.ludy.vn',
          orgSlug: slug,
          subdomainBase: 'ludy.vn',
          portalPath: '/roadmap',
          fallbackPath: `/-/roadmap/${slug}/main`,
        }),
        slug,
      ).toBe(`https://app.ludy.vn/-/roadmap/${slug}/main`);
    }

    const desktopSrc = readFileSync(DESKTOP_WINDOW_PATH, 'utf8');
    const setMatch = /const RESERVED_TOP_LEVEL_SLUGS = new Set\(\[([\s\S]*?)\]\);/.exec(desktopSrc);
    expect(setMatch).not.toBeNull();
    const mirrorSlugs = [...(setMatch?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(new Set(mirrorSlugs)).toEqual(new Set(RESERVED_ORG_SLUGS));
    expect(mirrorSlugs.length).toBe(RESERVED_ORG_SLUGS.length);
  });

  it('keeps all kernel Set-Cookie formatters strictly host-only with zero Domain= attribute', () => {
    const samples = [
      formatPortalSessionSetCookie('tok', 3600, true),
      formatPortalSessionSetCookie('tok', 3600, false),
      formatClearPortalSessionCookie(true),
      formatClearPortalSessionCookie(false),
      formatNoteShareSessionSetCookie('tok', 3600, true),
      formatNoteShareSessionSetCookie('tok', 3600, false),
      formatClearNoteShareSessionCookie(true),
      formatClearNoteShareSessionCookie(false),
      formatWikiShareSessionSetCookie('tok', 3600, true),
      formatWikiShareSessionSetCookie('tok', 3600, false),
      formatClearWikiShareSessionCookie(true),
      formatClearWikiShareSessionCookie(false),
    ];
    for (const cookie of samples) {
      expect(cookie).not.toMatch(/;\s*domain\s*=/i);
      expect(cookie).toMatch(/;\s*HttpOnly/i);
      expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    }

    for (const filePath of [PORTAL_PATH, NOTES_SHARE_PATH, OAUTH_SERVER_PATH]) {
      const src = readFileSync(filePath, 'utf8');
      expect(src, filePath).not.toMatch(/;\s*Domain\s*=/i);
      expect(src, filePath).not.toMatch(/\bdomain\s*:\s*['"`]\./i);
    }
  });

  it('returns opaque 404 on default roadmap sentinel when projects is unavailable or returns null', async () => {
    const tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-subdomain-web-'));
    writeFileSync(join(tmpWebDist, 'index.html'), '<!doctype html><html><body>Ludy</body></html>', 'utf8');
    try {
      const config = loadConfig({ ...BASE_ENV, PUBLIC_URL: 'http://localhost:8080', WEB_DIST: tmpWebDist });
      const activeBoard = {
        orgId: '01950000-0000-7000-8000-000000000001',
        boardId: '01950000-0000-7000-8000-000000000002',
        boardSlug: 'feedback',
        origins: ['https://portal.example.com'],
        voterEmailHash: null,
        hasSubscriber: false,
      };
      const buildApp = (opts: { installed: boolean; entitled: boolean; resolved: unknown }) =>
        createHttpApp({
          config,
          runtime: {
            installed: (mod: string) => mod === 'kernel' || (opts.installed && mod === 'projects'),
            modules: () => (opts.installed ? ['kernel', 'projects'] : ['kernel']),
            orgless: async (fn: (db: unknown) => Promise<unknown>) =>
              fn({
                getExecutor: () => ({
                  transformQuery: (node: unknown) => node,
                  compileQuery: (node: unknown) => ({ query: node, sql: JSON.stringify(node), parameters: [] }),
                  executeQuery: async (compiled: { sql: string }) => {
                    if (compiled.sql.includes('public_roadmap_resolve_board')) {
                      return { rows: [{ resolved: opts.resolved }] };
                    }
                    return {
                      rows: [
                        {
                          view: opts.resolved
                            ? {
                                orgId: activeBoard.orgId,
                                board: {
                                  id: activeBoard.boardId,
                                  slug: activeBoard.boardSlug,
                                  title: 'Feedback',
                                  description: null,
                                  allowSubmissions: true,
                                  allowVoting: true,
                                  requireModeration: true,
                                  orgName: 'DOS',
                                },
                                viewer: { verified: false, maskedEmail: null, notifyOnShip: false },
                                items: [],
                                announcements: [],
                              }
                            : null,
                        },
                      ],
                    };
                  },
                }),
              }),
          } as unknown as Runtime,
          store: {} as BlobStore,
          authenticate: async () => {
            throw new DomainError('UNAUTHENTICATED', 401, 'no session');
          },
          pool: {} as pg.Pool,
          aiEnabled: false,
          billing: { entitlements: async () => (opts.entitled ? ['full'] : []) },
        });

      const appMissing = buildApp({ installed: true, entitled: true, resolved: null });
      const missingDefault = await appMissing.request('/api/projects/public-roadmap/no-such-org/-');
      expect(missingDefault.status).toBe(404);
      expect(missingDefault.headers.get('cache-control')).toBe('no-store');
      expect(missingDefault.headers.get('referrer-policy')).toBe('no-referrer');
      expect(missingDefault.headers.get('x-content-type-options')).toBe('nosniff');

      const missingSpa = await appMissing.request('/-/roadmap/no-such-org?embed=1');
      expect(missingSpa.status).toBe(404);
      expect(missingSpa.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // Unentitled org with an active DB board MUST still get opaque 404 and frame-ancestors 'none'.
      const appUnentitled = buildApp({ installed: true, entitled: false, resolved: activeBoard });
      expect((await appUnentitled.request('/api/projects/public-roadmap/dos/-')).status).toBe(404);
      const unentitledSpa = await appUnentitled.request('/-/roadmap/dos?embed=1');
      expect(unentitledSpa.status).toBe(404);
      expect(unentitledSpa.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

      // Entitled org with active board redirects /-/roadmap/dos?embed=1 -> concrete /-/roadmap/dos/feedback?embed=1,
      // emits validated CSP frame-ancestors, strips X-Frame-Options, and still blocks sentinel mutations.
      const appLive = buildApp({ installed: true, entitled: true, resolved: activeBoard });
      const liveDefault = await appLive.request('/api/projects/public-roadmap/dos/-');
      expect(liveDefault.status).toBe(200);
      expect(((await liveDefault.json()) as { board: { slug: string } }).board.slug).toBe('feedback');

      const liveSpa = await appLive.request('/-/roadmap/dos?embed=1');
      expect(liveSpa.status).toBe(302);
      expect(liveSpa.headers.get('location')).toBe('/-/roadmap/dos/feedback?embed=1');
      expect(liveSpa.headers.get('content-security-policy')).toContain('frame-ancestors https://portal.example.com');
      expect(liveSpa.headers.get('x-frame-options')).toBeNull();

      const mutationOnSentinel = await appLive.request('/api/projects/public-roadmap/dos/-/votes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'upvote' }),
      });
      expect(mutationOnSentinel.status).toBe(404);

      const appModuleOff = buildApp({ installed: false, entitled: true, resolved: activeBoard });
      // Helper itself returns null when projects is not installed; HTTP route is unmounted so /api/* fails closed with 401.
      const moduleOffRuntime = {
        installed: () => false,
        orgless: async () => {
          throw new Error('should not query DB when projects is not installed');
        },
      } as unknown as Runtime;
      expect(await resolveDefaultPublicRoadmapBoard(moduleOffRuntime, { entitlements: async () => ['full'] }, 'dos')).toBeNull();
      expect((await appModuleOff.request('/api/projects/public-roadmap/dos/-')).status).toBe(401);
      const moduleOffSpa = await appModuleOff.request('/-/roadmap/dos?embed=1');
      expect(moduleOffSpa.status).toBe(404);
      expect(moduleOffSpa.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    } finally {
      rmSync(tmpWebDist, { recursive: true, force: true });
    }
  });

  it('prefers pretty subdomain URL when configured and falls back cleanly when unset', () => {
    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'dos',
        subdomainBase: 'ludy.vn',
        portalPath: '/help/bat-dau',
        fallbackPath: '/-/help/dos/bat-dau',
      }),
    ).toBe('https://dos.ludy.vn/help/bat-dau');

    expect(
      buildPublicPortalUrl({
        origin: 'http://localhost:8080',
        orgSlug: 'dos',
        subdomainBase: undefined,
        portalPath: '/help/bat-dau',
        fallbackPath: '/-/help/dos/bat-dau',
      }),
    ).toBe('http://localhost:8080/-/help/dos/bat-dau');
  });
});
