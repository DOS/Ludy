// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #13670: deduplicate "Nền tảng khác" / "Other platforms" in SocialConnectDialog
// and ConnectPlatformGrid so at most one toggle button/section appears even when both manual platforms
// and unavailable OAuth platforms exist.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return {
    orpc: {},
    client: {
      channels: {
        connectSandbox: async () => ({}),
        connectBluesky: async () => ({}),
        connectMastodon: async () => ({}),
        connectWordPress: async () => ({}),
        connectTelegram: async () => ({}),
        connectWhatsApp: async () => ({}),
        connectDiscord: async () => ({}),
      },
    },
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-slot="dialog">{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" aria-modal="true" data-slot="dialog-content" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-header" {...rest}>
      {children}
    </div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 data-slot="dialog-title" {...rest}>
      {children}
    </h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p data-slot="dialog-description" {...rest}>
      {children}
    </p>
  ),
}));

const { ConnectPlatformGrid, SocialConnectDialog } = await import('../src/components/social-connect-dialog.tsx');
type EnabledPlatforms = import('../src/components/social-connect-dialog.tsx').EnabledPlatforms;

const ALL_ENABLED: EnabledPlatforms = {
  readyOAuth: ['facebook_page', 'zalo_oa', 'instagram'],
  unavailableOAuth: ['tiktok', 'x', 'google_business'],
  bluesky: true,
  mastodon: true,
  wordpress: true,
  telegram: true,
  whatsapp: true,
  discord: true,
  sandbox: false,
};

function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return count;
    count += 1;
    pos = idx + needle.length;
  }
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('SocialConnectDialog and ConnectPlatformGrid deduplicate "Nền tảng khác" (#13670)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    testState.qc.clear();
  });

  it('renders at most one "Nền tảng khác" toggle when both manual and unavailable OAuth platforms exist, and reveals both on click', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <SocialConnectDialog
              open
              onOpenChange={() => undefined}
              initialPlatform={null}
              enabled={ALL_ENABLED}
              oauthPending={false}
              oauthError={null}
              onStartOAuth={() => undefined}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const dialog = container.querySelector('[data-testid="connect-dialog"]')!;
    expect(dialog).not.toBeNull();
    // Collapsed: exactly one "Nền tảng khác" occurrence and one toggle button; no duplicate DisclosureCard.
    expect(countMatches(dialog.textContent, 'Nền tảng khác')).toBe(1);
    const toggle = dialog.querySelector('[data-testid="connect-other-platforms-toggle"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(dialog.querySelector('[data-slot="disclosure-card"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="connect-unavailable-platforms"]')).toBeNull();

    // Expanding shows both manual platforms and unavailable OAuth list inside the same section,
    // still with only one "Nền tảng khác" label/button.
    await act(async () => {
      toggle.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(countMatches(dialog.textContent, 'Nền tảng khác')).toBe(1);
    expect(dialog.textContent).toContain('Bluesky');
    expect(dialog.textContent).toContain('Discord');
    const unavailableBox = dialog.querySelector('[data-testid="connect-unavailable-platforms"]')!;
    expect(unavailableBox).not.toBeNull();
    expect(unavailableBox.textContent).toContain('TikTok');
    expect(unavailableBox.textContent).toContain('Google Business Profile');
  });

  it('keeps single "Other platforms" label in English and across ConnectPlatformGrid and edge combinations', () => {
    const enDialog = renderSsr(
      <SocialConnectDialog
        open
        onOpenChange={() => undefined}
        initialPlatform={null}
        enabled={ALL_ENABLED}
        oauthPending={false}
        oauthError={null}
        onStartOAuth={() => undefined}
      />,
      'en',
    );
    expect(countMatches(enDialog, 'Other platforms')).toBe(1);

    const gridVi = renderSsr(
      <ConnectPlatformGrid enabled={ALL_ENABLED} isAdmin oauthPending={false} onPick={() => undefined} />,
      'vi',
    );
    expect(countMatches(gridVi, 'Nền tảng khác')).toBe(1);

    // Only unavailable OAuth platforms (no manual "other" platforms): falls back to single disclosure card.
    const unavailableOnly: EnabledPlatforms = {
      readyOAuth: ['facebook_page'],
      unavailableOAuth: ['tiktok', 'x'],
      bluesky: false,
      mastodon: false,
      wordpress: false,
      telegram: false,
      whatsapp: false,
      discord: false,
      sandbox: false,
    };
    const unavailableOnlyDialog = renderSsr(
      <SocialConnectDialog
        open
        onOpenChange={() => undefined}
        initialPlatform={null}
        enabled={unavailableOnly}
        oauthPending={false}
        oauthError={null}
        onStartOAuth={() => undefined}
      />,
      'vi',
    );
    expect(countMatches(unavailableOnlyDialog, 'Nền tảng khác')).toBe(1);
    expect(unavailableOnlyDialog).toContain('Nền tảng khác (chưa dùng được)');

    // Neither manual nor unavailable platforms: zero "Nền tảng khác" buttons.
    const primaryOnly: EnabledPlatforms = {
      ...unavailableOnly,
      unavailableOAuth: [],
    };
    const primaryOnlyDialog = renderSsr(
      <SocialConnectDialog
        open
        onOpenChange={() => undefined}
        initialPlatform={null}
        enabled={primaryOnly}
        oauthPending={false}
        oauthError={null}
        onStartOAuth={() => undefined}
      />,
      'vi',
    );
    expect(countMatches(primaryOnlyDialog, 'Nền tảng khác')).toBe(0);
  });
});
