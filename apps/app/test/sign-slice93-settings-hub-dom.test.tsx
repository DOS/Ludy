// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for eSign Slice 93 (#8994): 1-click readiness tab jumps with focus handoff,
// polite live-region announcements, viewer RBAC, and cross-org slug switch state reset.
import { act, useEffect, useMemo, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_SETTINGS_TAB_ID_BY_KIND,
  buildSignSettingsReadiness,
  groupSignSettingsNav,
  type SignSettingsNavItem,
  type SignSettingsTabKind,
} from '../src/lib/sign-settings-readiness.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignSettingsReadinessBar } = await import(
  '../src/components/sign/sign-settings-readiness-bar.tsx'
);

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

function SettingsHubHost({
  initialSlug = 'org-alpha',
  role = 'owner',
}: {
  initialSlug?: string;
  role?: 'owner' | 'viewer';
}) {
  const [slug, setSlug] = useState(initialSlug);
  const [activeTab, setActiveTab] = useState<string>('settings-branding');
  const prevSlugForResetRef = useRef<string | null>(slug);
  const tabButtonRefs = useRef<Partial<Record<SignSettingsTabKind, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    setActiveTab('settings-branding');
  }, [slug]);

  const navItems: SignSettingsNavItem[] = useMemo(
    () => [
      { id: 'settings-branding', kind: 'branding', label: 'Thương hiệu' },
      { id: 'settings-reminders', kind: 'reminders', label: 'Nhắc ký & duyệt' },
      ...(role !== 'viewer'
        ? [
            { id: 'settings-profiles', kind: 'profiles' as const, label: 'Chữ ký & con dấu' },
            { id: 'settings-deposit', kind: 'deposit' as const, label: 'Đặt cọc VietQR' },
          ]
        : []),
      { id: 'settings-playbook', kind: 'playbook', label: 'Quy tắc hợp đồng' },
      { id: 'settings-api-keys', kind: 'api-keys', label: 'API keys' },
      { id: 'settings-ca', kind: 'ca', label: 'Chữ ký số CA' },
      { id: 'settings-webhooks', kind: 'webhooks', label: 'Webhooks' },
    ],
    [role],
  );

  const groupedNav = useMemo(() => groupSignSettingsNav(navItems), [navItems]);
  const activeTabKind = navItems.find((item) => item.id === activeTab)?.kind ?? null;

  const readiness = useMemo(
    () =>
      buildSignSettingsReadiness({
        hasPersonalSignature: false,
        activeOrgStampCount: 0,
        brandingConfigured: false,
        hasDepositProfile: false,
        activePlaybookRuleCount: 0,
        reminderSettingsConfigured: false,
        activeWebhookCount: 0,
        activeApiKeyCount: 0,
        availableTabKinds: navItems.map((item) => item.kind),
      }),
    [navItems],
  );

  const handleJumpToTab = (kind: SignSettingsTabKind) => {
    const targetId = SIGN_SETTINGS_TAB_ID_BY_KIND[kind];
    if (!navItems.some((item) => item.id === targetId)) return;
    setActiveTab(targetId);
    tabButtonRefs.current[kind]?.focus();
  };

  return (
    <div>
      <button
        type="button"
        data-testid="switch-org-btn"
        onClick={() => setSlug((prev) => (prev === 'org-alpha' ? 'org-beta' : 'org-alpha'))}
      >
        Switch org
      </button>

      <SignSettingsReadinessBar
        readiness={readiness}
        activeTabKind={activeTabKind}
        onJumpToTab={handleJumpToTab}
        isReadOnly={role === 'viewer'}
        resetKey={slug}
      />

      <div role="tablist" data-testid="sign-settings-nav">
        {groupedNav.map((group) => (
          <div key={group.id} role="presentation" data-testid={`sign-settings-nav-group-${group.id}`}>
            {group.items.map((item) => (
              <button
                key={item.id}
                ref={(el) => {
                  tabButtonRefs.current[item.kind] = el;
                }}
                type="button"
                role="tab"
                aria-selected={activeTab === item.id}
                data-testid={`sign-settings-tab-${item.kind}`}
                onClick={() => setActiveTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        ))}
      </div>

      <div data-testid="active-tab-readout">{activeTab}</div>
    </div>
  );
}

describe('SignSettingsReadinessBar mounted DOM behavior (Slice 93, #8994)', () => {
  let dom: ReturnType<typeof createScopedDomHarness> | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    if (dom) {
      await dom.teardownScopedDom();
      dom = null;
    }
  });

  async function mountHost(props: { initialSlug?: string; role?: 'owner' | 'viewer' } = {}) {
    dom = createScopedDomHarness();
    const { container } = dom.installScopedDom();
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SettingsHubHost {...props} />
        </IntlProvider>,
      );
    });
    return container;
  }

  it('jumps to incomplete tab, moves keyboard focus to the tab button, and announces in the polite live region', async () => {
    const container = await mountHost({ role: 'owner' });

    const live = byTestId(container, 'sign-settings-readiness-live');
    expect(live?.textContent).toBe('');
    expect(byTestId(container, 'active-tab-readout')?.textContent).toBe('settings-branding');

    await clickNode(byTestId(container, 'sign-settings-readiness-jump-profiles'));

    expect(byTestId(container, 'active-tab-readout')?.textContent).toBe('settings-profiles');
    expect(activeEl()).toBe(byTestId(container, 'sign-settings-tab-profiles'));
    expect(live?.textContent).toContain('Chữ ký & con dấu');
  });

  it('enforces viewer read-only RBAC and allows jumping to accessible tabs only', async () => {
    const container = await mountHost({ role: 'viewer' });

    expect(byTestId(container, 'sign-settings-readiness-readonly')).not.toBeNull();
    expect(byTestId(container, 'sign-settings-readiness-jump-profiles')).toBeNull();
    expect(byTestId(container, 'sign-settings-readiness-jump-deposit')).toBeNull();

    await clickNode(byTestId(container, 'sign-settings-readiness-jump-playbook'));
    expect(byTestId(container, 'active-tab-readout')?.textContent).toBe('settings-playbook');
    expect(activeEl()).toBe(byTestId(container, 'sign-settings-tab-playbook'));
  });

  it('resets active tab and clears live-region announcement cleanly on cross-org slug switch', async () => {
    const container = await mountHost({ initialSlug: 'org-alpha', role: 'owner' });

    await clickNode(byTestId(container, 'sign-settings-readiness-jump-deposit'));
    expect(byTestId(container, 'active-tab-readout')?.textContent).toBe('settings-deposit');
    expect(byTestId(container, 'sign-settings-readiness-live')?.textContent).not.toBe('');

    await clickNode(byTestId(container, 'switch-org-btn'));
    expect(byTestId(container, 'active-tab-readout')?.textContent).toBe('settings-branding');
    expect(byTestId(container, 'sign-settings-readiness-live')?.textContent).toBe('');
  });
});
