// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for unified public org subdomain helpers (#13922, docs/plan/public-org-subdomain.md).
import { describe, expect, it } from 'vitest';
import { RESERVED_ORG_SLUGS } from '../src/org-slug.ts';
import {
  ROADMAP_DEFAULT_BOARD_SENTINEL,
  buildPublicPortalUrl,
  isValidPublicSubdomainBase,
  mapOrgSubdomainPath,
  normalizePublicSubdomainBase,
  parseOrgSubdomainHost,
} from '../src/public-org-subdomain.ts';

describe('public-org-subdomain helpers (#13922)', () => {
  it('includes all newly reserved system subdomain labels (#13922, #13954)', () => {
    for (const label of [
      'beta',
      'beta-api',
      'beta-app',
      'billing',
      'cdn',
      'cloud',
      'dev',
      'mail',
      'preview',
      'staging',
      'test',
      'ws',
    ]) {
      expect(RESERVED_ORG_SLUGS, label).toContain(label);
    }
  });

  it('validates and normalizes DNS base suffixes strictly', () => {
    expect(normalizePublicSubdomainBase('ludy.vn')).toBe('ludy.vn');
    expect(normalizePublicSubdomainBase('LUDY.SO')).toBe('ludy.so');
    expect(normalizePublicSubdomainBase('portal.example.co.uk')).toBe('portal.example.co.uk');
    expect(isValidPublicSubdomainBase('ludy.vn')).toBe(true);

    for (const bad of [
      '',
      'localhost',
      'ludy',
      '.ludy.vn',
      'ludy.vn.',
      'ludy..vn',
      '*.ludy.vn',
      'https://ludy.vn',
      'http://ludy.vn',
      'ludy.vn/path',
      'ludy.vn:443',
      'ludy.vn?a=1',
      'ludy.vn#frag',
      `${'user'}@${'ludy.vn'}`,
      'ludy.vn,ludy.so',
      ' ludy.vn',
      'ludy.vn ',
      '127.0.0.1',
      'ludy.vn\n',
      '-bad.vn',
      'bad-.vn',
    ]) {
      expect(normalizePublicSubdomainBase(bad), bad).toBeNull();
      expect(isValidPublicSubdomainBase(bad), bad).toBe(false);
    }
  });

  it('parses single-label org subdomain hosts and blocks spoofing attempts', () => {
    const bases = ['ludy.vn', 'ludy.so'] as const;
    expect(parseOrgSubdomainHost('dos.ludy.vn', bases)).toEqual({ orgSlug: 'dos', base: 'ludy.vn' });
    expect(parseOrgSubdomainHost('DOS.LUDY.SO', bases)).toEqual({ orgSlug: 'dos', base: 'ludy.so' });
    expect(parseOrgSubdomainHost('cong-ty-abc.ludy.vn', bases)).toEqual({ orgSlug: 'cong-ty-abc', base: 'ludy.vn' });
    // Longest-suffix-first matching works regardless of config order while rejecting deeper nesting.
    expect(parseOrgSubdomainHost('dos.portal.ludy.vn', ['ludy.vn', 'portal.ludy.vn'])).toEqual({
      orgSlug: 'dos',
      base: 'portal.ludy.vn',
    });
    expect(parseOrgSubdomainHost('dos.portal.ludy.vn', ['portal.ludy.vn', 'ludy.vn'])).toEqual({
      orgSlug: 'dos',
      base: 'portal.ludy.vn',
    });
    expect(parseOrgSubdomainHost('a.b.portal.ludy.vn', ['ludy.vn', 'portal.ludy.vn'])).toBeNull();

    for (const spoof of [
      '',
      'ludy.vn',
      'dos.ludy.vn.',
      '.dos.ludy.vn',
      'a.b.ludy.vn',
      'app.evil.ludy.vn',
      'dos.evil.ludy.vn',
      'dos.ludy.vn.evil.com',
      'dos.ludy.com',
      'dos.ludy.vn:443',
      'dos.ludy.vn/roadmap',
      'dos.ludy.vn\\roadmap',
      `${'evil'}@${'dos.ludy.vn'}`,
      'dos.ludy.vn?next=/',
      'dos.ludy.vn#frag',
      'dos.ludy.vn,other.ludy.vn',
      ' dos.ludy.vn',
      'dos.ludy.vn ',
      'dos.ludy.vn\r\n',
      'xn--dos-abc.ludy.vn',
      'a--b.ludy.vn',
      'x.ludy.vn',
      `${'a'.repeat(49)}.ludy.vn`,
      'dos\u200b.ludy.vn',
    ]) {
      expect(parseOrgSubdomainHost(spoof, bases), spoof).toBeNull();
    }

    for (const reserved of RESERVED_ORG_SLUGS) {
      expect(parseOrgSubdomainHost(`${reserved}.ludy.vn`, bases), reserved).toBeNull();
    }
  });

  it('maps exact Section 3 public paths and blocks non-public/deferred/cross-org paths', () => {
    expect(mapOrgSubdomainPath('dos', '/roadmap')).toEqual({
      kind: 'spa',
      targetPath: '/-/roadmap/dos',
      defaultRoadmapBoard: true,
    });
    expect(mapOrgSubdomainPath('dos', '/roadmap/')).toEqual({
      kind: 'spa',
      targetPath: '/-/roadmap/dos',
      defaultRoadmapBoard: true,
    });
    expect(mapOrgSubdomainPath('dos', '/roadmap/main')).toEqual({
      kind: 'spa',
      targetPath: '/-/roadmap/dos/main',
    });
    expect(mapOrgSubdomainPath('dos', '/book/tu-van-30p')).toEqual({
      kind: 'spa',
      targetPath: '/-/b/dos/tu-van-30p',
    });
    expect(mapOrgSubdomainPath('dos', '/careers')).toEqual({
      kind: 'spa',
      targetPath: '/careers/dos',
    });
    expect(mapOrgSubdomainPath('dos', '/help')).toEqual({
      kind: 'spa',
      targetPath: '/-/help/dos',
    });
    expect(mapOrgSubdomainPath('dos', '/help/huong-dan-bat-dau')).toEqual({
      kind: 'spa',
      targetPath: '/-/help/dos/huong-dan-bat-dau',
    });
    expect(mapOrgSubdomainPath('dos', '/sign')).toEqual({
      kind: 'spa',
      targetPath: '/-/sign/p/dos',
    });
    expect(mapOrgSubdomainPath('dos', '/assets/h/app.abc123.js')).toEqual({
      kind: 'asset',
      targetPath: '/assets/h/app.abc123.js',
    });
    expect(mapOrgSubdomainPath('dos', '/favicon.svg')).toEqual({
      kind: 'asset',
      targetPath: '/favicon.svg',
    });

    // Org-matched public APIs and zero-tenant-data SPA bootstrap config.
    expect(mapOrgSubdomainPath('dos', '/api/config')).toEqual({
      kind: 'api',
      targetPath: '/api/config',
    });
    expect(mapOrgSubdomainPath('dos', `/api/projects/public-roadmap/dos/${ROADMAP_DEFAULT_BOARD_SENTINEL}`)).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/-',
    });
    expect(mapOrgSubdomainPath('dos', '/api/projects/public-roadmap/dos/main')).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/main',
    });
    expect(mapOrgSubdomainPath('dos', '/api/projects/public-roadmap/dos/main/otp/request')).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/main/otp/request',
    });
    expect(mapOrgSubdomainPath('dos', '/api/projects/public-roadmap/dos/main/otp/verify')).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/main/otp/verify',
    });
    expect(mapOrgSubdomainPath('dos', '/api/projects/public-roadmap/dos/main/ideas')).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/main/ideas',
    });
    expect(mapOrgSubdomainPath('dos', '/api/projects/public-roadmap/dos/main/votes')).toEqual({
      kind: 'api',
      targetPath: '/api/projects/public-roadmap/dos/main/votes',
    });
    expect(mapOrgSubdomainPath('dos', '/api/booking/dos/tu-van-30p')).toEqual({
      kind: 'api',
      targetPath: '/api/booking/dos/tu-van-30p',
    });
    expect(mapOrgSubdomainPath('dos', '/api/hr/careers/dos')).toEqual({
      kind: 'api',
      targetPath: '/api/hr/careers/dos',
    });
    expect(mapOrgSubdomainPath('dos', '/api/hr/careers/dos/01950000-0000-7000-8000-000000000001/apply')).toEqual({
      kind: 'api',
      targetPath: '/api/hr/careers/dos/01950000-0000-7000-8000-000000000001/apply',
    });
    expect(mapOrgSubdomainPath('dos', '/api/help-center/dos')).toEqual({
      kind: 'api',
      targetPath: '/api/help-center/dos',
    });
    expect(mapOrgSubdomainPath('dos', '/api/help-center/dos/articles/faq-1')).toEqual({
      kind: 'api',
      targetPath: '/api/help-center/dos/articles/faq-1',
    });
    expect(mapOrgSubdomainPath('dos', '/api/help-center/dos/articles/faq-1/vote')).toEqual({
      kind: 'api',
      targetPath: '/api/help-center/dos/articles/faq-1/vote',
    });
    expect(mapOrgSubdomainPath('dos', '/api/help-center/dos/inquiry')).toEqual({
      kind: 'api',
      targetPath: '/api/help-center/dos/inquiry',
    });
    expect(mapOrgSubdomainPath('dos', '/api/sign/public-hub/dos')).toEqual({
      kind: 'api',
      targetPath: '/api/sign/public-hub/dos',
    });

    // Denied: cross-org API paths, sentinel mutations, deferred /bio, workspace routes, traversal.
    for (const denied of [
      '/',
      '/login',
      '/settings',
      '/o/dos/overview',
      '/bio',
      '/bio/dos',
      '/auth/v1/token',
      '/mcp',
      '/api/rpc',
      '/api/rpc/me/get',
      '/api/config/extra',
      '/api/projects/public-roadmap/other/main',
      '/api/projects/public-roadmap/dos/-/votes',
      '/api/projects/public-roadmap/dos/-/ideas',
      '/api/projects/public-roadmap/dos/-/otp/request',
      '/api/projects/public-roadmap/dos/-/otp/verify',
      '/api/booking/other/tu-van-30p',
      '/api/hr/careers/other',
      '/api/help-center/other',
      '/api/sign/public-hub/other',
      '/api/sign/hub/dos',
      '/roadmap/main/extra',
      '/roadmap/-',
      '/help/a/b',
      '/book/a/b',
      '/sign/extra',
      '/assets/../secret',
      '/assets/%2e%2e/secret',
      '//evil.example/roadmap',
      '/roadmap?embed=1',
      '/roadmap#hash',
    ]) {
      expect(mapOrgSubdomainPath('dos', denied), denied).toBeNull();
    }

    // Invalid or reserved orgSlug fails closed.
    expect(mapOrgSubdomainPath('admin', '/roadmap')).toBeNull();
    expect(mapOrgSubdomainPath('DOS', '/roadmap')).toBeNull();
    expect(mapOrgSubdomainPath('a--b', '/roadmap')).toBeNull();
  });

  it('builds subdomain URLs when configured and falls back cleanly when unset', () => {
    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn/',
        orgSlug: 'DOS',
        subdomainBase: 'ludy.vn',
        portalPath: '/roadmap/main',
        fallbackPath: '/-/roadmap/dos/main',
      }),
    ).toBe('https://dos.ludy.vn/roadmap/main');

    expect(
      buildPublicPortalUrl({
        origin: 'http://localhost:8080/',
        orgSlug: 'dos',
        subdomainBase: undefined,
        portalPath: '/roadmap/main',
        fallbackPath: '/-/roadmap/dos/main',
      }),
    ).toBe('http://localhost:8080/-/roadmap/dos/main');

    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'billing',
        subdomainBase: 'ludy.vn',
        portalPath: '/roadmap',
        fallbackPath: '/-/roadmap/billing/main',
      }),
    ).toBe('https://app.ludy.vn/-/roadmap/billing/main');

    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'dos',
        subdomainBase: 'https://*.ludy.vn',
        portalPath: '/careers',
        fallbackPath: '/careers/dos',
      }),
    ).toBe('https://app.ludy.vn/careers/dos');

    // Backslashes and whitespace/control chars fail closed.
    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'dos',
        subdomainBase: 'ludy.vn',
        portalPath: '/\\evil.example',
        fallbackPath: '/-/roadmap/dos/main',
      }),
    ).toBe('https://app.ludy.vn/-/roadmap/dos/main');
    expect(
      buildPublicPortalUrl({
        origin: 'https://app.ludy.vn',
        orgSlug: 'dos',
        subdomainBase: undefined,
        portalPath: '/roadmap',
        fallbackPath: '/bad path\n',
      }),
    ).toBe('https://app.ludy.vn/');
  });
});
