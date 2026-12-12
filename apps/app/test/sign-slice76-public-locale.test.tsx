// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 76 (#8406): a Vietnamese/English switch on the public signing pages (ceremony, direct link, public hub).
//   - every page header carries the labelled LocaleSwitcher radiogroup with 44px phone targets
//   - the choice is saved in this browser (localStorage `ludy-locale`) and re-renders the tree
//   - switching on the direct link page keeps the signer's step: no second view request, the OTP step stays
import type { ReactNode } from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { publicDirectSignApi, type PublicDirectSignViewState } from '../src/lib/sign-api.ts';
import { SIGN_DIRECT_PAGE_PATH, SIGN_PAGE_PATH } from '../src/lib/sign-hash.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ orgSlug: 'cong-ty-sao-mai' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'cong-ty-sao-mai',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

// Load react-dom/client with the scoped DOM installed, as the other mounted tests do.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignCeremonyPage } = await import('../src/routes/sign-ceremony.tsx');
const { SignDirectPage } = await import('../src/routes/sign-direct.tsx');
const { SignPublicHubPage } = await import('../src/routes/sign-public-hub.tsx');
const { SignBrandedHeader, SignPublicHeaderActions } = await import('../src/components/sign/sign-public-branding.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

const DIRECT_TOKEN = 'A'.repeat(43);

function memoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
}

function stubPublicWindow(pathname: string, hash = '') {
  vi.stubGlobal('window', {
    location: { origin: 'https://sign.ludy.vn', pathname, search: '', hash, replace: vi.fn() },
    history: { state: null, replaceState: vi.fn() },
    sessionStorage: memoryStorage(),
    localStorage: memoryStorage(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function renderWithLocale(node: ReactNode, locale: 'vi' | 'en'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function expectLocaleSwitcher(html: string, locale: 'vi' | 'en') {
  expect(html).toContain('data-testid="sign-public-locale-switcher"');
  expect(html).toContain('role="radiogroup"');
  expect(html).toContain(locale === 'vi' ? 'aria-label="Ngôn ngữ"' : 'aria-label="Language"');
  expect(html).toContain('data-value="vi"');
  expect(html).toContain('data-value="en"');
  expect(html).toContain('role="radio"');
  // 44px hit targets on a phone (SegmentedControl, DESIGN.md 4.6).
  expect(html).toContain('max-md:min-h-11');
  expect(html).toContain('max-md:min-w-11');
}

describe('public signing pages show a vi/en switch (#8406)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('puts the switcher in the ceremony header in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      stubPublicWindow(SIGN_PAGE_PATH);
      const html = renderWithLocale(<SignCeremonyPage />, locale);
      expectLocaleSwitcher(html, locale);
      expect(html).toContain('data-testid="sign-public-header-actions"');
    }
  });

  it('puts the switcher in the direct link header in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      stubPublicWindow(SIGN_DIRECT_PAGE_PATH);
      const html = renderWithLocale(<SignDirectPage />, locale);
      expectLocaleSwitcher(html, locale);
      expect(html).toContain(locale === 'vi' ? 'Liên kết ký trực tiếp không khả dụng' : 'Direct signing link unavailable');
    }
  });

  it('puts the switcher in the public hub header in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      stubPublicWindow('/-/sign/hub/cong-ty-sao-mai');
      const html = renderWithLocale(<SignPublicHubPage orgSlug="cong-ty-sao-mai" />, locale);
      expectLocaleSwitcher(html, locale);
    }
  });

  it('keeps the page security note next to the switcher', () => {
    const html = renderWithLocale(
      <SignBrandedHeader orgName="Công ty TNHH Sao Mai" rightContent={<SignPublicHeaderActions note="Ghi chú bảo mật" />} />,
      'vi',
    );
    expect(html).toContain('Ghi chú bảo mật');
    expectLocaleSwitcher(html, 'vi');
  });
});

describe('the language choice persists and re-renders (#8406)', () => {
  afterEach(() => {
    setActiveLocale('vi');
    vi.unstubAllGlobals();
  });

  it('saves the choice in localStorage and marks it checked in the switcher', () => {
    const local = memoryStorage();
    vi.stubGlobal('localStorage', local);

    setActiveLocale('en');
    expect(activeLocale()).toBe('en');
    expect(local.store.get('ludy-locale')).toBe('en');

    const html = renderToStaticMarkup(
      <I18nProvider>
        <SignBrandedHeader rightContent={<SignPublicHeaderActions />} />
      </I18nProvider>,
    );
    expect(html).toContain('aria-label="Language"');
    expect(html).toMatch(/aria-checked="true"[^>]*data-value="en"/);
    expect(html).toMatch(/aria-checked="false"[^>]*data-value="vi"/);

    setActiveLocale('vi');
    expect(local.store.get('ludy-locale')).toBe('vi');
  });
});

describe('switching language keeps the direct signer on the same step (#8406)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function flush() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it('re-renders the OTP step in English without fetching the view again', async () => {
    const otpView: PublicDirectSignViewState = {
      state: 'otp_required',
      orgName: 'Công ty TNHH Sao Mai',
      title: 'Hợp đồng dịch vụ 2026',
      description: null,
      roleLabel: 'Khách hàng',
      signerRole: 'signer',
      requireEmailOtp: true,
    };
    const viewSpy = vi.spyOn(publicDirectSignApi, 'view').mockResolvedValue(otpView);

    const local = memoryStorage();
    const session = memoryStorage();
    const location = { origin: 'https://sign.ludy.vn', pathname: SIGN_DIRECT_PAGE_PATH, search: '', hash: `#${DIRECT_TOKEN}` };
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', {
      state: null,
      replaceState: (_state: unknown, _unused: string, url?: string | URL | null) => {
        if (typeof url === 'string') {
          const parsed = new URL(url, location.origin);
          location.pathname = parsed.pathname;
          location.search = parsed.search;
          location.hash = parsed.hash;
        }
      },
    });
    setActiveLocale('vi');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <I18nProvider>
          <SignDirectPage />
        </I18nProvider>,
      );
    });
    await flush();

    expect(viewSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="sign-direct-otp"]')).not.toBeNull();
    expect(container.textContent).toContain('Địa chỉ email của bạn');

    const enRadio = container.querySelector('[role="radio"][data-value="en"]');
    expect(enRadio).not.toBeNull();
    await act(async () => {
      enRadio!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();

    expect(local.store.get('ludy-locale')).toBe('en');
    expect(container.querySelector('[role="radio"][data-value="en"]')?.getAttribute('aria-checked')).toBe('true');
    // Same step, now in English, and no second view request (that would drop the OTP claim and reset the page).
    expect(container.querySelector('[data-testid="sign-direct-otp"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sign-direct-invalid"]')).toBeNull();
    expect(container.textContent).toContain('Your email address');
    expect(container.textContent).not.toContain('Địa chỉ email của bạn');
    expect(viewSpy).toHaveBeenCalledTimes(1);
  });
});
