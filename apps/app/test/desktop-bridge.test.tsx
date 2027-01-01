// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Ludy Desktop bridge wrapper and Notetaker UI controls (#13825).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  __resetDesktopBridgeForTest,
  desktopNotetakerActions,
  getDesktopNotetakerState,
  hasDesktopInsetTitleBar,
  hasDesktopNotetakerBridge,
  isLudyDesktop,
  isSafeWorkspaceRoute,
  onDesktopNavigateRoute,
  sanitizeNotetakerState,
  setDesktopBadgeCount,
  showDesktopNotification,
  subscribeDesktopNotetakerState,
  type LudyWorkspaceBridge,
} from '../src/lib/desktop-bridge.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params: _params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: unknown;
      [key: string]: unknown;
    }) => createElement('a', { href: to, ...rest }, children),
  };
});

const { DesktopNotetakerBar, DesktopNotetakerPill, isNotetakerPillVisible } = await import(
  '../src/components/desktop-notetaker-controls.tsx'
);

const originalWindow = globalThis.window;

function installMockBridge(bridge: LudyWorkspaceBridge | undefined) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: bridge ? { ludyWorkspace: bridge } : {},
  });
}

function makeMockBridge(overrides?: Partial<LudyWorkspaceBridge>) {
  const navListeners = new Set<(route: string) => void>();
  const stateListeners = new Set<(state: unknown) => void>();
  const bridge: LudyWorkspaceBridge = {
    setBadgeCount: vi.fn(),
    showNotification: vi.fn(),
    onNavigateRoute: vi.fn((cb: (route: string) => void) => {
      navListeners.add(cb);
      return () => {
        navListeners.delete(cb);
      };
    }),
    getNotetakerState: vi.fn(async () => ({
      phase: 'idle',
      elapsedMs: 0,
      pendingRecordings: 0,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: true,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    })),
    onNotetakerState: vi.fn((cb: (state: unknown) => void) => {
      stateListeners.add(cb);
      return () => {
        stateListeners.delete(cb);
      };
    }),
    openRecordConsent: vi.fn(async () => true),
    pauseRecording: vi.fn(async () => true),
    resumeRecording: vi.fn(async () => true),
    stopRecording: vi.fn(async () => true),
    openQuickAdd: vi.fn(async () => true),
    openSettings: vi.fn(async () => true),
    retryPendingRecordings: vi.fn(async () => true),
    ...overrides,
  };
  return {
    bridge,
    emitNav: (route: string) => {
      for (const cb of navListeners) cb(route);
    },
    emitState: (state: unknown) => {
      for (const cb of stateListeners) cb(state);
    },
    stateListenerCount: () => stateListeners.size,
  };
}

const render = (node: ReactNode, locale: 'en' | 'vi' = 'en') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );

describe('desktop-bridge', () => {
  afterEach(() => {
    __resetDesktopBridgeForTest();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  });

  it('acts as a safe no-op outside Ludy Desktop', async () => {
    installMockBridge(undefined);
    expect(isLudyDesktop()).toBe(false);
    expect(hasDesktopInsetTitleBar()).toBe(false);
    expect(hasDesktopNotetakerBridge()).toBe(false);
    expect(() => setDesktopBadgeCount(5)).not.toThrow();
    expect(() => showDesktopNotification('Hello', { route: '/acme/meetings' })).not.toThrow();
    expect(() => onDesktopNavigateRoute(vi.fn())()).not.toThrow();
    expect(await getDesktopNotetakerState()).toBeNull();
    expect(await desktopNotetakerActions.openRecordConsent()).toBe(false);
    expect(render(<DesktopNotetakerBar />)).toBe('');
    expect(render(<DesktopNotetakerPill slug="acme" />)).toBe('');
  });

  it('validates same-origin relative routes and clamps badge/state values', async () => {
    const mock = makeMockBridge();
    installMockBridge(mock.bridge);

    expect(isLudyDesktop()).toBe(true);
    expect(hasDesktopNotetakerBridge()).toBe(true);

    setDesktopBadgeCount(-5);
    setDesktopBadgeCount(-0);
    setDesktopBadgeCount(123456);
    setDesktopBadgeCount(Number.NaN);
    expect(mock.bridge.setBadgeCount).toHaveBeenNthCalledWith(1, 0);
    expect(mock.bridge.setBadgeCount).toHaveBeenNthCalledWith(2, 0);
    expect(mock.bridge.setBadgeCount).toHaveBeenNthCalledWith(3, 9999);
    expect(mock.bridge.setBadgeCount).toHaveBeenCalledTimes(3);

    expect(isSafeWorkspaceRoute('/acme/meetings/42?tab=notes#top')).toBe(true);
    for (const bad of ['//evil.com', 'https://evil.com', '/../admin', '/%2e%2e/x', '/a\\b', '/a\u202e']) {
      expect(isSafeWorkspaceRoute(bad), bad).toBe(false);
    }

    const navCb = vi.fn();
    onDesktopNavigateRoute(navCb);
    mock.emitNav('//evil.com');
    mock.emitNav('/../admin');
    mock.emitNav('/acme/meetings/1');
    expect(navCb).toHaveBeenCalledTimes(1);
    expect(navCb).toHaveBeenCalledWith('/acme/meetings/1');

    showDesktopNotification('Notice', { body: 'Body', route: '//evil.com' });
    expect(mock.bridge.showNotification).toHaveBeenCalledWith('Notice', { body: 'Body' });

    const sanitized = sanitizeNotetakerState({
      phase: 'recording',
      elapsedMs: 999_999_999,
      pendingRecordings: -2,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
      secret: 'strip-me',
    });
    expect(sanitized).toEqual({
      phase: 'recording',
      elapsedMs: 86_400_000,
      pendingRecordings: 0,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    });
    expect(sanitizeNotetakerState(null)).toBeNull();

    expect(await desktopNotetakerActions.openRecordConsent()).toBe(true);
    expect(mock.bridge.openRecordConsent).toHaveBeenCalledTimes(1);
  });

  it('shares one preload IPC listener across subscribers, refreshes on remount, and detaches cleanly', async () => {
    const mock = makeMockBridge();
    installMockBridge(mock.bridge);

    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeDesktopNotetakerState(a);
    const unsubB = subscribeDesktopNotetakerState(b);
    expect(mock.stateListenerCount()).toBe(1);

    mock.emitState({
      phase: 'recording',
      elapsedMs: 12_000,
      pendingRecordings: 0,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: true,
      retryingRecordings: false,
      orgMismatch: false,
    });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    unsubA();
    expect(mock.stateListenerCount()).toBe(1);
    unsubB();
    expect(mock.stateListenerCount()).toBe(0);

    // Remounting fetches fresh state even when cachedState already exists from prior mount.
    const c = vi.fn();
    const unsubC = subscribeDesktopNotetakerState(c);
    await Promise.resolve();
    await Promise.resolve();
    expect(c).toHaveBeenCalled();
    unsubC();
  });

  it('reports hasDesktopInsetTitleBar strictly for boolean true (#14199)', () => {
    installMockBridge(makeMockBridge({ hasInsetTitleBar: true }).bridge);
    expect(hasDesktopInsetTitleBar()).toBe(true);

    installMockBridge(makeMockBridge({ hasInsetTitleBar: false }).bridge);
    expect(hasDesktopInsetTitleBar()).toBe(false);

    installMockBridge(
      makeMockBridge({ hasInsetTitleBar: 'true' as unknown as boolean }).bridge,
    );
    expect(hasDesktopInsetTitleBar()).toBe(false);

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        get ludyWorkspace() {
          throw new Error('blocked');
        },
      },
    });
    expect(hasDesktopInsetTitleBar()).toBe(false);
  });

  it('hides Notetaker UI on older desktop bridges without Notetaker methods', () => {
    installMockBridge({
      setBadgeCount: vi.fn(),
      showNotification: vi.fn(),
      onNavigateRoute: () => () => undefined,
    });
    expect(isLudyDesktop()).toBe(true);
    expect(hasDesktopNotetakerBridge()).toBe(false);
    expect(render(<DesktopNotetakerBar />)).toBe('');
    expect(render(<DesktopNotetakerPill slug="acme" />)).toBe('');
  });

  it('renders Notetaker bar and pill state visibility rules cleanly', () => {
    expect(
      isNotetakerPillVisible({
        phase: 'idle',
        elapsedMs: 0,
        pendingRecordings: 0,
        meetingsEnabled: true,
        reconnectNeeded: false,
        canRecord: true,
        desktopSignedIn: true,
        quickAddAvailable: true,
        retryingRecordings: false,
        orgMismatch: false,
      }),
    ).toBe(false);
    expect(
      isNotetakerPillVisible({
        phase: 'recording',
        elapsedMs: 15_000,
        pendingRecordings: 0,
        meetingsEnabled: true,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: false,
        quickAddAvailable: false,
        retryingRecordings: false,
        orgMismatch: false,
      }),
    ).toBe(false);
    expect(
      isNotetakerPillVisible({
        phase: 'recording',
        elapsedMs: 15_000,
        pendingRecordings: 0,
        meetingsEnabled: true,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: true,
        quickAddAvailable: false,
        retryingRecordings: false,
        orgMismatch: true,
      }),
    ).toBe(false);
    expect(
      isNotetakerPillVisible({
        phase: 'idle',
        elapsedMs: 0,
        pendingRecordings: 2,
        meetingsEnabled: true,
        reconnectNeeded: false,
        canRecord: true,
        desktopSignedIn: true,
        quickAddAvailable: true,
        retryingRecordings: false,
        orgMismatch: false,
      }),
    ).toBe(true);
    expect(
      isNotetakerPillVisible({
        phase: 'recording',
        elapsedMs: 15_000,
        pendingRecordings: 0,
        meetingsEnabled: true,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: true,
        quickAddAvailable: true,
        retryingRecordings: false,
        orgMismatch: false,
      }),
    ).toBe(true);

    const mock = makeMockBridge();
    installMockBridge(mock.bridge);
    const barEn = render(<DesktopNotetakerBar />, 'en');
    expect(barEn).toContain('desktop-notetaker-bar');
    expect(barEn).toContain('Sign in to Ludy Desktop from the tray icon');
    expect(barEn).not.toContain('desktop-notetaker-quick-add-btn');
    expect(barEn).not.toContain('desktop-notetaker-settings-btn');

    const barVi = render(<DesktopNotetakerBar />, 'vi');
    expect(barVi).toContain('Đăng nhập Ludy Desktop từ khay hệ thống');
  });
});
