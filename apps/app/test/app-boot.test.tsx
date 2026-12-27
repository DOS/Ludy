// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { BootFailed } from '../src/components/boot-failed.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BOOT_CHUNK_RELOAD_KEY,
  BOOT_CHUNK_RELOAD_TTL_MS,
  bootApp,
  isChunkLoadError,
  tryChunkReloadOnce,
  type BootAppDeps,
} from '../src/lib/app-boot.ts';

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function baseDeps(overrides: Partial<BootAppDeps<{ id: string }>> = {}): {
  deps: BootAppDeps<{ id: string }>;
  spies: {
    setBrandName: ReturnType<typeof vi.fn>;
    onBrandReady: ReturnType<typeof vi.fn>;
    discardHostedLogin: ReturnType<typeof vi.fn>;
    renderServerUnreachable: ReturnType<typeof vi.fn>;
    importRouter: ReturnType<typeof vi.fn>;
    navigateToLogin: ReturnType<typeof vi.fn>;
    renderRouter: ReturnType<typeof vi.fn>;
    renderBootFailed: ReturnType<typeof vi.fn>;
  };
} {
  const router = { id: 'main-router' };
  const setBrandName = vi.fn();
  const onBrandReady = vi.fn();
  const discardHostedLogin = vi.fn();
  const renderServerUnreachable = vi.fn();
  const importRouter = vi.fn(async () => ({ router }));
  const navigateToLogin = vi.fn();
  const renderRouter = vi.fn();
  const renderBootFailed = vi.fn();

  const deps: BootAppDeps<{ id: string }> = {
    loadConfig: async () => ({ brandName: 'Ludy' }),
    setBrandName,
    onBrandReady,
    discardHostedLogin,
    renderServerUnreachable,
    bootWorkspaceAuthSession: async ({ prepareNavigation }) => {
      await prepareNavigation();
    },
    importRouter,
    navigateToLogin,
    renderRouter,
    renderBootFailed,
    ...overrides,
  };

  return {
    deps,
    spies: {
      setBrandName,
      onBrandReady,
      discardHostedLogin,
      renderServerUnreachable,
      importRouter,
      navigateToLogin,
      renderRouter,
      renderBootFailed,
    },
  };
}

describe('isChunkLoadError', () => {
  it('matches known dynamic import and chunk load failure messages', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://app.ludy.vn/assets/router.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('error loading dynamically imported module: /assets/router.js'))).toBe(true);
    const chunkErr = new Error('Loading chunk 42 failed.');
    chunkErr.name = 'ChunkLoadError';
    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(isChunkLoadError({ name: 'ChunkLoadError' })).toBe(true);
    expect(isChunkLoadError('Loading chunk vendors failed')).toBe(true);
  });

  it('returns false for ordinary runtime errors and non-errors', () => {
    expect(isChunkLoadError(new Error('Unexpected token'))).toBe(false);
    expect(isChunkLoadError(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(42)).toBe(false);
  });
});

describe('tryChunkReloadOnce', () => {
  it('reloads once and blocks a second reload within the TTL window', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;

    expect(tryChunkReloadOnce({ storage, now: () => now, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(BOOT_CHUNK_RELOAD_KEY)).toBe('1000000');

    now += BOOT_CHUNK_RELOAD_TTL_MS - 1;
    expect(tryChunkReloadOnce({ storage, now: () => now, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    now += 1;
    expect(tryChunkReloadOnce({ storage, now: () => now, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(storage.getItem(BOOT_CHUNK_RELOAD_KEY)).toBe(String(now));
  });

  it('does not block reload when stored timestamp is in the future', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    storage.setItem(BOOT_CHUNK_RELOAD_KEY, '2000000');

    expect(tryChunkReloadOnce({ storage, now: () => 1_000_000, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(BOOT_CHUNK_RELOAD_KEY)).toBe('1000000');
  });

  it('returns false safely when storage is unavailable or throws', () => {
    const reload = vi.fn();
    expect(tryChunkReloadOnce({ storage: null, reload })).toBe(false);
    expect(
      tryChunkReloadOnce({
        storage: {
          getItem: () => {
            throw new Error('SecurityError');
          },
          setItem: () => {
            throw new Error('SecurityError');
          },
        },
        reload,
      }),
    ).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('bootApp', () => {
  it('renders the router on a normal boot and imports it only once', async () => {
    const { deps, spies } = baseDeps();

    await bootApp(deps);

    expect(spies.setBrandName).toHaveBeenCalledWith('Ludy');
    expect(spies.onBrandReady).toHaveBeenCalledTimes(1);
    expect(spies.importRouter).toHaveBeenCalledTimes(1);
    expect(spies.renderRouter).toHaveBeenCalledWith({ id: 'main-router' });
    expect(spies.renderServerUnreachable).not.toHaveBeenCalled();
    expect(spies.renderBootFailed).not.toHaveBeenCalled();
  });

  it('discards hosted login and renders ServerUnreachable when loadConfig fails', async () => {
    const bootWorkspaceAuthSession = vi.fn(async () => {});
    const { deps, spies } = baseDeps({
      loadConfig: async () => {
        throw new Error('network down');
      },
      bootWorkspaceAuthSession,
    });

    await bootApp(deps);

    expect(spies.discardHostedLogin).toHaveBeenCalledTimes(1);
    expect(spies.renderServerUnreachable).toHaveBeenCalledTimes(1);
    expect(bootWorkspaceAuthSession).not.toHaveBeenCalled();
    expect(spies.importRouter).not.toHaveBeenCalled();
    expect(spies.renderRouter).not.toHaveBeenCalled();
    expect(spies.renderBootFailed).not.toHaveBeenCalled();
  });

  it('renders BootFailed when bootWorkspaceAuthSession rejects', async () => {
    const failure = new Error('auth callback failed');
    const { deps, spies } = baseDeps({
      bootWorkspaceAuthSession: async () => {
        throw failure;
      },
    });

    await bootApp(deps);

    expect(spies.renderBootFailed).toHaveBeenCalledWith(failure);
    expect(spies.renderRouter).not.toHaveBeenCalled();
    expect(spies.renderServerUnreachable).not.toHaveBeenCalled();
  });

  it('reloads once on a chunk-load error from importRouter and falls back to BootFailed on repeat within 30s', async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 5_000_000;
    const chunkError = new TypeError('Failed to fetch dynamically imported module: https://app.ludy.vn/assets/router.js');

    const first = baseDeps({
      importRouter: async () => {
        throw chunkError;
      },
      tryChunkReload: () => tryChunkReloadOnce({ storage, now: () => now, reload }),
    });
    await bootApp(first.deps);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(BOOT_CHUNK_RELOAD_KEY)).toBe('5000000');
    expect(first.spies.renderBootFailed).not.toHaveBeenCalled();

    now += 5_000;
    const second = baseDeps({
      importRouter: async () => {
        throw chunkError;
      },
      tryChunkReload: () => tryChunkReloadOnce({ storage, now: () => now, reload }),
    });
    await bootApp(second.deps);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.spies.renderBootFailed).toHaveBeenCalledWith(chunkError);
    expect(second.spies.renderRouter).not.toHaveBeenCalled();
  });

  it('renders BootFailed directly without reloading on a non-chunk importRouter error', async () => {
    const reload = vi.fn();
    const runtimeError = new ReferenceError('router init crashed');
    const { deps, spies } = baseDeps({
      importRouter: async () => {
        throw runtimeError;
      },
      tryChunkReload: () => {
        reload();
        return true;
      },
    });

    await bootApp(deps);

    expect(reload).not.toHaveBeenCalled();
    expect(spies.renderBootFailed).toHaveBeenCalledWith(runtimeError);
    expect(spies.renderRouter).not.toHaveBeenCalled();
  });

  it('awaits ensureLocaleLoaded before rendering the router or ServerUnreachable', async () => {
    const order: string[] = [];
    const { deps, spies } = baseDeps({
      loadConfig: async () => {
        order.push('loadConfig');
        return { brandName: 'Ludy' };
      },
      ensureLocaleLoaded: async () => {
        order.push('ensureLocaleLoaded');
      },
      renderRouter: () => {
        order.push('renderRouter');
      },
    });
    await bootApp(deps);
    expect(order).toContain('ensureLocaleLoaded');
    expect(order.indexOf('ensureLocaleLoaded')).toBeLessThan(order.indexOf('renderRouter'));
    expect(spies.renderBootFailed).not.toHaveBeenCalled();

    const unreachableOrder: string[] = [];
    const unreachable = baseDeps({
      loadConfig: async () => {
        throw new Error('offline');
      },
      ensureLocaleLoaded: async () => {
        await Promise.resolve();
        unreachableOrder.push('localeReady');
      },
      renderServerUnreachable: () => {
        unreachableOrder.push('renderServerUnreachable');
      },
    });
    await bootApp(unreachable.deps);
    expect(unreachableOrder).toEqual(['localeReady', 'renderServerUnreachable']);
  });

  it('reloads once when ensureLocaleLoaded fails with a chunk-load error', async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const chunkError = new TypeError('Failed to fetch dynamically imported module: https://app.ludy.vn/assets/vi.js');
    const { deps, spies } = baseDeps({
      ensureLocaleLoaded: async () => {
        throw chunkError;
      },
      tryChunkReload: () => tryChunkReloadOnce({ storage, now: () => 5_000_000, reload }),
    });
    await bootApp(deps);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(spies.renderBootFailed).not.toHaveBeenCalled();
    expect(spies.renderRouter).not.toHaveBeenCalled();
  });

  it('starts hydrateQueryCache in parallel with loadConfig and runs verifyHydratedSession before renderRouter (#13280)', async () => {
    const order: string[] = [];
    const { deps, spies } = baseDeps({
      loadConfig: async () => {
        order.push('loadConfig');
        return { brandName: 'Ludy' };
      },
      hydrateQueryCache: async () => {
        order.push('hydrateQueryCache');
      },
      bootWorkspaceAuthSession: async ({ prepareNavigation }) => {
        await prepareNavigation();
        order.push('authSettled');
      },
      verifyHydratedSession: async () => {
        order.push('verifyHydratedSession');
      },
      renderRouter: () => {
        order.push('renderRouter');
      },
    });
    await bootApp(deps);
    expect(order).toContain('hydrateQueryCache');
    expect(order.indexOf('hydrateQueryCache')).toBeLessThan(order.indexOf('verifyHydratedSession'));
    expect(order.indexOf('authSettled')).toBeLessThan(order.indexOf('verifyHydratedSession'));
    expect(order.indexOf('verifyHydratedSession')).toBeLessThan(order.indexOf('renderRouter'));
    expect(spies.renderBootFailed).not.toHaveBeenCalled();

    // A failing IndexedDB hydration hook must never break boot.
    const degraded = baseDeps({
      hydrateQueryCache: async () => {
        throw new Error('IDB blocked');
      },
    });
    await bootApp(degraded.deps);
    expect(degraded.spies.renderRouter).toHaveBeenCalledTimes(1);
    expect(degraded.spies.renderBootFailed).not.toHaveBeenCalled();
  });
});

describe('BootFailed', () => {
  const render = (locale: 'vi' | 'en') =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <BootFailed />
      </IntlProvider>,
    );

  const words = (locale: 'vi' | 'en') =>
    (catalog(locale) as unknown as { common: { error: string; unknownError: string; reload: string } }).common;

  it('renders error heading, description, and reload button in Vietnamese', () => {
    const html = render('vi');
    const common = words('vi');
    expect(html).toContain(`<h1`);
    expect(html).toContain(common.error);
    expect(html).toContain(common.unknownError);
    expect(html).toContain(`<button`);
    expect(html).toContain('type="button"');
    expect(html).toContain(common.reload);
  });

  it('renders error heading, description, and reload button in English', () => {
    const html = render('en');
    const common = words('en');
    expect(html).toContain(`<h1`);
    expect(html).toContain(common.error);
    expect(html).toContain(common.unknownError);
    expect(html).toContain(`<button`);
    expect(html).toContain('type="button"');
    expect(html).toContain(common.reload);
  });
});
