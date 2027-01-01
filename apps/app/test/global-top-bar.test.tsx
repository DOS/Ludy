// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR checks for Global Top Bar (#4926): fixed cluster order, module/role quick-create gating,
// Vy permission & AI budget meter degradation, and accessible landmarks.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { buildQuickCreateItems } from '../src/lib/quick-create.ts';
import { canUseVy, isVyWorkspacePath, resolveVyDrawerStatus, showTopBarAiPill } from '../src/lib/vy.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance', 'notes', 'projects', 'crm', 'sign'], supportUrl: 'mailto:support@example.com' }),
  serverHasConfig: () => Promise.resolve(false),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: React.ReactNode } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    return (
      <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/overview' }),
  useNavigate: () => () => Promise.resolve(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), clientForOrg: () => node([]), queryClient: apiState.current, errorMessage: String };
});

const { GlobalTopBar } = await import('../src/components/global-top-bar.tsx');
const { DesktopDragStrip } = await import('../src/components/desktop-drag-strip.tsx');
const { BootFailed } = await import('../src/components/boot-failed.tsx');
const { ServerUnreachable } = await import('../src/components/server-unreachable.tsx');
const { PhoneHeader } = await import('../src/components/phone-header.tsx');
const { Logo, LogoMark } = await import('../src/components/ui.tsx');
const { VyDrawerBody } = await import('../src/components/vy-drawer.tsx');

function render(locale: 'vi' | 'en', node: React.ReactNode): string {
  apiState.current.clear();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={apiState.current}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const meterOk: AiMeter = { aiOn: true, percent: 42, state: 'ok', scope: 'org', resetAt: '2026-12-01T00:00:00Z' };
const meterStop: AiMeter = { aiOn: true, percent: 100, state: 'stop', scope: 'org', resetAt: '2026-12-01T00:00:00Z' };
const meterOff: AiMeter = { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-01T00:00:00Z' };

describe('buildQuickCreateItems', () => {
  it('returns empty for viewer regardless of enabled modules', () => {
    expect(
      buildQuickCreateItems({
        modules: ['kernel', 'finance', 'notes', 'projects', 'crm', 'sign'],
        role: 'viewer',
        canCreateTeamTask: true,
        canQuickCapture: true,
      }),
    ).toEqual([]);
  });

  it('includes module-gated write items for member/admin/owner and omits disabled modules', () => {
    const all = buildQuickCreateItems({
      modules: ['kernel', 'finance', 'notes', 'projects', 'crm', 'sign'],
      role: 'owner',
      canCreateTeamTask: true,
      canQuickCapture: true,
    });
    expect(all.map((i) => i.id)).toEqual([
      'uploadDocument',
      'recordExpense',
      'createSalesInvoice',
      'importBankStatement',
      'paySupplier',
      'fileVat',
      'quickCapture',
      'newTeamTask',
      'newNote',
      'newContact',
      'newDeal',
      'newSignEnvelope',
    ]);

    const minimalMember = buildQuickCreateItems({
      modules: ['kernel', 'finance'],
      role: 'member',
      canCreateTeamTask: false,
      canQuickCapture: false,
    });
    // A member does not pay suppliers, file the VAT return or run payroll: those are owners' and admins' (lean nav F10, #4800).
    expect(minimalMember.map((i) => i.id)).toEqual(['uploadDocument', 'recordExpense', 'createSalesInvoice', 'importBankStatement']);
  });
});

describe('vy helpers', () => {
  it('checks vy.use permission explicitly', () => {
    expect(canUseVy(['vy.use', 'finance.proposal.approve'])).toBe(true);
    expect(canUseVy(['finance.proposal.approve'])).toBe(false);
    expect(canUseVy(undefined)).toBe(false);
  });

  it('resolves drawer states for missing permission, AI off, budget stop, and ready', () => {
    expect(resolveVyDrawerStatus({ canUseVy: false, permissionsLoaded: true, meter: meterOk })).toBe('noPermission');
    expect(resolveVyDrawerStatus({ canUseVy: false, permissionsLoaded: false, meter: undefined })).toBe('ready');
    expect(resolveVyDrawerStatus({ canUseVy: true, permissionsLoaded: true, meter: meterOff })).toBe('aiOff');
    expect(resolveVyDrawerStatus({ canUseVy: true, permissionsLoaded: true, meter: meterStop })).toBe('budgetStop');
    expect(resolveVyDrawerStatus({ canUseVy: true, permissionsLoaded: true, meter: meterOk })).toBe('ready');
  });

  it('controls compact AI budget pill visibility', () => {
    expect(showTopBarAiPill(undefined)).toBe(false);
    expect(showTopBarAiPill(meterOff)).toBe(false);
    expect(showTopBarAiPill({ aiOn: true, state: 'ok', percent: null })).toBe(false);
    expect(showTopBarAiPill(meterOk)).toBe(true);
    expect(showTopBarAiPill(meterStop)).toBe(true);
  });

  it('detects /vy workspace paths accurately including encoded slugs and legacy /o prefix (#10720)', () => {
    expect(isVyWorkspacePath('/acme/vy')).toBe(true);
    expect(isVyWorkspacePath('/acme/vy/')).toBe(true);
    expect(isVyWorkspacePath('/acme/vy/threads/123')).toBe(true);
    expect(isVyWorkspacePath('/o/acme/vy')).toBe(true);
    expect(isVyWorkspacePath('/my%20org/vy?tab=1')).toBe(true);
    expect(isVyWorkspacePath('/acme/VY')).toBe(true);
    expect(isVyWorkspacePath('/vy/vy')).toBe(true);

    expect(isVyWorkspacePath('/acme/overview')).toBe(false);
    expect(isVyWorkspacePath('/acme/vy-notes')).toBe(false);
    expect(isVyWorkspacePath('/vy')).toBe(false);
    expect(isVyWorkspacePath('/vy/overview')).toBe(false);
    expect(isVyWorkspacePath('/login')).toBe(false);
  });
});

describe('GlobalTopBar and VyDrawerBody SSR', () => {
  it('maintains slim 40px height and fixed right cluster order (AI meter -> Vy -> + -> Bell -> What\'s New) across Home, Notifications, Apps, and Settings (#13300, #13345, #14200)', () => {
    const items = buildQuickCreateItems({
      modules: ['kernel', 'finance', 'notes', 'projects'],
      role: 'owner',
      canCreateTeamTask: true,
      canQuickCapture: true,
    });
    for (const [pathname, hasSecondary] of [
      ['/acme/overview', false],
      ['/acme/notifications', false],
      ['/acme/journal', true],
      ['/acme/settings', true],
    ] as const) {
      const html = render(
        'vi',
        <GlobalTopBar
          canViewAiBudgets={true}
          slug="acme"
          pathname={pathname}
          hasSecondary={hasSecondary}
          secondaryCollapsed={false}
          onToggleSecondary={hasSecondary ? () => undefined : undefined}
          onOpenPalette={() => undefined}
          paletteKeys="Ctrl K"
          quickCreateItems={items}
          onOpenQuickCapture={() => undefined}
          vyOpen={false}
          onOpenVy={() => undefined}
          canUseVy
          gmName="Vy"
          unreadNotices="3"
          aiMeter={meterOk}
        />,
      );
      expect(html).toContain('<header');
      expect(html).toContain('h-10');
      expect(html).not.toContain('h-12');
      expect(html).not.toContain('<nav');
      const idxAi = html.indexOf('data-testid="topbar-ai-meter"');
      const idxVy = html.indexOf('data-testid="topbar-vy-btn"');
      const idxPlus = html.indexOf('data-testid="shell-quick-capture-btn"');
      const idxBell = html.indexOf('data-testid="topbar-notifications-link"');
      const idxWhatsNew = html.indexOf('data-testid="topbar-whats-new-btn"');
      expect(html).not.toContain('data-testid="topbar-settings-link"');
      expect(html).not.toContain('data-testid="account-menu-trigger"');
      expect(idxAi).toBeGreaterThan(-1);
      expect(idxVy).toBeGreaterThan(idxAi);
      expect(idxPlus).toBeGreaterThan(idxVy);
      expect(idxBell).toBeGreaterThan(idxPlus);
      expect(idxWhatsNew).toBeGreaterThan(idxBell);
      expect(html).toContain('data-testid="topbar-notifications-badge"');
      expect(html).toContain('<span class="sr-only">Thông báo (3)</span>');
      expect(html).toMatch(/data-testid="topbar-notifications-slot"[^>]*class="[^"]*\bw-16\b[^"]*\bjustify-end\b/);
      expect(html).toMatch(/data-testid="topbar-notifications-link"[^>]*class="[^"]*\bh-7\b[^"]*\bw-auto\b/);
      expect(html).not.toMatch(/data-testid="topbar-notifications-badge"[^>]*class="[^"]*\babsolute\b/);
      if (pathname === '/acme/notifications') {
        expect(html).toMatch(/aria-current="page"[^>]*data-testid="topbar-notifications-link"|data-testid="topbar-notifications-link"[^>]*aria-current="page"/);
      } else {
        expect(html).not.toContain('aria-current="page"');
      }
      expect(html).toContain('href="/acme/ai-usage"');
      expect(html).toContain('Ngân sách AI tháng này: 42%');
      // Controls with visible text avoid mismatched aria-label overrides (WCAG 2.5.3); icon-only Vy trigger carries aria-label.
      expect(html).not.toMatch(/data-testid="topbar-search-btn"[^>]*aria-label=/);
      expect(html).not.toMatch(/data-testid="topbar-ai-meter"[^>]*aria-label=/);
      expect(html).toContain('aria-label="Hỏi Vy"');
    }
  });

  it('renders non-link AI pill for members, hides AI pill when AI is off, and flags missing vy.use cleanly', () => {
    const memberHtml = render(
      'en',
      <GlobalTopBar
        canViewAiBudgets={false}
        slug="acme"
        pathname="/acme/overview"
        hasSecondary={false}
        secondaryCollapsed={false}
        onOpenPalette={() => undefined}
        paletteKeys="Ctrl K"
        quickCreateItems={[]}
        vyOpen={false}
        onOpenVy={() => undefined}
        canUseVy={false}
        gmName="Vy"
        aiMeter={meterOk}
      />,
    );
    expect(memberHtml).toContain('data-vy-allowed="false"');
    expect(memberHtml).not.toContain('data-testid="shell-quick-capture-btn"');
    expect(memberHtml).toContain('data-testid="topbar-notifications-link"');
    expect(memberHtml).toMatch(/data-testid="topbar-notifications-link"[^>]*class="[^"]*\bsize-7\b/);
    expect(memberHtml).not.toContain('data-testid="topbar-notifications-badge"');
    expect(memberHtml).toContain('data-testid="topbar-whats-new-btn"');
    expect(memberHtml).toContain('<span class="sr-only">Alerts</span>');
    expect(memberHtml).toContain('data-testid="topbar-ai-meter"');
    expect(memberHtml).not.toContain('href="/acme/ai-usage"');
    const meterSpan = memberHtml.match(/<span[^>]*data-testid="topbar-ai-meter"[^>]*>.*?<\/span><\/span>/s)?.[0]
      ?? memberHtml.slice(memberHtml.indexOf('data-testid="topbar-ai-meter"'));
    expect(meterSpan).toContain('data-testid="topbar-ai-meter"');
    expect(meterSpan).not.toMatch(/<span[^>]*data-testid="topbar-ai-meter"[^>]*aria-label=/);
    expect(meterSpan).toContain('data-slot="tooltip-trigger"');
    expect(meterSpan).toContain('<span aria-hidden="true">AI 42%</span>');
    expect(meterSpan).toContain('<span class="sr-only">Monthly AI budget: 42%</span>');

    const aiOffHtml = render(
      'vi',
      <GlobalTopBar
        canViewAiBudgets={true}
        slug="acme"
        pathname="/acme/overview"
        hasSecondary={false}
        secondaryCollapsed={false}
        onOpenPalette={() => undefined}
        paletteKeys="Ctrl K"
        quickCreateItems={[]}
        vyOpen={false}
        onOpenVy={() => undefined}
        canUseVy
        gmName="Vy"
        aiMeter={meterOff}
      />,
    );
    expect(aiOffHtml).toContain('data-ai-state="off"');
    expect(aiOffHtml).not.toContain('data-testid="topbar-ai-meter"');
  });

  it('renders VyDrawerBody feed and composer', () => {
    const noPerm = render(
      'vi',
      <VyDrawerBody
        slug="acme"
        open
        onClose={() => undefined}
        gmName="Vy"
        canUseVy={false}
        permissionsLoaded
        aiMeter={meterOk}
        todayItems={[]}
        role="member"
        modules={['kernel', 'notes', 'finance']}
      />,
    );
    expect(noPerm).toContain('Dòng tin');
    expect(noPerm).not.toContain('href="/acme/my-work"');

    const aiOff = render(
      'en',
      <VyDrawerBody
        slug="acme"
        open
        onClose={() => undefined}
        gmName="Vy"
        canUseVy
        permissionsLoaded
        aiMeter={meterOff}
        todayItems={[]}
        role="owner"
        modules={['kernel', 'notes', 'finance']}
      />,
    );
    expect(aiOff).toContain('Feed');
    expect(aiOff).not.toContain('href="/acme/inbox"');
  });

  it('avoids duplicate Ludy SVG mark in PhoneHeader while orgName is still undefined', () => {
    const html = render(
      'vi',
      <PhoneHeader
        slug="acme"
        orgName={undefined}
        attention={false}
        onOpenMenu={() => undefined}
        onOpenPalette={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="phone-home-link"');
    expect(html).toContain('min-w-11');
    // Only the phone-home-link renders the brand keycap mark SVG (menu + search use nav-icon SVGs).
    expect(html.match(/viewBox="0 0 92 92"/g)?.length).toBe(1);
  });

  it('renders shared LogoMark cleanly in Logo and PhoneHeader with matching SVG paths', () => {
    const markDefault = render('vi', <LogoMark />);
    const markCustom = render('vi', <LogoMark className="h-8 w-8" />);
    const logoHtml = render('vi', <Logo />);
    const phoneHtml = render(
      'vi',
      <PhoneHeader
        slug="acme"
        orgName="Acme"
        attention={false}
        onOpenMenu={() => undefined}
        onOpenPalette={() => undefined}
      />,
    );

    expect(markDefault).toContain('<svg viewBox="0 0 92 92" class="size-6" aria-hidden="true">');
    expect(markCustom).toContain('<svg viewBox="0 0 92 92" class="h-8 w-8" aria-hidden="true">');
    expect(logoHtml).toContain('<svg viewBox="0 0 92 92" class="h-6 w-6" aria-hidden="true">');
    expect(phoneHtml).toContain(markDefault);

    const innerSvg = (html: string) => {
      const match = /<svg[^>]*viewBox="0 0 92 92"[^>]*>([\s\S]*?)<\/svg>/.exec(html);
      return match?.[1] ?? '';
    };
    expect(innerSvg(markDefault)).not.toBe('');
    expect(innerSvg(logoHtml)).toBe(innerSvg(markDefault));
    expect(innerSvg(phoneHtml)).toBe(innerSvg(markDefault));
  });

  it('hides top-bar and phone-header Vy drawer buttons on /vy while keeping them on other screens (#10720)', () => {
    const vyTopBarHtml = render(
      'vi',
      <GlobalTopBar
        canViewAiBudgets={true}
        slug="acme"
        pathname="/acme/vy"
        hasSecondary={false}
        secondaryCollapsed={true}
        onOpenPalette={() => undefined}
        paletteKeys="Ctrl K"
        quickCreateItems={[]}
        vyOpen={false}
        onOpenVy={() => undefined}
        canUseVy
        gmName="Vy"
        aiMeter={meterOk}
      />,
    );
    expect(vyTopBarHtml).not.toContain('data-testid="topbar-vy-btn"');
    expect(vyTopBarHtml).toContain('href="/acme/vy"');
    expect(vyTopBarHtml).toContain('data-testid="topbar-home-link"');
    expect(vyTopBarHtml).toContain('data-testid="topbar-notifications-link"');
    expect(vyTopBarHtml).toContain('data-testid="topbar-whats-new-btn"');
    expect(vyTopBarHtml.indexOf('data-testid="topbar-whats-new-btn"')).toBeGreaterThan(
      vyTopBarHtml.indexOf('data-testid="topbar-notifications-link"'),
    );
    expect(vyTopBarHtml).not.toContain('data-testid="account-menu-trigger"');

    const hiddenPhoneHtml = render(
      'vi',
      <PhoneHeader
        slug="acme"
        orgName="Acme"
        attention={false}
        onOpenMenu={() => undefined}
        onOpenPalette={() => undefined}
        onOpenVy={() => undefined}
        hideVyTrigger
        gmName="Vy"
      />,
    );
    expect(hiddenPhoneHtml).not.toContain('data-testid="phone-vy-btn"');
    expect(hiddenPhoneHtml).toContain('href="/acme/vy"');

    const visiblePhoneHtml = render(
      'vi',
      <PhoneHeader
        slug="acme"
        orgName="Acme"
        attention={false}
        onOpenMenu={() => undefined}
        onOpenPalette={() => undefined}
        onOpenVy={() => undefined}
        gmName="Vy"
      />,
    );
    expect(visiblePhoneHtml).toContain('data-testid="phone-vy-btn"');
  });

  it('reserves fixed slim topbar quick-create slot while identityPending is true (#13280, #13300)', () => {
    const pendingHtml = render(
      'vi',
      <GlobalTopBar
        canViewAiBudgets={false}
        slug="dos"
        pathname="/dos/vy"
        hasSecondary={false}
        secondaryCollapsed={true}
        onOpenPalette={() => undefined}
        paletteKeys="Ctrl K"
        quickCreateItems={[]}
        vyOpen={false}
        onOpenVy={() => undefined}
        canUseVy={false}
        gmName="Vy"
        identityPending={true}
      />,
    );
    expect(pendingHtml).toContain('data-testid="topbar-quick-create-slot"');
    expect(pendingHtml).toContain('data-testid="topbar-notifications-link"');
    expect(pendingHtml.indexOf('data-testid="topbar-quick-create-slot"')).toBeLessThan(
      pendingHtml.indexOf('data-testid="topbar-notifications-link"'),
    );
    expect(pendingHtml).toContain('size-7');
    expect(pendingHtml).not.toContain('data-testid="account-menu-skeleton"');
    expect(pendingHtml).not.toContain('>dos<');
  });

  it('applies macOS hiddenInset padding and drag/no-drag classes only when hasInsetTitleBar is true (#14199)', () => {
    const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const restoreWindow = () => {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    };
    const renderTopBar = () =>
      render(
        'vi',
        <GlobalTopBar
          canViewAiBudgets={false}
          slug="acme"
          pathname="/acme/overview"
          hasSecondary={true}
          secondaryCollapsed={false}
          onToggleSecondary={() => undefined}
          onOpenPalette={() => undefined}
          paletteKeys="Cmd K"
          quickCreateItems={[]}
          vyOpen={false}
          onOpenVy={() => undefined}
          canUseVy={true}
          gmName="Vy"
        />,
      );

    try {
      // Web / SSR (window undefined): unchanged layout with no inset padding or drag regions.
      delete (globalThis as { window?: unknown }).window;
      const webHtml = renderTopBar();
      expect(webHtml).not.toContain('pl-[76px]');
      expect(webHtml).not.toContain('[-webkit-app-region:drag]');
      expect(webHtml).not.toContain('[-webkit-app-region:no-drag]');

      // Windows / Linux Desktop (hasInsetTitleBar: false): unchanged layout.
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { ludyWorkspace: { hasInsetTitleBar: false } },
      });
      const nonMacHtml = renderTopBar();
      expect(nonMacHtml).not.toContain('pl-[76px]');
      expect(nonMacHtml).not.toContain('[-webkit-app-region:drag]');
      expect(nonMacHtml).not.toContain('[-webkit-app-region:no-drag]');

      // macOS Desktop (hasInsetTitleBar: true): inset padding + draggable header + non-draggable interactive regions.
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { ludyWorkspace: { hasInsetTitleBar: true } },
      });
      const macHtml = renderTopBar();
      const headerOpen = macHtml.match(/<header[^>]*>/)?.[0] ?? '';
      expect(headerOpen).toContain('pl-[76px]');
      expect(headerOpen).toContain('[-webkit-app-region:drag]');
      expect(macHtml).toContain('class="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"');
      expect(macHtml).toContain('class="flex min-w-0 flex-1 justify-center px-2"');
      const searchBtnOpen = macHtml.match(/<button[^>]*data-testid="topbar-search-btn"[^>]*>/)?.[0] ?? '';
      expect(searchBtnOpen).toContain('[-webkit-app-region:no-drag]');
      const rightClusterOpen = macHtml.match(/<div[^>]*data-testid="topbar-utility-cluster"[^>]*>/)?.[0] ?? '';
      expect(rightClusterOpen).toContain('[-webkit-app-region:no-drag]');

      // PhoneHeader (reached via narrow width or page zoom) gets matching inset, drag, and no-drag classes on macOS only.
      const macPhoneHtml = render(
        'vi',
        <PhoneHeader
          slug="acme"
          orgName="Acme"
          attention={false}
          onOpenMenu={() => undefined}
          onOpenPalette={() => undefined}
          onOpenVy={() => undefined}
          gmName="Vy"
        />,
      );
      const phoneHeaderOpen = macPhoneHtml.match(/<header[^>]*data-testid="phone-header"[^>]*>/)?.[0] ?? '';
      expect(phoneHeaderOpen).toContain('pl-[76px]');
      expect(phoneHeaderOpen).toContain('[-webkit-app-region:drag]');
      expect(macPhoneHtml.match(/<a[^>]*data-testid="phone-home-link"[^>]*>/)?.[0] ?? '').toContain('[-webkit-app-region:no-drag]');
      expect(macPhoneHtml.match(/<button[^>]*data-testid="phone-vy-btn"[^>]*>/)?.[0] ?? '').toContain('[-webkit-app-region:no-drag]');
      expect(macPhoneHtml.match(/<button[^>]*data-testid="phone-search"[^>]*>/)?.[0] ?? '').toContain('[-webkit-app-region:no-drag]');

      // Fallback drag strip for non-org screens (/login, /mfa, /onboarding, error/not-found) and boot/offline screens renders only on macOS Desktop.
      const macStripHtml = render('vi', <DesktopDragStrip />);
      expect(macStripHtml).toContain('data-testid="desktop-drag-strip"');
      expect(macStripHtml).toContain('[-webkit-app-region:drag]');
      expect(render('vi', <BootFailed />)).toContain('data-testid="desktop-drag-strip"');
      expect(render('vi', <ServerUnreachable />)).toContain('data-testid="desktop-drag-strip"');

      // Full-screen eSign studio and modal/sheet CSS rules declare no-drag and subtract drag-strip height from min-h-screen/dvh.
      const stylesCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
      expect(stylesCss).toContain("[data-testid='sign-prepare-studio']");
      expect(stylesCss).toContain('-webkit-app-region: no-drag;');
      expect(stylesCss).toContain('min-height: calc(100dvh - 2.5rem);');
      const studioSrc = readFileSync(new URL('../src/components/sign/sign-prepare-studio.tsx', import.meta.url), 'utf8');
      expect(studioSrc).toContain("hasDesktopInsetTitleBar() && 'pl-[76px] lg:pl-[76px]'");

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { ludyWorkspace: { hasInsetTitleBar: false } },
      });
      expect(render('vi', <DesktopDragStrip />)).toBe('');
      expect(render('vi', <BootFailed />)).not.toContain('data-testid="desktop-drag-strip"');
      expect(render('vi', <ServerUnreachable />)).not.toContain('data-testid="desktop-drag-strip"');
      expect(
        render(
          'vi',
          <PhoneHeader
            slug="acme"
            orgName="Acme"
            attention={false}
            onOpenMenu={() => undefined}
            onOpenPalette={() => undefined}
          />,
        ),
      ).not.toContain('[-webkit-app-region:drag]');

      delete (globalThis as { window?: unknown }).window;
      expect(render('vi', <DesktopDragStrip />)).toBe('');
    } finally {
      restoreWindow();
    }
  });
});
