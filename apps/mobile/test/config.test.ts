// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import appConfig from '../app.config.ts';
import { APP_SCHEME, APP_VERSION, cloudServerUrl, normalizeServerUrl, REDIRECT_URI, serverAllowed, serverPolicy } from '../src/config.ts';
import { AUTO_LOCK_AFTER_MS, shouldAutoLock } from '../src/auth/auto-lock.ts';

describe('server address', () => {
  it('accepts an https origin and normalizes it', () => {
    expect(normalizeServerUrl('https://api.ludy.vn')).toBe('https://api.ludy.vn');
    expect(normalizeServerUrl('  https://api.ludy.vn/ ')).toBe('https://api.ludy.vn');
    expect(normalizeServerUrl('https://Ludy.Example.com:8443')).toBe('https://ludy.example.com:8443');
  });

  it('accepts http only for the developer\'s own machine', () => {
    expect(normalizeServerUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(normalizeServerUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeServerUrl('http://ludy.example.com')).toBeNull();
    expect(normalizeServerUrl('http://localhost.example.com')).toBeNull();
  });

  it('refuses credentials, paths, queries, fragments, other schemes and junk', () => {
    for (const bad of ['', '   ', 'ludy.example.com', 'ftp://ludy.example.com', 'https://user:pw@ludy.example.com', 'https://ludy.example.com/app', 'https://ludy.example.com?x=1', 'https://ludy.example.com/#x', 'https://ludy.example.com?', 'javascript:alert(1)', `https://${'a'.repeat(300)}.com`]) {
      expect(normalizeServerUrl(bad)).toBeNull();
    }
  });

  it('hides the server field only for a build with a valid Cloud address', () => {
    expect(cloudServerUrl('https://api.ludy.vn')).toBe('https://api.ludy.vn');
    expect(cloudServerUrl(undefined)).toBeNull();
    expect(cloudServerUrl('')).toBeNull();
    expect(cloudServerUrl('not a url')).toBeNull();
  });
});

describe('server policy', () => {
  it('lets a Cloud build sign in to its own address only, and a build with no setting to none', () => {
    const cloud = serverPolicy('https://api.ludy.vn', undefined);
    expect(serverAllowed(cloud, 'https://api.ludy.vn')).toBe(true);
    expect(serverAllowed(cloud, 'https://evil.example')).toBe(false);
    expect(serverAllowed(serverPolicy(undefined, undefined), 'https://api.ludy.vn')).toBe(false);
    expect(serverAllowed(serverPolicy('junk', '0'), 'https://api.ludy.vn')).toBe(false);
  });

  it('shows the address field only for a build made for one operator', () => {
    expect(serverPolicy(undefined, '1')).toEqual({ kind: 'custom' });
    expect(serverAllowed(serverPolicy(undefined, '1'), 'https://ludy.congty.vn')).toBe(true);
    expect(serverPolicy('https://api.ludy.vn', '1').kind).toBe('cloud');
  });
});

describe('build configuration', () => {
  it('registers the scheme the redirect URI uses, and nothing else as a way back into the app', () => {
    expect(appConfig.scheme).toBe(APP_SCHEME);
    expect(REDIRECT_URI.startsWith(`${APP_SCHEME}://`)).toBe(true);
  });

  it('does not let the platform back the secure storage up, and holds no secret', () => {
    expect(appConfig.android?.allowBackup).toBe(false);
    const text = JSON.stringify(appConfig).toLowerCase();
    for (const word of ['secret', 'password', 'apikey', 'api_key', 'token', 'privatekey']) expect(text).not.toContain(word);
  });

  it('asks for biometric, camera, photo library, and microphone permissions in Vietnamese without secrets', () => {
    expect(appConfig.version).toBe(APP_VERSION);
    expect(appConfig.ios?.bundleIdentifier).toBe('vn.ludy.app');
    expect(appConfig.android?.package).toBe('vn.ludy.app');
    expect(String(appConfig.ios?.infoPlist?.['NSFaceIDUsageDescription'])).toMatch(/Face ID/);
    expect(String(appConfig.ios?.infoPlist?.['NSCameraUsageDescription'])).toMatch(/chứng từ|hóa đơn/i);
    expect(String(appConfig.ios?.infoPlist?.['NSPhotoLibraryUsageDescription'])).toMatch(/thư viện ảnh/i);
    expect(String(appConfig.ios?.infoPlist?.['NSMicrophoneUsageDescription'])).toMatch(/ghi âm|cuộc họp|micro/i);
    expect(appConfig.ios?.infoPlist?.['UIBackgroundModes']).toEqual(['audio']);
    expect(appConfig.android?.permissions).toEqual([
      'android.permission.CAMERA',
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.RECORD_AUDIO',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MICROPHONE',
    ]);
  });

  it('defines secret-free EAS Update runtimeVersion and update policy', () => {
    expect(appConfig.runtimeVersion).toEqual({ policy: 'appVersion' });
    expect(appConfig.updates).toEqual({
      enabled: true,
      checkAutomatically: 'ON_LOAD',
      fallbackToCacheTimeout: 0,
    });
    expect(appConfig.extra).toBeUndefined();
  });

  it('provides a valid secret-free eas.json for development, preview, and production', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const rawEas = readFileSync(join(mobileRoot, 'eas.json'), 'utf8');
    const eas = JSON.parse(rawEas) as {
      cli?: { version?: string; appVersionSource?: string };
      build?: Record<
        string,
        {
          distribution?: string;
          channel?: string;
          autoIncrement?: boolean;
          node?: string;
          pnpm?: string;
          android?: { buildType?: string };
          env?: Record<string, string>;
        }
      >;
      submit?: Record<string, Record<string, unknown>>;
    };
    const pkg = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8')) as { version?: string };
    const rootPkg = JSON.parse(readFileSync(join(mobileRoot, '..', '..', 'package.json'), 'utf8')) as {
      packageManager?: string;
      engines?: { node?: string };
    };
    const pnpmVersionMatch = /^pnpm@(\d+\.\d+\.\d+)$/.exec(rootPkg.packageManager ?? '');
    const minNodeMajorMatch = /^>=(\d+)$/.exec(rootPkg.engines?.node ?? '');

    expect(pkg.version).toBe(APP_VERSION);
    expect(pnpmVersionMatch).not.toBeNull();
    expect(minNodeMajorMatch).not.toBeNull();
    const expectedPnpm = pnpmVersionMatch?.[1];
    const minNodeMajor = Number(minNodeMajorMatch?.[1]);
    expect(eas.cli?.appVersionSource).toBe('local');
    expect(eas.cli?.version).toBeTruthy();

    for (const profile of ['development', 'preview', 'production'] as const) {
      expect(eas.build?.[profile]?.pnpm).toBe(expectedPnpm);
      const nodeMatch = /^(\d+)\.\d+\.\d+$/.exec(eas.build?.[profile]?.node ?? '');
      expect(nodeMatch).not.toBeNull();
      expect(Number(nodeMatch?.[1])).toBeGreaterThanOrEqual(minNodeMajor);
    }

    expect(eas.build?.['development']?.channel).toBe('development');
    expect(eas.build?.['development']?.distribution).toBe('internal');
    expect(eas.build?.['development']?.autoIncrement).toBe(false);
    expect(eas.build?.['development']?.env?.['EXPO_PUBLIC_LUDY_CUSTOM_SERVER']).toBe('1');

    expect(eas.build?.['preview']?.channel).toBe('preview');
    expect(eas.build?.['preview']?.distribution).toBe('internal');
    expect(eas.build?.['preview']?.autoIncrement).toBe(false);
    expect(eas.build?.['preview']?.android?.buildType).toBe('apk');
    expect(eas.build?.['preview']?.env?.['EXPO_PUBLIC_LUDY_URL']).toBe('https://api.ludy.vn');
    expect(eas.build?.['preview']?.env?.['EXPO_PUBLIC_LUDY_APP_URL']).toBe('https://app.ludy.vn');

    expect(eas.build?.['production']?.channel).toBe('production');
    expect(eas.build?.['production']?.distribution).toBe('store');
    expect(eas.build?.['production']?.autoIncrement).toBe(false);
    expect(eas.build?.['production']?.env?.['EXPO_PUBLIC_LUDY_URL']).toBe('https://api.ludy.vn');
    expect(eas.build?.['production']?.env?.['EXPO_PUBLIC_LUDY_APP_URL']).toBe('https://app.ludy.vn');
    expect(eas.submit?.['production']).toEqual({});

    expect(rawEas).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    for (const word of ['secret', 'password', 'apikey', 'api_key', 'token', 'privatekey', 'appleid', 'ascappid']) {
      expect(rawEas.toLowerCase()).not.toContain(word);
    }
  });
});

describe('auto lock', () => {
  it('locks after a minute in the background and not before', () => {
    expect(shouldAutoLock(null, 1000)).toBe(false);
    expect(shouldAutoLock(1000, 1000 + AUTO_LOCK_AFTER_MS - 1)).toBe(false);
    expect(shouldAutoLock(1000, 1000 + AUTO_LOCK_AFTER_MS)).toBe(true);
  });

  it('locks when the clock went backwards', () => {
    expect(shouldAutoLock(5000, 1000)).toBe(true);
  });
});
