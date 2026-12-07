// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  parseBuildArgs,
  resolveDefaultLudyApiUrlArg,
  resolveDefaultLudyUrlArg,
  stampDefaultLudyApiUrl,
  stampDefaultLudyUrl,
} from '../scripts/build.mjs';
import { parseMacPackageArgs } from '../scripts/package-mac.mjs';
import { parsePackageArgs } from '../scripts/package.mjs';
import {
  BUILD_DEFAULT_LUDY_API_URL,
  BUILD_DEFAULT_LUDY_URL,
  loadConfig,
  loadUpdateConfig,
  PACKAGED_DEFAULT_LUDY_API_URL,
  PACKAGED_DEFAULT_LUDY_URL,
  parseLudyUrl,
  parseUpdateUrl,
  resolveDesktopApiUrl,
} from '../src/config.ts';

describe('parseLudyUrl', () => {
  it('keeps the origin of an https address', () => {
    expect(parseLudyUrl('https://ludy.example.vn/')).toEqual({ ok: true, url: 'https://ludy.example.vn' });
    expect(parseLudyUrl(' https://ludy.example.vn:8443 ')).toEqual({ ok: true, url: 'https://ludy.example.vn:8443' });
  });
  it('accepts plain http only for loopback development hosts', () => {
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080', 'http://ludy.localhost']) expect(parseLudyUrl(url).ok).toBe(true);
    for (const url of ['http://ludy.example.vn', 'http://10.0.0.5', 'http://localhost.evil.com']) expect(parseLudyUrl(url).ok).toBe(false);
  });
  it('accepts self-hosted internal HTTPS origins for ludyUrl and refuses other schemes, credentials, paths, queries and junk', () => {
    for (const url of ['https://10.0.0.1', 'https://192.168.1.10', 'https://ludy.internal', 'https://[::ffff:127.0.0.1]']) {
      expect(parseLudyUrl(url).ok, url).toBe(true);
    }
    for (const url of [
      'ftp://ludy.example.vn',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pw@ludy.example.vn',
      'https://ludy.example.vn/app',
      'https://ludy.example.vn/?a=1',
      'https://ludy.example.vn/#x',
      'not a url',
      '',
    ]) {
      expect(parseLudyUrl(url).ok, url).toBe(false);
    }
  });
});

describe('parseUpdateUrl (feed URL validation)', () => {
  it('requires https, except for local test feeds', () => {
    expect(parseUpdateUrl('https://updates.example.vn/ludy-desktop/')).toEqual({ ok: true, url: 'https://updates.example.vn/ludy-desktop' });
    expect(parseUpdateUrl('http://127.0.0.1:4010/feed')).toEqual({ ok: true, url: 'http://127.0.0.1:4010/feed' });
    expect(parseUpdateUrl('http://updates.example.vn/feed').ok).toBe(false);
    expect(parseUpdateUrl('https://u:p@updates.example.vn/feed').ok).toBe(false);
    expect(parseUpdateUrl('https://updates.example.vn/feed?token=1').ok).toBe(false);
  });

  it('blocks SSRF targets, relative traversal, and *.localhost on update feeds', () => {
    for (const bad of [
      'https://169.254.169.254/feed',
      'https://10.0.0.5/feed',
      'https://172.16.0.1/feed',
      'https://192.168.0.1/feed',
      'https://100.64.0.1/feed',
      'https://0.0.0.0/feed',
      'https://127.0.0.1/feed',
      'https://[::1]/feed',
      'https://[fe80::1]/feed',
      'https://[fc00::1]/feed',
      'https://[::ffff:169.254.169.254]/feed',
      'https://metadata.google.internal/feed',
      'https://intranet/feed',
      'http://ludy.localhost/feed',
      '//evil.example/feed',
      'https://updates.example.vn/feed/../other',
    ]) {
      expect(parseUpdateUrl(bad).ok, bad).toBe(false);
    }
  });

  it('resolves relative update paths against ludyUrl and enforces origin pinning', () => {
    expect(parseUpdateUrl('/desktop/win32-x64/', { ludyUrl: 'https://ludy.example.vn' })).toEqual({
      ok: true,
      url: 'https://ludy.example.vn/desktop/win32-x64',
    });
    expect(parseUpdateUrl('/desktop/win32-x64', { ludyUrl: null }).ok).toBe(false);
    expect(parseUpdateUrl('https://cdn.example.vn/feed', { allowedOrigin: 'https://updates.example.vn' }).ok).toBe(false);
    expect(parseUpdateUrl('https://updates.example.vn/feed', { allowedOrigin: 'https://updates.example.vn' })).toEqual({
      ok: true,
      url: 'https://updates.example.vn/feed',
    });
  });
});

describe('loadConfig', () => {
  it('takes the environment over the file and reports what it ignored', () => {
    const config = loadConfig({
      env: { LUDY_URL: 'https://env.example.vn' },
      configFile: JSON.stringify({ ludyUrl: 'https://file.example.vn', updateUrl: 'https://updates.example.vn/feed' }),
    });
    expect(config).toEqual({
      ludyUrl: 'https://env.example.vn',
      ludyApiUrl: 'https://env.example.vn',
      updateUrl: 'https://updates.example.vn/feed',
      problems: [],
    });
  });
  it('has no default address in source/dev runs and no update feed', () => {
    expect(BUILD_DEFAULT_LUDY_URL).toBeNull();
    expect(BUILD_DEFAULT_LUDY_API_URL).toBeNull();
    expect(PACKAGED_DEFAULT_LUDY_URL).toBe('https://app.ludy.vn');
    expect(PACKAGED_DEFAULT_LUDY_API_URL).toBe('https://api.ludy.vn');
    expect(loadConfig({ env: {}, configFile: null })).toEqual({ ludyUrl: null, ludyApiUrl: null, updateUrl: null, problems: [] });
  });
  it('uses packaged default Ludy Cloud URL with precedence LUDY_URL -> config.json -> build default, failing closed on invalid overrides', () => {
    expect(loadConfig({ env: {}, configFile: null, defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL })).toEqual({
      ludyUrl: 'https://app.ludy.vn',
      ludyApiUrl: 'https://api.ludy.vn',
      updateUrl: null,
      problems: [],
    });
    expect(
      loadConfig({
        env: {},
        configFile: JSON.stringify({ updateUrl: 'https://updates.example.vn/feed' }),
        defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
      }),
    ).toEqual({
      ludyUrl: 'https://app.ludy.vn',
      ludyApiUrl: 'https://api.ludy.vn',
      updateUrl: 'https://updates.example.vn/feed',
      problems: [],
    });
    expect(
      loadConfig({
        env: {},
        configFile: JSON.stringify({ ludyUrl: 'https://selfhost.example.vn' }),
        defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
      }),
    ).toEqual({
      ludyUrl: 'https://selfhost.example.vn',
      ludyApiUrl: 'https://selfhost.example.vn',
      updateUrl: null,
      problems: [],
    });
    expect(
      loadConfig({
        env: { LUDY_URL: 'https://env.example.vn' },
        configFile: JSON.stringify({ ludyUrl: 'https://selfhost.example.vn' }),
        defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
      }),
    ).toEqual({
      ludyUrl: 'https://env.example.vn',
      ludyApiUrl: 'https://env.example.vn',
      updateUrl: null,
      problems: [],
    });
    const badEnv = loadConfig({
      env: { LUDY_URL: 'http://bad.example.vn' },
      configFile: null,
      defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
    });
    expect(badEnv.ludyUrl).toBeNull();
    expect(badEnv.ludyApiUrl).toBeNull();
    expect(badEnv.problems).toHaveLength(1);
    const badFileJson = loadConfig({
      env: {},
      configFile: '{nope',
      defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
    });
    expect(badFileJson.ludyUrl).toBeNull();
    expect(badFileJson.ludyApiUrl).toBeNull();
    expect(badFileJson.problems).toHaveLength(1);
    const badFileType = loadConfig({
      env: {},
      configFile: JSON.stringify({ ludyUrl: 123 }),
      defaultLudyUrl: PACKAGED_DEFAULT_LUDY_URL,
    });
    expect(badFileType.ludyUrl).toBeNull();
    expect(badFileType.ludyApiUrl).toBeNull();
    expect(badFileType.problems).toHaveLength(1);
  });
  it('supports split app/API origins via LUDY_API_URL, config.json.ludyApiUrl, and defaultLudyApiUrl, failing closed on invalid API overrides', () => {
    expect(resolveDesktopApiUrl({ ludyUrl: 'https://selfhost.example.vn' })).toBe('https://selfhost.example.vn');
    expect(resolveDesktopApiUrl({ ludyUrl: 'https://app.ludy.vn', ludyApiUrl: 'https://api.ludy.vn' })).toBe('https://api.ludy.vn');
    expect(resolveDesktopApiUrl({ ludyUrl: 'https://app.ludy.vn', ludyApiUrl: null })).toBeNull();

    expect(loadConfig({ env: { LUDY_URL: 'https://app.ludy.vn' }, configFile: null })).toEqual({
      ludyUrl: 'https://app.ludy.vn',
      ludyApiUrl: 'https://api.ludy.vn',
      updateUrl: null,
      problems: [],
    });
    expect(
      loadConfig({
        env: { LUDY_URL: 'https://staging.example.vn', LUDY_API_URL: 'https://api-staging.example.vn/' },
        configFile: JSON.stringify({ ludyApiUrl: 'https://file-api.example.vn' }),
      }),
    ).toEqual({
      ludyUrl: 'https://staging.example.vn',
      ludyApiUrl: 'https://api-staging.example.vn',
      updateUrl: null,
      problems: [],
    });
    expect(
      loadConfig({
        env: {},
        configFile: JSON.stringify({ ludyUrl: 'https://staging.example.vn', ludyApiUrl: 'https://api-staging.example.vn' }),
      }),
    ).toEqual({
      ludyUrl: 'https://staging.example.vn',
      ludyApiUrl: 'https://api-staging.example.vn',
      updateUrl: null,
      problems: [],
    });
    expect(
      loadConfig({
        env: {},
        configFile: null,
        defaultLudyUrl: 'https://staging.example.vn',
        defaultLudyApiUrl: 'https://api-staging.example.vn',
      }),
    ).toEqual({
      ludyUrl: 'https://staging.example.vn',
      ludyApiUrl: 'https://api-staging.example.vn',
      updateUrl: null,
      problems: [],
    });

    const badEnvApi = loadConfig({
      env: { LUDY_URL: 'https://app.ludy.vn', LUDY_API_URL: 'http://bad-api.example.vn' },
      configFile: null,
    });
    expect(badEnvApi.ludyUrl).toBe('https://app.ludy.vn');
    expect(badEnvApi.ludyApiUrl).toBeNull();
    expect(badEnvApi.problems).toHaveLength(1);
    expect(badEnvApi.problems[0]).toContain('Địa chỉ API Ludy');

    const badFileApiType = loadConfig({
      env: {},
      configFile: JSON.stringify({ ludyUrl: 'https://app.ludy.vn', ludyApiUrl: 123 }),
    });
    expect(badFileApiType.ludyUrl).toBe('https://app.ludy.vn');
    expect(badFileApiType.ludyApiUrl).toBeNull();
    expect(badFileApiType.problems).toEqual(['ludyApiUrl trong config.json phải là chuỗi']);

    const apiWithoutLudy = loadConfig({
      env: { LUDY_API_URL: 'http://bad-api.example.vn' },
      configFile: null,
    });
    expect(apiWithoutLudy.ludyUrl).toBeNull();
    expect(apiWithoutLudy.ludyApiUrl).toBeNull();
    expect(apiWithoutLudy.problems).toHaveLength(1);
  });
  it('stamps BUILD_DEFAULT_LUDY_URL and BUILD_DEFAULT_LUDY_API_URL cleanly into stripped config.ts and parses CLI flags', () => {
    const src = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8');
    const stripped = stripTypeScriptTypes(src, { mode: 'strip' });
    expect(stampDefaultLudyUrl(stripped, PACKAGED_DEFAULT_LUDY_URL)).toContain('export const BUILD_DEFAULT_LUDY_URL');
    expect(stampDefaultLudyUrl(stripped, PACKAGED_DEFAULT_LUDY_URL)).toContain('"https://app.ludy.vn";');
    expect(stampDefaultLudyUrl(stripped, null)).toContain('null;');
    const stampedApi = stampDefaultLudyApiUrl(stripped, PACKAGED_DEFAULT_LUDY_API_URL);
    expect(stampedApi).toContain('export const BUILD_DEFAULT_LUDY_API_URL');
    expect(stampedApi).toContain('"https://api.ludy.vn";');
    expect(resolveDefaultLudyUrlArg(undefined)).toBe('https://app.ludy.vn');
    expect(resolveDefaultLudyUrlArg('none')).toBeNull();
    expect(resolveDefaultLudyUrlArg('https://ludy.example.vn/')).toBe('https://ludy.example.vn');
    expect(() => resolveDefaultLudyUrlArg('http://insecure.example.vn')).toThrow(/Invalid --default-ludy-url/);
    expect(resolveDefaultLudyApiUrlArg(undefined, PACKAGED_DEFAULT_LUDY_URL)).toBe('https://api.ludy.vn');
    expect(resolveDefaultLudyApiUrlArg(undefined, 'https://selfhost.example.vn')).toBe('https://selfhost.example.vn');
    expect(resolveDefaultLudyApiUrlArg(undefined, null)).toBeNull();
    expect(resolveDefaultLudyApiUrlArg('none', PACKAGED_DEFAULT_LUDY_URL)).toBeNull();
    expect(resolveDefaultLudyApiUrlArg('https://api.example.vn/')).toBe('https://api.example.vn');
    expect(() => resolveDefaultLudyApiUrlArg('http://insecure.example.vn')).toThrow(/Invalid --default-ludy-api-url/);
    expect(parseBuildArgs(['--version', '0.2.0', '--default-ludy-url', 'https://ludy.example.vn/'])).toEqual({
      version: '0.2.0',
      defaultLudyUrl: 'https://ludy.example.vn',
    });
    expect(
      parseBuildArgs([
        '--version',
        '0.2.0',
        '--default-ludy-url',
        'https://app.example.vn/',
        '--default-ludy-api-url',
        'https://api.example.vn/',
      ]),
    ).toEqual({
      version: '0.2.0',
      defaultLudyUrl: 'https://app.example.vn',
      defaultLudyApiUrl: 'https://api.example.vn',
    });
    expect(parsePackageArgs(['--default-ludy-url', 'none']).defaultLudyUrl).toBeNull();
    expect(parsePackageArgs(['--default-ludy-api-url', 'https://api.example.vn/']).defaultLudyApiUrl).toBe('https://api.example.vn');
    expect(parseMacPackageArgs(['--default-ludy-url', 'https://ludy.example.vn']).defaultLudyUrl).toBe('https://ludy.example.vn');
    expect(parseMacPackageArgs(['--default-ludy-api-url', 'none']).defaultLudyApiUrl).toBeNull();

    const trickyUrl = "https://a$'b$&c$1.example.vn";
    const resolvedTricky = resolveDefaultLudyUrlArg(trickyUrl);
    expect(resolvedTricky).toBe(trickyUrl);
    const stampedTricky = stampDefaultLudyUrl(stripped, resolvedTricky);
    const expectedTail = stripped.split(/export const BUILD_DEFAULT_LUDY_URL\s*=\s*null;/)[1]!;
    expect(stampedTricky.endsWith(expectedTail)).toBe(true);
    expect(stampedTricky).toContain(`= ${JSON.stringify(trickyUrl)};`);
  });
  it('ignores an unsafe address and says so', () => {
    const config = loadConfig({ env: { LUDY_URL: 'http://ludy.example.vn', LUDY_DESKTOP_UPDATE_URL: 'http://updates.example.vn' }, configFile: null });
    expect(config.ludyUrl).toBeNull();
    expect(config.updateUrl).toBeNull();
    expect(config.problems).toHaveLength(2);
  });
  it('survives a broken config.json', () => {
    expect(loadConfig({ env: {}, configFile: '{nope' }).problems).toHaveLength(1);
    expect(loadConfig({ env: {}, configFile: '[]' }).problems).toHaveLength(1);
  });
});

describe('loadUpdateConfig pinning guardrails', () => {
  it('enforces LUDY_DESKTOP_UPDATE_ORIGIN and validates publisher thumbprint', () => {
    const thumb = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const good = loadUpdateConfig({
      env: {
        LUDY_URL: 'https://app.example.vn',
        LUDY_DESKTOP_UPDATE_URL: '/updates/win32',
        LUDY_DESKTOP_UPDATE_ORIGIN: 'https://app.example.vn',
        LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1: thumb.toUpperCase(),
      },
      configFile: null,
    });
    expect(good).toEqual({
      ludyUrl: 'https://app.example.vn',
      ludyApiUrl: 'https://app.example.vn',
      updateUrl: 'https://app.example.vn/updates/win32',
      allowedUpdateOrigin: 'https://app.example.vn',
      expectedPublisherThumbprint: thumb,
      expectedTeamId: null,
      problems: [],
    });

    const goodMac = loadUpdateConfig({
      env: {
        LUDY_URL: 'https://app.example.vn',
        LUDY_DESKTOP_UPDATE_URL: '/updates/darwin-arm64',
        LUDY_DESKTOP_UPDATE_TEAM_ID: 'ab12cd34ef',
      },
      configFile: JSON.stringify({ updateTeamId: 'ZZ99YY88XX' }),
    });
    expect(goodMac).toEqual({
      ludyUrl: 'https://app.example.vn',
      ludyApiUrl: 'https://app.example.vn',
      updateUrl: 'https://app.example.vn/updates/darwin-arm64',
      allowedUpdateOrigin: null,
      expectedPublisherThumbprint: null,
      expectedTeamId: 'AB12CD34EF',
      problems: [],
    });

    const badTeam = loadUpdateConfig({
      env: {
        LUDY_DESKTOP_UPDATE_URL: 'https://updates.example.vn/darwin-arm64',
        LUDY_DESKTOP_UPDATE_TEAM_ID: 'bad-team',
      },
      configFile: null,
    });
    expect(badTeam.updateUrl).toBeNull();
    expect(badTeam.expectedTeamId).toBeNull();
    expect(badTeam.problems).toHaveLength(1);

    const badTeamFileType = loadUpdateConfig({
      env: {},
      configFile: JSON.stringify({
        updateUrl: 'https://updates.example.vn/darwin-arm64',
        updateTeamId: 12345,
      }),
    });
    expect(badTeamFileType.updateUrl).toBeNull();
    expect(badTeamFileType.problems).toHaveLength(1);

    const mismatchedOrigin = loadUpdateConfig({
      env: {
        LUDY_DESKTOP_UPDATE_URL: 'https://other.example.vn/feed',
        LUDY_DESKTOP_UPDATE_ORIGIN: 'https://updates.example.vn',
      },
      configFile: null,
    });
    expect(mismatchedOrigin.updateUrl).toBeNull();
    expect(mismatchedOrigin.problems).toHaveLength(1);

    const badThumb = loadUpdateConfig({
      env: {
        LUDY_DESKTOP_UPDATE_URL: 'https://updates.example.vn/feed',
        LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1: 'not-hex',
      },
      configFile: null,
    });
    expect(badThumb.updateUrl).toBeNull();
    expect(badThumb.problems).toHaveLength(1);

    const badPinTypes = loadUpdateConfig({
      env: {},
      configFile: JSON.stringify({
        updateUrl: 'https://updates.example.vn/feed',
        updateOrigin: 123,
        updatePublisherThumbprint: { bad: true },
      }),
    });
    expect(badPinTypes.updateUrl).toBeNull();
    expect(badPinTypes.problems).toHaveLength(2);
  });
});
