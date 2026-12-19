// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Chrome Extension feature capability and permission gating (#10375).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FEATURES,
  MEETINGS_CORE_PERMISSIONS,
  originsToRemove,
  permissionsToRemove,
  visibleFeatures,
  type Me,
} from '../src/features.ts';
import {
  MEETINGS_OPTIONAL_HOST_PERMISSIONS,
  MEETINGS_OPTIONAL_PERMISSIONS,
  WEB_CLIPPER_OPTIONAL_PERMISSIONS,
} from '../src/manifest-policy.ts';

describe('permissionsToRemove', () => {
  afterEach(() => {
    vi.doUnmock('../src/manifest-policy.ts');
    vi.resetModules();
  });

  it('drops unshared permissions and keeps shared permissions when the other feature stays enabled', () => {
    expect(permissionsToRemove('meetings', { meetings: true }).sort()).toEqual(
      [...MEETINGS_OPTIONAL_PERMISSIONS].sort(),
    );
    expect(permissionsToRemove('meetings', { meetings: true, clipper: false }).sort()).toEqual(
      [...MEETINGS_OPTIONAL_PERMISSIONS].sort(),
    );
    expect(permissionsToRemove('meetings', { meetings: true, clipper: true }).sort()).toEqual([
      'offscreen',
      'tabCapture',
    ]);
    expect(permissionsToRemove('clipper', { clipper: true }).sort()).toEqual(
      [...WEB_CLIPPER_OPTIONAL_PERMISSIONS].sort(),
    );
    expect(permissionsToRemove('clipper', { clipper: true, meetings: false }).sort()).toEqual(
      [...WEB_CLIPPER_OPTIONAL_PERMISSIONS].sort(),
    );
    expect(permissionsToRemove('clipper', { clipper: true, meetings: true })).toEqual([]);
  });

  it('fails closed with [] for any unrecognized turningOff feature ID', () => {
    const unrecognized: unknown[] = [
      'notes',
      '',
      'MEETINGS',
      'CLIPPER',
      'unknown',
      '__proto__',
      'constructor',
      'toString',
      null,
      undefined,
      123,
      true,
      {},
      [],
    ];
    for (const rawId of unrecognized) {
      expect(permissionsToRemove(rawId as 'meetings' | 'clipper', {})).toEqual([]);
      expect(permissionsToRemove(rawId as 'meetings' | 'clipper', { meetings: false, clipper: false })).toEqual([]);
      expect(permissionsToRemove(rawId as 'meetings' | 'clipper', null as unknown as Record<string, boolean>)).toEqual([]);
    }
  });

  it('handles null, undefined, primitive, and non-plain enabled values without throwing or revoking shared clipper permissions', () => {
    const throwingGetterEnabled = Object.defineProperties(
      {},
      {
        clipper: {
          enumerable: true,
          get() {
            throw new Error('corrupted getter');
          },
        },
        meetings: {
          enumerable: true,
          get() {
            throw new Error('corrupted getter');
          },
        },
      },
    );
    const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const malformedEnabled: unknown[] = [
      null,
      undefined,
      'meetings',
      'clipper',
      '',
      0,
      1,
      true,
      false,
      [],
      ['clipper'],
      new Date(),
      new Map([['clipper', true]]),
      new Set(['clipper']),
      new WeakMap(),
      new Error('bad'),
      new URL('https://ludy.vn'),
      /clipper/,
      () => true,
      throwingGetterEnabled,
      revokedProxy,
    ];
    for (const badEnabled of malformedEnabled) {
      const enabled = badEnabled as Record<string, boolean>;
      const fromMeetings = permissionsToRemove('meetings', enabled);
      expect(fromMeetings.sort()).toEqual(['offscreen', 'tabCapture']);
      for (const shared of WEB_CLIPPER_OPTIONAL_PERMISSIONS) {
        expect(fromMeetings).not.toContain(shared);
      }
      expect(permissionsToRemove('clipper', enabled)).toEqual([]);
    }
  });

  it('ignores prototype-inherited and non-boolean truthy flags while accepting null-prototype records', () => {
    const inheritedClipper = Object.create({ clipper: true }) as Record<string, boolean>;
    expect(permissionsToRemove('meetings', inheritedClipper).sort()).toEqual(
      [...MEETINGS_OPTIONAL_PERMISSIONS].sort(),
    );

    const inheritedMeetings = Object.create({ meetings: true }) as Record<string, boolean>;
    expect(permissionsToRemove('clipper', inheritedMeetings).sort()).toEqual(
      [...WEB_CLIPPER_OPTIONAL_PERMISSIONS].sort(),
    );

    const truthyNonBooleans: unknown[] = ['true', 1, {}, ['true'], Symbol('on')];
    for (const truthy of truthyNonBooleans) {
      expect(
        permissionsToRemove('meetings', { clipper: truthy } as unknown as Record<string, boolean>).sort(),
      ).toEqual([...MEETINGS_OPTIONAL_PERMISSIONS].sort());
      expect(
        permissionsToRemove('clipper', { meetings: truthy } as unknown as Record<string, boolean>).sort(),
      ).toEqual([...WEB_CLIPPER_OPTIONAL_PERMISSIONS].sort());
    }

    const nullProtoClipper = Object.assign(Object.create(null) as Record<string, boolean>, { clipper: true });
    expect(permissionsToRemove('meetings', nullProtoClipper).sort()).toEqual(['offscreen', 'tabCapture']);

    const nullProtoMeetings = Object.assign(Object.create(null) as Record<string, boolean>, { meetings: true });
    expect(permissionsToRemove('clipper', nullProtoMeetings)).toEqual([]);
  });

  it('returns fresh deduplicated arrays on every call', async () => {
    const first = permissionsToRemove('meetings', {});
    first.push('tabs');
    const second = permissionsToRemove('meetings', {});
    expect(second).not.toBe(first);
    expect(second).not.toContain('tabs');
    expect(new Set(second).size).toBe(second.length);

    vi.resetModules();
    vi.doMock('../src/manifest-policy.ts', () => ({
      MEETINGS_OPTIONAL_PERMISSIONS: ['offscreen', 'tabCapture', 'offscreen', 'activeTab', 'scripting', 'activeTab'],
      WEB_CLIPPER_OPTIONAL_PERMISSIONS: ['activeTab', 'scripting', 'activeTab'],
      MEETINGS_OPTIONAL_HOST_PERMISSIONS: ['https://meet.google.com/*', 'https://meet.google.com/*'],
    }));
    const mocked = await import('../src/features.ts');
    expect(mocked.permissionsToRemove('meetings', {})).toEqual([
      'offscreen',
      'tabCapture',
      'activeTab',
      'scripting',
    ]);
    expect(mocked.permissionsToRemove('meetings', { clipper: true })).toEqual(['offscreen', 'tabCapture']);
    expect(mocked.permissionsToRemove('clipper', {})).toEqual(['activeTab', 'scripting']);
  });
});

describe('originsToRemove', () => {
  afterEach(() => {
    vi.doUnmock('../src/manifest-policy.ts');
    vi.resetModules();
  });

  it('returns pinned meeting origins for meetings and [] for clipper or unrecognized IDs', () => {
    expect(originsToRemove('meetings').sort()).toEqual([...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort());
    expect(originsToRemove('meetings', { meetings: true }).sort()).toEqual(
      [...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort(),
    );
    expect(originsToRemove('meetings', { meetings: true, clipper: true }).sort()).toEqual(
      [...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort(),
    );
    expect(originsToRemove('clipper')).toEqual([]);
    expect(originsToRemove('clipper', { clipper: true })).toEqual([]);
    for (const rawId of ['notes', '', 'MEETINGS', '__proto__', null, undefined, 42, {}]) {
      expect(originsToRemove(rawId as 'meetings' | 'clipper')).toEqual([]);
    }
  });

  it('handles null, undefined, malformed, and prototype-polluted enabled values cleanly', () => {
    const malformedEnabled: unknown[] = [
      undefined,
      null,
      'meetings',
      123,
      true,
      [],
      new Date(),
      new Map([['meetings', true]]),
      new Set(['meetings']),
      Object.create({ clipper: true, notes: true }),
      Object.assign(Object.create(null) as Record<string, boolean>, { meetings: true }),
    ];
    for (const badEnabled of malformedEnabled) {
      expect(originsToRemove('meetings', badEnabled as Record<string, boolean>).sort()).toEqual(
        [...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort(),
      );
      expect(originsToRemove('clipper', badEnabled as Record<string, boolean>)).toEqual([]);
    }
  });

  it('returns fresh deduplicated origin arrays', async () => {
    const first = originsToRemove('meetings');
    first.push('https://evil.example/*');
    const second = originsToRemove('meetings');
    expect(second).not.toBe(first);
    expect(second).not.toContain('https://evil.example/*');
    expect(new Set(second).size).toBe(second.length);

    vi.resetModules();
    vi.doMock('../src/manifest-policy.ts', () => ({
      MEETINGS_OPTIONAL_PERMISSIONS: ['offscreen', 'tabCapture', 'activeTab', 'scripting'],
      WEB_CLIPPER_OPTIONAL_PERMISSIONS: ['activeTab', 'scripting'],
      MEETINGS_OPTIONAL_HOST_PERMISSIONS: [
        'https://meet.google.com/*',
        'https://*.zoom.us/*',
        'https://meet.google.com/*',
        'https://*.zoom.us/*',
      ],
    }));
    const mocked = await import('../src/features.ts');
    expect(mocked.originsToRemove('meetings')).toEqual(['https://meet.google.com/*', 'https://*.zoom.us/*']);
  });
});

describe('visibleFeatures', () => {
  it('shows features only when scopes contains an exact string match and features has own boolean true', () => {
    expect(visibleFeatures({ scopes: ['meetings'], features: { meetings: true } }).map((f) => f.id)).toEqual([
      'meetings',
    ]);
    expect(visibleFeatures({ scopes: ['notes'], features: { notes: true } }).map((f) => f.id)).toEqual(['notes']);
    expect(
      visibleFeatures({
        scopes: ['meetings', 'meetings', 'notes'],
        features: { meetings: true, notes: true },
      }).map((f) => f.id),
    ).toEqual(['meetings', 'notes']);

    const nullProtoFeatures = Object.assign(Object.create(null) as Record<string, boolean>, {
      meetings: true,
      notes: false,
    });
    const nullProtoMe = Object.assign(Object.create(null) as Record<string, unknown>, {
      scopes: ['meetings', 'notes'],
      features: nullProtoFeatures,
    }) as unknown as Pick<Me, 'scopes' | 'features'>;
    expect(visibleFeatures(nullProtoMe).map((f) => f.id)).toEqual(['meetings']);
  });

  it('blocks string scopes substring bypasses and non-array scopes payloads', () => {
    const badScopes: unknown[] = [
      'meetings-readonly',
      'meetings',
      'meetings notes',
      'notes-beta',
      new Set(['meetings', 'notes']),
      { includes: () => true },
      123,
      true,
      null,
      undefined,
      ['meetings-readonly', 'notes-readonly'],
      [123, null, undefined, { toString: () => 'meetings' }, ['meetings']],
    ];
    for (const scopes of badScopes) {
      const payload = {
        scopes,
        features: { meetings: true, notes: true },
      } as unknown as Pick<Me, 'scopes' | 'features'>;
      expect(visibleFeatures(payload)).toEqual([]);
    }
  });

  it('rejects non-boolean truthy feature flags and prototype-inherited properties', () => {
    const truthyNonBooleans: unknown[] = ['true', 1, {}, [], 'meetings', Symbol('enabled')];
    for (const value of truthyNonBooleans) {
      const payload = {
        scopes: ['meetings', 'notes'],
        features: { meetings: value, notes: value },
      } as unknown as Pick<Me, 'scopes' | 'features'>;
      expect(visibleFeatures(payload)).toEqual([]);
    }

    const inheritedFeatures = Object.create({ meetings: true, notes: true }) as Record<string, boolean>;
    expect(visibleFeatures({ scopes: ['meetings', 'notes'], features: inheritedFeatures })).toEqual([]);

    const mixedFeatures = Object.assign(Object.create({ notes: true }) as Record<string, boolean>, {
      meetings: true,
    });
    expect(visibleFeatures({ scopes: ['meetings', 'notes'], features: mixedFeatures }).map((f) => f.id)).toEqual([
      'meetings',
    ]);

    const inheritedMe = Object.create({
      scopes: ['meetings', 'notes'],
      features: { meetings: true, notes: true },
    }) as Pick<Me, 'scopes' | 'features'>;
    expect(visibleFeatures(inheritedMe)).toEqual([]);
  });

  it('never throws on null or malformed /api/extension/me payloads and returns a fresh array', () => {
    const throwingScopesMe = Object.defineProperty({}, 'scopes', {
      enumerable: true,
      get() {
        throw new Error('corrupted scopes getter');
      },
    });
    const throwingFeatureFlagMe = {
      scopes: ['meetings'],
      features: Object.defineProperty({}, 'meetings', {
        enumerable: true,
        get() {
          throw new Error('corrupted feature getter');
        },
      }),
    };
    const { proxy: revokedMe, revoke } = Proxy.revocable({}, {});
    revoke();
    const malformedMePayloads: unknown[] = [
      null,
      undefined,
      'meetings',
      123,
      true,
      [],
      new Date(),
      new Map(),
      new Error('bad'),
      {},
      { scopes: ['meetings'] },
      { features: { meetings: true } },
      { scopes: ['meetings'], features: null },
      { scopes: ['meetings'], features: undefined },
      { scopes: ['meetings'], features: [] },
      { scopes: ['meetings'], features: 'meetings' },
      { scopes: ['meetings'], features: true },
      { scopes: ['meetings'], features: new Map([['meetings', true]]) },
      throwingScopesMe,
      throwingFeatureFlagMe,
      revokedMe,
    ];
    for (const badMe of malformedMePayloads) {
      expect(visibleFeatures(badMe as Pick<Me, 'scopes' | 'features'> | null)).toEqual([]);
    }

    const sparseScopes: string[] = [];
    sparseScopes[2] = 'meetings';
    expect(visibleFeatures({ scopes: sparseScopes, features: { meetings: true } }).map((f) => f.id)).toEqual([
      'meetings',
    ]);

    const visible = visibleFeatures({ scopes: ['meetings'], features: { meetings: true } });
    visible.pop();
    expect(FEATURES).toHaveLength(2);
    expect(visibleFeatures({ scopes: ['meetings'], features: { meetings: true } })).toHaveLength(1);
  });
});

describe('runtime immutability of exported feature tables', () => {
  it('deeply freezes MEETINGS_CORE_PERMISSIONS and FEATURES including nested permissions and origins', () => {
    expect(Object.isFrozen(MEETINGS_CORE_PERMISSIONS)).toBe(true);
    expect(() => {
      (MEETINGS_CORE_PERMISSIONS as unknown as string[]).push('tabs');
    }).toThrow(TypeError);
    expect(() => {
      (MEETINGS_CORE_PERMISSIONS as unknown as string[])[0] = 'tabs';
    }).toThrow(TypeError);

    expect(Object.isFrozen(FEATURES)).toBe(true);
    expect(() => {
      (FEATURES as unknown as unknown[]).push({ id: 'evil', scope: 'evil', permissions: [] });
    }).toThrow(TypeError);

    for (const feature of FEATURES) {
      expect(Object.isFrozen(feature)).toBe(true);
      expect(Object.isFrozen(feature.permissions)).toBe(true);
      expect(() => {
        (feature as unknown as { id: string }).id = 'mutated';
      }).toThrow(TypeError);
      expect(() => {
        (feature.permissions as unknown as string[]).push('tabs');
      }).toThrow(TypeError);
      if (feature.origins !== undefined) {
        expect(Object.isFrozen(feature.origins)).toBe(true);
        expect(() => {
          (feature.origins as unknown as string[]).push('https://*/*');
        }).toThrow(TypeError);
      }
    }
  });
});
