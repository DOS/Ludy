// SPDX-License-Identifier: AGPL-3.0-only
// Unit & interactive DOM tests for WorkplaceLauncher (#13302, docs/plan/navigation-shell-v2.md §5):
// 4 SME categories, VI diacritic-insensitive & EN search, pin/unpin toggle, admin-only org apps link,
// role/module filtering, optional Calendar quick-pin chip, and >= 44px mobile Sheet targets.
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { installedApps, visibleApps, type AppId, type InstalledApp } from '../src/lib/apps.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    render ? <>{render}</> : <>{children}</>,
  TooltipContent: ({ children }: { children?: ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const PopoverContext = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Popover: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => h(PopoverContext.Provider, { value: { open, onOpenChange } }, children),
    PopoverTrigger: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(!ctx.open);
          },
        },
        children,
      );
    },
    PopoverContent: ({
      children,
      side,
      align,
      ...rest
    }: {
      children?: ReactNode;
      side?: string;
      align?: string;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverContext);
      if (!ctx.open) return null;
      return h(
        'div',
        { 'data-slot': 'popover-content', 'data-side': side, 'data-align': align, ...rest },
        children,
      );
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', rest, children),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const SheetContext = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Sheet: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => h(SheetContext.Provider, { value: { open, onOpenChange } }, children),
    SheetTrigger: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(SheetContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(!ctx.open);
          },
        },
        children,
      );
    },
    SheetClose: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(SheetContext);
      return h(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.();
            ctx.onOpenChange?.(false);
          },
        },
        children,
      );
    },
    SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(SheetContext);
      if (!ctx.open) return null;
      return h('div', { role: 'dialog', 'data-slot': 'sheet-content', ...rest }, children);
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('h2', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { WORKPLACE_CATEGORIES, WorkplaceLauncher } = await import('../src/components/workplace-launcher.tsx');

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

const ALL_MODULES = Object.keys(MODULE_SCREENS);
const ALL_APPS = installedApps(ALL_MODULES);
const enIntlMessages = enMessages as unknown as typeof viMessages;

function setInputValue(input: FakeDomNode, value: string) {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'search';
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('WorkplaceLauncher (#13302)', () => {
  it('renders all 4 SME categories, filters via VI diacritic-insensitive and EN queries, launches apps, and toggles pin state', async () => {
    const body = domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onToggleHidden = vi.fn();
    const onResetDefaults = vi.fn();
    const onLaunchApp = vi.fn();
    const onToggleSubAppPin = vi.fn();
    const onOpenManageOrgApps = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={viMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="popover"
            slug="acme"
            apps={ALL_APPS}
            currentAppId="crm"
            badges={{ documents: 4 }}
            appDots={{ marketing: true }}
            hiddenSet={new Set<AppId>(['finance'])}
            hasCustomPrefs={true}
            canCustomizeRail={true}
            canManageOrgApps={true}
            pinnedPaths={new Set(['/$slug/calendar'])}
            onToggleSubAppPin={onToggleSubAppPin}
            onToggleHidden={onToggleHidden}
            onResetDefaults={onResetDefaults}
            onLaunchApp={onLaunchApp}
            onOpenManageOrgApps={onOpenManageOrgApps}
            triggerClassName="trigger-btn"
            triggerAriaLabel="Tất cả ứng dụng"
            triggerContent={<span>Ứng dụng</span>}
          />
        </IntlProvider>,
      );
    });

    // Open desktop Popover via rail-workplace-trigger.
    const trigger = body.querySelector('[data-testid="rail-workplace-trigger"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    const popover = body.querySelector('[data-testid="workplace-launcher-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.getAttribute('data-side')).toBe('right');
    expect(popover.getAttribute('data-align')).toBe('start');

    // All 4 SME categories render with localized Vietnamese headings.
    for (const category of WORKPLACE_CATEGORIES) {
      expect(body.querySelector(`[data-testid="workplace-category-${category.id}"]`)).not.toBeNull();
    }
    expect(popover.textContent).toContain('Giao tiếp & Cộng tác');
    expect(popover.textContent).toContain('Kinh doanh & Khách hàng');
    expect(popover.textContent).toContain('Vận hành & Tài chính');
    expect(popover.textContent).toContain('Thông minh & Phân tích');

    // Badge count & attention dot render from already-loaded OrgLayout props (zero extra API calls).
    expect(body.querySelector('[data-testid="workplace-app-badge-finance"]')?.textContent).toBe('4');
    expect(body.querySelector('[data-testid="workplace-app-badge-marketing"]')).not.toBeNull();

    // Pin toggle reflects hiddenSet: finance is unpinned (aria-pressed="false"), crm is pinned ("true").
    const financePin = body.querySelector('[data-testid="workplace-pin-toggle-finance"]')!;
    const crmPin = body.querySelector('[data-testid="workplace-pin-toggle-crm"]')!;
    expect(financePin.getAttribute('aria-pressed')).toBe('false');
    expect(financePin.getAttribute('aria-label')).toBe('Ghim Finance lên thanh trái');
    expect(crmPin.getAttribute('aria-pressed')).toBe('true');
    expect(crmPin.getAttribute('aria-label')).toBe('Bỏ ghim CRM khỏi thanh trái');

    // Vy is permanently pinned at top of AppRail and never appears as an unpinnable card.
    expect(body.querySelector('[data-testid="workplace-pin-toggle-vy"]')).toBeNull();

    // Clicking pin toggle invokes onToggleHidden without launching the app.
    await act(async () => {
      financePin.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(onToggleHidden).toHaveBeenCalledWith('finance');
    expect(onLaunchApp).not.toHaveBeenCalled();

    // Calendar 1-click pin chip works and reflects pinned state.
    const calendarChip = body.querySelector('[data-testid="workplace-quick-pin-calendar"]')!;
    expect(calendarChip).not.toBeNull();
    expect(calendarChip.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      calendarChip.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(onToggleSubAppPin).toHaveBeenCalledWith('/$slug/calendar');

    // Reset default button appears when hasCustomPrefs is true and triggers onResetDefaults.
    const resetBtn = body.querySelector('[data-testid="workplace-reset-default"]')!;
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(onResetDefaults).toHaveBeenCalledTimes(1);

    // Vietnamese diacritic-insensitive search: "tai chinh" matches Finance only.
    const searchInput = body.querySelector('[data-testid="workplace-search-input"]')!;
    await act(async () => {
      setInputValue(searchInput, 'tai chinh');
    });
    expect(body.querySelector('[data-testid="workplace-app-card-finance"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="workplace-app-card-crm"]')).toBeNull();
    expect(body.querySelector('[data-testid="workplace-category-collaboration"]')).toBeNull();

    // English keyword search: "payroll" matches HRM.
    await act(async () => {
      setInputValue(searchInput, 'payroll');
    });
    expect(body.querySelector('[data-testid="workplace-app-card-hr"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="workplace-app-card-finance"]')).toBeNull();

    // Non-matching search shows empty state with clear button.
    await act(async () => {
      setInputValue(searchInput, 'khong-co-app-nao');
    });
    expect(body.querySelector('[data-testid="workplace-empty-state"]')).not.toBeNull();
    await act(async () => {
      body
        .querySelector('[data-testid="workplace-clear-search"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="workplace-app-card-finance"]')).not.toBeNull();

    // Admin footer link points to /$slug/settings/apps and closes popover on click.
    const manageLink = body.querySelector('[data-testid="workplace-manage-apps-link"]')!;
    expect(manageLink).not.toBeNull();
    expect(manageLink.getAttribute('href')).toBe('/acme/settings/apps');
    await act(async () => {
      manageLink.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    });
    expect(onOpenManageOrgApps).toHaveBeenCalledTimes(1);
    expect(body.querySelector('[data-testid="workplace-launcher-popover"]')).toBeNull();

    // Re-open and click an app card body -> navigates and closes popover.
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    await act(async () => {
      body
        .querySelector('[data-testid="workplace-app-launch-finance"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
    });
    expect(onLaunchApp).toHaveBeenCalledWith('/$slug/accounting');
    expect(body.querySelector('[data-testid="workplace-launcher-popover"]')).toBeNull();
  });

  it('enforces org-disabled & role filtering, shows member Cổng nhân viên copy, and omits admin footer for non-admins', async () => {
    const body = domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // Non-manager member in an org with only kernel, hr, finance (no crm/marketing/sign/analytics).
    const memberApps: InstalledApp[] = visibleApps(installedApps(['kernel', 'hr', 'finance']), {
      manager: false,
      hrMember: true,
      showAiConnections: false,
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={viMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="popover"
            slug="acme"
            apps={memberApps}
            currentAppId={null}
            badges={{}}
            appDots={{}}
            hiddenSet={new Set()}
            hasCustomPrefs={false}
            canCustomizeRail={true}
            canManageOrgApps={false}
            onToggleHidden={vi.fn()}
            onResetDefaults={vi.fn()}
            onLaunchApp={vi.fn()}
            triggerClassName="trigger-btn"
            triggerAriaLabel="Tất cả ứng dụng"
            triggerContent={<span>Ứng dụng</span>}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      body
        .querySelector('[data-testid="rail-workplace-trigger"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    // Disabled modules and empty categories never render.
    expect(body.querySelector('[data-testid="workplace-category-growth"]')).toBeNull();
    expect(body.querySelector('[data-testid="workplace-app-card-crm"]')).toBeNull();
    expect(body.querySelector('[data-testid="workplace-app-card-sign"]')).toBeNull();

    // Member sees Cổng nhân viên description for HRM and NO admin footer link or reset button.
    const hrCard = body.querySelector('[data-testid="workplace-app-card-hr"]')!;
    expect(hrCard).not.toBeNull();
    expect(hrCard.textContent).toContain('Cổng nhân viên');
    expect(body.querySelector('[data-testid="workplace-manage-apps-link"]')).toBeNull();
    expect(body.querySelector('[data-testid="workplace-reset-default"]')).toBeNull();

    // Viewer role sees zero HRM card at all.
    const viewerApps: InstalledApp[] = visibleApps(installedApps(['kernel', 'hr', 'finance']), {
      manager: false,
      hrMember: false,
      showAiConnections: false,
    });
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={viMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="popover"
            slug="acme"
            apps={viewerApps}
            currentAppId={null}
            badges={{}}
            appDots={{}}
            hiddenSet={new Set()}
            hasCustomPrefs={false}
            canCustomizeRail={false}
            canManageOrgApps={false}
            onToggleHidden={vi.fn()}
            onResetDefaults={vi.fn()}
            onLaunchApp={vi.fn()}
            triggerClassName="trigger-btn"
            triggerAriaLabel="Tất cả ứng dụng"
            triggerContent={<span>Ứng dụng</span>}
          />
        </IntlProvider>,
      );
    });
    expect(body.querySelector('[data-testid="workplace-app-card-hr"]')).toBeNull();
    // When canCustomizeRail is false (fail-closed unverified org), pin toggles are hidden.
    expect(body.querySelector('[data-testid="workplace-pin-toggle-finance"]')).toBeNull();
  });

  it('renders full-height mobile Sheet with >= 44px touch targets on interactive controls', async () => {
    const body = domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={enIntlMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="sheet"
            slug="acme"
            apps={ALL_APPS}
            currentAppId="teamwork"
            badges={{}}
            appDots={{}}
            hiddenSet={new Set<AppId>(['analytics'])}
            hasCustomPrefs={true}
            canCustomizeRail={true}
            canManageOrgApps={true}
            onToggleHidden={vi.fn()}
            onResetDefaults={vi.fn()}
            onLaunchApp={vi.fn()}
            triggerClassName="min-h-[44px] min-w-[44px]"
            triggerAriaLabel="All apps"
            triggerContent={<span>Apps</span>}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      body
        .querySelector('[data-testid="rail-workplace-trigger"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    const sheet = body.querySelector('[data-testid="workplace-launcher-sheet"]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute('class')).toContain('h-dvh');

    // Every interactive control in mobile Sheet carries >= 44px (min-h-11 / size-11 / min-h-14) targets.
    expect(body.querySelector('[data-testid="workplace-sheet-close"]')?.getAttribute('class')).toContain('size-11');
    expect(body.querySelector('[data-testid="workplace-search-input"]')?.getAttribute('class')).toContain('min-h-11');
    expect(body.querySelector('[data-testid="workplace-reset-default"]')?.getAttribute('class')).toContain('min-h-11');
    expect(body.querySelector('[data-testid="workplace-app-launch-finance"]')?.getAttribute('class')).toContain('min-h-14');
    expect(body.querySelector('[data-testid="workplace-pin-toggle-finance"]')?.getAttribute('class')).toContain('min-h-11 min-w-11');
    expect(body.querySelector('[data-testid="workplace-manage-apps-link"]')?.getAttribute('class')).toContain('min-h-11');

    // English copy parity inside Sheet.
    expect(sheet.textContent).toContain('Collaboration');
    expect(sheet.textContent).toContain('Growth & Revenue');
    expect(sheet.textContent).toContain('Finance & Operations');
    expect(sheet.textContent).toContain('AI & Intelligence');
    expect(sheet.textContent).toContain('Manage organization apps');

    // Active app card uses aria-current="true" (never duplicating aria-current="page" on AppRail).
    const activeLaunch = body.querySelector('[data-testid="workplace-app-launch-teamwork"]');
    expect(activeLaunch?.getAttribute('aria-current')).toBe('true');
    expect(activeLaunch?.getAttribute('data-active')).toBe('true');

    // Clicking Reset to default moves focus safely to the search input instead of dropping focus.
    const onReset = vi.fn();
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={enIntlMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="sheet"
            slug="acme"
            apps={ALL_APPS}
            currentAppId="teamwork"
            badges={{}}
            appDots={{}}
            hiddenSet={new Set<AppId>(['analytics'])}
            hasCustomPrefs={true}
            canCustomizeRail={true}
            canManageOrgApps={true}
            onToggleHidden={vi.fn()}
            onResetDefaults={onReset}
            onLaunchApp={vi.fn()}
            triggerClassName="min-h-[44px] min-w-[44px]"
            triggerAriaLabel="All apps"
            triggerContent={<span>Apps</span>}
          />
        </IntlProvider>,
      );
    });
    await act(async () => {
      body
        .querySelector('[data-testid="workplace-reset-default"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(body.querySelector('[data-testid="workplace-search-input"]'));

    // Switching org slug closes the launcher and clears transient search state.
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={enIntlMessages} timeZone="Asia/Ho_Chi_Minh">
          <WorkplaceLauncher
            mode="sheet"
            slug="other-org"
            apps={ALL_APPS}
            currentAppId="teamwork"
            badges={{}}
            appDots={{}}
            hiddenSet={new Set<AppId>()}
            hasCustomPrefs={false}
            canCustomizeRail={true}
            canManageOrgApps={false}
            onToggleHidden={vi.fn()}
            onResetDefaults={onReset}
            onLaunchApp={vi.fn()}
            triggerClassName="min-h-[44px] min-w-[44px]"
            triggerAriaLabel="All apps"
            triggerContent={<span>Apps</span>}
          />
        </IntlProvider>,
      );
    });
    expect(body.querySelector('[data-testid="workplace-launcher-sheet"]')).toBeNull();
  });

  it('keeps complete VI/EN i18n parity for workplace and rail pin/unpin copy without em dashes', () => {
    const checkStrings = (obj: Record<string, unknown>, path: string) => {
      for (const [key, value] of Object.entries(obj)) {
        const next = `${path}.${key}`;
        if (typeof value === 'string') {
          expect(value.trim().length, next).toBeGreaterThan(0);
          expect(value, next).not.toContain('\u2014');
        } else if (value && typeof value === 'object') {
          checkStrings(value as Record<string, unknown>, next);
        }
      }
    };
    checkStrings(viMessages.nav.workplace as unknown as Record<string, unknown>, 'vi.nav.workplace');
    checkStrings(enMessages.nav.workplace as unknown as Record<string, unknown>, 'en.nav.workplace');
    expect(Object.keys(viMessages.nav.workplace).sort()).toEqual(Object.keys(enMessages.nav.workplace).sort());
    expect(Object.keys(viMessages.nav.workplace.categories).sort()).toEqual(
      Object.keys(enMessages.nav.workplace.categories).sort(),
    );
    expect(Object.keys(viMessages.nav.workplace.descriptions).sort()).toEqual(
      Object.keys(enMessages.nav.workplace.descriptions).sort(),
    );
    expect(Object.keys(viMessages.nav.appOrderMenu).sort()).toEqual(
      Object.keys(enMessages.nav.appOrderMenu).sort(),
    );
  });
});
