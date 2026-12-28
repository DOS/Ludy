// SPDX-License-Identifier: AGPL-3.0-only
// The sign-in screen of a deployment that signs in only through the identity provider's OAuth App (AUTH_SIGN_IN=oauth, issue #4704):
// one button, reachable by keyboard and at least 44 px tall, and no password form, sign-up or reset. With the setting off the
// screen is the form with its links, as before.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { OAUTH_ACCOUNT_NOT_ALLOWED_KEY } from '../src/lib/oauth-login.ts';

const config = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@tanstack/react-router', async (importActual) => ({ ...(await importActual<typeof import('@tanstack/react-router')>()), useNavigate: () => vi.fn() }));
vi.mock('../src/i18n/provider.tsx', async (importActual) => ({ ...(await importActual<typeof import('../src/i18n/provider.tsx')>()), LocaleSwitcher: () => null }));
vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));
vi.mock('../src/lib/auth.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ authUrl: 'http://localhost', authAnonKey: null, supportUrl: null, authProviders: [], hostedLogin: null, ...config.current }),
}));

const { AuthPage } = await import('../src/routes/auth.tsx');

const OAUTH = { clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b', authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize', tokenUrl: 'https://id.example.test/auth/v1/oauth/token', name: 'Example ID' };

const render = (mode: 'login' | 'signup' | 'reset', locale: 'en' | 'vi' = 'en') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <AuthPage initialMode={mode} />
    </IntlProvider>,
  );

describe('hosted-only sign-in (AUTH_SIGN_IN=oauth)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['login', 'reset'] as const)('shows one button and no form, field, sign-up or reset in %s mode', (mode) => {
    config.current = { signIn: 'oauth', oauthSignIn: OAUTH };
    const html = render(mode);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('Continue with Example ID');
    expect(html).not.toMatch(/<form|<input|type="password"|type="email"/);
    expect(html).not.toMatch(/Forgot password|Already have an account|Create account|Sign up|Reset/i);
  });

  it('shows the sign-up title, provider explanation, and legal consent links in signup mode (#13150)', () => {
    config.current = {
      signIn: 'oauth',
      oauthSignIn: OAUTH,
      termsUrl: 'https://ludy.vn/terms',
      privacyUrl: 'https://ludy.vn/privacy',
    };

    const viHtml = render('signup', 'vi');
    expect(viHtml.match(/<button/g)).toHaveLength(1);
    expect(viHtml).toContain('<h1 class="mt-6 text-lg font-semibold text-foreground">Tạo tài khoản</h1>');
    expect(viHtml).toContain('Ludy dùng tài khoản Example ID để đăng ký và đăng nhập.');
    expect(viHtml).toContain('Tiếp tục với Example ID');
    expect(viHtml).toContain('https://ludy.vn/terms');
    expect(viHtml).toContain('https://ludy.vn/privacy');
    expect(viHtml).not.toMatch(/<form|<input|type="password"|type="email"/);

    const enHtml = render('signup', 'en');
    expect(enHtml).toContain('<h1 class="mt-6 text-lg font-semibold text-foreground">Create account</h1>');
    expect(enHtml).toContain('Ludy signs you up and in with Example ID.');
    expect(enHtml).toContain('Continue with Example ID');
    expect(enHtml).toContain('https://ludy.vn/terms');
    expect(enHtml).toContain('https://ludy.vn/privacy');

    config.current = { signIn: 'oauth', oauthSignIn: { ...OAUTH, name: null } };
    expect(render('signup', 'vi')).toContain('Ludy dùng nhà cung cấp đăng nhập để tạo và xác thực tài khoản ở bước tiếp theo.');
    expect(render('signup', 'en')).toContain('Ludy uses your sign-in provider to create and verify your account on the next screen.');
  });

  it('makes the button a real, enabled button: in the tab order, at least 44 px tall, with a visible label', () => {
    config.current = { signIn: 'oauth', oauthSignIn: OAUTH };
    const button = /<button[^>]*>/.exec(render('login'))?.[0] ?? '';
    expect(button).toContain('type="button"');
    expect(button).not.toMatch(/\sdisabled(=|\s|>)/);
    expect(button).not.toContain('tabindex="-1"');
    expect(button).toMatch(/\bmin-h-11\b/);
  });

  it('words the button in Vietnamese, and without a name falls back to the generic label', () => {
    config.current = { signIn: 'oauth', oauthSignIn: OAUTH };
    expect(render('login', 'vi')).toContain('Tiếp tục với Example ID');
    config.current = { signIn: 'oauth', oauthSignIn: { ...OAUTH, name: null } };
    expect(render('login')).toContain('Continue with your sign-in provider');
  });

  it('is off by default: the form, its fields and its links stay', () => {
    for (const current of [{}, { signIn: 'form' }, { signIn: 'form', oauthSignIn: null }, { signIn: 'oauth', oauthSignIn: null }]) {
      config.current = current;
      const html = render('login');
      expect(html, JSON.stringify(current)).toContain('<form');
      expect(html).toContain('type="password"');
      expect(html).not.toContain('Example ID');
    }
  });

  it('shows a clear switch-account notice on /login after signing out from ACCOUNT_NOT_ALLOWED (#13412)', () => {
    const store = new Map<string, string>([[OAUTH_ACCOUNT_NOT_ALLOWED_KEY, '1']]);
    vi.stubGlobal('window', {
      location: { search: '' },
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });

    config.current = { signIn: 'oauth', oauthSignIn: OAUTH };
    const oauthEn = render('login', 'en');
    expect(oauthEn).toContain('role="status"');
    expect(oauthEn).toContain('You signed out because the previous account is not allowed on Ludy.');
    expect(oauthEn).toContain('sign out of Example ID first');
    expect(oauthEn.match(/<button/g)).toHaveLength(1);
    expect(oauthEn).not.toMatch(/<form|<input/);

    const oauthVi = render('login', 'vi');
    expect(oauthVi).toContain('Bạn đã đăng xuất vì tài khoản trước đó chưa được phép dùng Ludy.');
    expect(oauthVi).toContain('đăng xuất khỏi Example ID trước');

    config.current = { signIn: 'oauth', oauthSignIn: { ...OAUTH, name: null } };
    expect(render('login', 'en')).toContain('sign out of your sign-in provider first');
    expect(render('login', 'vi')).toContain('đăng xuất khỏi nhà cung cấp đăng nhập trước');

    config.current = { signIn: 'form', oauthSignIn: null };
    expect(render('login', 'en')).toContain('You signed out because the previous account is not allowed on this deployment. Sign in with an allowed email address.');
    expect(render('login', 'vi')).toContain('Bạn đã đăng xuất vì tài khoản trước đó chưa được phép dùng hệ thống này. Hãy đăng nhập bằng email đã được cấp quyền.');
  });
});
