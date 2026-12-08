// SPDX-License-Identifier: AGPL-3.0-only
// Two-factor UI under OAuth App sign-in (issue #6650): Supabase Auth refuses `/auth/v1/factors/*` for OAuth client
// access tokens, so MfaChallengeForm, TwoFactorCard and StepUpPrompt make zero `/factors/*` calls when
// `oauthSignIn` is configured and instead guide the user to verify or manage 2FA on the identity provider. Non-OAuth
// deployments keep the existing 6-digit TOTP form and enrollment card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { HostedStorage } from '../src/lib/hosted-login.ts';
import {
  clearOauthMfaAttempt,
  hasRecentOauthMfaAttempt,
  markOauthMfaAttempt,
  markOauthStepUpAttempt,
  clearOauthStepUpAttempt,
  OAUTH_MFA_ATTEMPT_KEY,
  OAUTH_MFA_ATTEMPT_TTL_MS,
  OAUTH_STEP_UP_ATTEMPT_KEY,
  OAUTH_STEP_UP_ATTEMPT_TTL_MS,
  oauthStepUpOutcome,
  tokenHasSecondFactor,
  type OauthSignInConfig,
} from '../src/lib/oauth-login.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  oauth: null as OauthSignInConfig | null,
  listFactors: vi.fn(),
  challengeAndVerify: vi.fn(),
  enroll: vi.fn(),
  redirectOauthMfa: vi.fn(),
  accessToken: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: {},
  apiFetch: () => Promise.reject(new Error('not fetched')),
  errorMessage: (e: unknown) => String(e),
}));

vi.mock('../src/lib/auth.ts', () => ({
  auth: () => ({
    mfa: {
      listFactors: state.listFactors,
      challengeAndVerify: state.challengeAndVerify,
      enroll: state.enroll,
      unenroll: vi.fn(),
    },
  }),
  accessToken: state.accessToken,
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => state.oauth,
  redirectOauthMfa: state.redirectOauthMfa,
  verifySecondFactor: state.challengeAndVerify,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MfaChallengeForm, StepUpPrompt, TwoFactorCard } = await import('../src/components/two-factor.tsx');

const OAUTH: OauthSignInConfig = {
  clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
  authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
  tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
  name: 'DOS ID',
};

const FACTOR = { id: 'f1', factor_type: 'totp', status: 'verified' };

function createMemoryStorage(): HostedStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function render(node: ReactElement, locale: 'vi' | 'en' = 'vi', factors?: unknown): string {
  const qc = new QueryClient();
  if (factors !== undefined) qc.setQueryData(['auth', 'factors'], factors);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('two-factor components under OAuth App sign-in (#6650)', () => {
  beforeEach(() => {
    state.oauth = OAUTH;
    state.listFactors.mockReset();
    state.challengeAndVerify.mockReset();
    state.enroll.mockReset();
    state.redirectOauthMfa.mockReset();
  });

  it('MfaChallengeForm renders the provider redirect notice and 44px button without a 6-digit form or /factors calls', () => {
    const htmlVi = render(<MfaChallengeForm onVerified={() => undefined} returnPath="/" />, 'vi');
    expect(htmlVi).toContain('DOS ID');
    expect(htmlVi).toContain('Xác thực với DOS ID');
    expect(htmlVi).toMatch(/\bmin-h-11\b/);
    expect(htmlVi).not.toContain('<form');
    expect(htmlVi).not.toContain('one-time-code');

    const htmlEn = render(<MfaChallengeForm onVerified={() => undefined} returnPath="/" />, 'en');
    expect(htmlEn).toContain('Two-factor verification is completed on DOS ID.');
    expect(htmlEn).toContain('Verify with DOS ID');

    state.oauth = { ...OAUTH, name: null };
    const fallbackEn = render(<MfaChallengeForm onVerified={() => undefined} returnPath="/" />, 'en');
    expect(fallbackEn).toContain('Verify with your sign-in provider');

    expect(state.listFactors).not.toHaveBeenCalled();
    expect(state.challengeAndVerify).not.toHaveBeenCalled();
    expect(state.enroll).not.toHaveBeenCalled();
  });

  it('TwoFactorCard explains 2FA is managed on the provider with zero /factors or enroll calls', () => {
    const htmlVi = render(<TwoFactorCard />, 'vi');
    expect(htmlVi).toContain('Xác thực hai lớp');
    expect(htmlVi).toContain('DOS ID');
    expect(htmlVi).not.toContain('Bật xác thực hai lớp');
    expect(htmlVi).not.toContain('<form');

    const htmlEn = render(<TwoFactorCard />, 'en');
    expect(htmlEn).toContain('managed directly in your account settings on DOS ID');

    expect(state.listFactors).not.toHaveBeenCalled();
    expect(state.enroll).not.toHaveBeenCalled();
  });

  it('StepUpPrompt renders OAuth step-up guidance, pending action, 44px button and cancel without /factors calls', () => {
    const htmlVi = render(<StepUpPrompt action="duyệt chứng từ" onVerified={() => undefined} onCancel={() => undefined} />, 'vi');
    expect(htmlVi).toContain('Xác thực lại để tiếp tục');
    expect(htmlVi).toContain('DOS ID');
    expect(htmlVi).toContain('duyệt chứng từ');
    expect(htmlVi).toContain('Xác thực lại với DOS ID');
    expect(htmlVi).toContain('Hủy thao tác');
    expect(htmlVi).toMatch(/\bmin-h-11\b/);
    expect(htmlVi).not.toContain('one-time-code');

    const htmlEn = render(<StepUpPrompt action="approve posting" onVerified={() => undefined} />, 'en');
    expect(htmlEn).toContain('Re-verify with DOS ID');
    expect(htmlEn).toContain('Waiting to approve posting.');

    expect(state.listFactors).not.toHaveBeenCalled();
    expect(state.challengeAndVerify).not.toHaveBeenCalled();
    expect(state.enroll).not.toHaveBeenCalled();
  });

  it('preserves the 6-digit TOTP form and enrollment card when oauthSignIn is null', () => {
    state.oauth = null;

    const challenge = render(<MfaChallengeForm onVerified={() => undefined} />, 'en');
    expect(challenge).toContain('<form');
    expect(challenge).toContain('autoComplete="one-time-code"');
    expect(challenge).not.toContain('Verify with');

    const card = render(<TwoFactorCard />, 'en', { totp: [], all: [] });
    expect(card).toContain('Turn on two-factor authentication');

    const stepUp = render(<StepUpPrompt action="approve posting" onVerified={() => undefined} />, 'en', { totp: [FACTOR], all: [FACTOR] });
    expect(stepUp).toContain('<form');
    expect(stepUp).toContain('autoComplete="one-time-code"');
  });
});

describe('OAuth /mfa auto-redirect and aal1 loop guard (#6874)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.oauth = OAUTH;
    state.listFactors.mockReset();
    state.challengeAndVerify.mockReset();
    state.enroll.mockReset();
    state.redirectOauthMfa.mockReset();
    state.redirectOauthMfa.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    delete (globalThis as Record<string, unknown>).sessionStorage;
  });

  it('tracks attempt state in sessionStorage with a 5-minute TTL and cleans up expired or corrupt entries', () => {
    const storage = createMemoryStorage();
    const start = 1_700_000_000_000;

    expect(hasRecentOauthMfaAttempt({ storage, now: () => start })).toBe(false);

    markOauthMfaAttempt({ storage, now: () => start });
    expect(storage.data.get(OAUTH_MFA_ATTEMPT_KEY)).toBe(String(start));
    expect(hasRecentOauthMfaAttempt({ storage, now: () => start + 1_000 })).toBe(true);
    expect(hasRecentOauthMfaAttempt({ storage, now: () => start + OAUTH_MFA_ATTEMPT_TTL_MS - 1 })).toBe(true);

    // Expired after TTL: returns false and removes the stale key.
    expect(hasRecentOauthMfaAttempt({ storage, now: () => start + OAUTH_MFA_ATTEMPT_TTL_MS })).toBe(false);
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(false);

    // Corrupt value is ignored and removed.
    storage.setItem(OAUTH_MFA_ATTEMPT_KEY, 'not-a-timestamp');
    expect(hasRecentOauthMfaAttempt({ storage, now: () => start })).toBe(false);
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(false);

    // Explicit clear removes a fresh attempt.
    markOauthMfaAttempt({ storage, now: () => start });
    clearOauthMfaAttempt(storage);
    expect(hasRecentOauthMfaAttempt({ storage, now: () => start + 1_000 })).toBe(false);
  });

  it('auto-redirects immediately once on first /mfa arrival with a loading status and no manual click-through button', async () => {
    const body = domHarness.installScopedDom();
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = new QueryClient();
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MfaChallengeForm onVerified={() => undefined} returnPath="/" autoRedirect />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.redirectOauthMfa).toHaveBeenCalledTimes(1);
    expect(state.redirectOauthMfa).toHaveBeenCalledWith('/');
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(true);
    expect(container.textContent).toContain('Đang chuyển tới DOS ID để xác thực hai lớp...');
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('breaks the aal1 redirect loop on second arrival, shows actionable error in vi/en, and retries manually once on click', async () => {
    const body = domHarness.installScopedDom();
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;
    markOauthMfaAttempt({ storage });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = new QueryClient();
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MfaChallengeForm onVerified={() => undefined} returnPath="/" autoRedirect />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.redirectOauthMfa).not.toHaveBeenCalled();
    expect(container.textContent).toContain('DOS ID đã trả về phiên đăng nhập khi chưa hoàn tất xác thực hai lớp.');
    const retryButton = container.querySelector('button');
    expect(retryButton).not.toBeNull();
    expect(retryButton?.textContent).toContain('Thử xác thực lại với DOS ID');
    expect(String(retryButton?.getAttribute('class') ?? '')).toMatch(/\bmin-h-11\b/);

    // Verify English copy renders cleanly when loop-blocked.
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MfaChallengeForm onVerified={() => undefined} returnPath="/" autoRedirect />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(state.redirectOauthMfa).not.toHaveBeenCalled();
    expect(container.textContent).toContain('DOS ID returned a session without completing two-factor authentication.');
    expect(container.textContent).toContain('Try verifying again with DOS ID');

    // Manual retry clears and re-marks the guard, then calls redirectOauthMfa once.
    const enRetryButton = container.querySelector('button');
    expect(enRetryButton).not.toBeNull();
    await act(async () => {
      enRetryButton!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(state.redirectOauthMfa).toHaveBeenCalledTimes(1);
    expect(state.redirectOauthMfa).toHaveBeenCalledWith('/');
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(true);
  });

  it('clears the loop guard and shows a retry button if auto-redirect throws', async () => {
    const body = domHarness.installScopedDom();
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;
    state.redirectOauthMfa.mockRejectedValueOnce(new Error('storage blocked'));

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = new QueryClient();
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MfaChallengeForm onVerified={() => undefined} returnPath="/" autoRedirect />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.redirectOauthMfa).toHaveBeenCalledTimes(1);
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(false);
    expect(container.textContent).toContain('Could not open the verification page. Please try again.');
    expect(container.querySelector('button')?.textContent).toContain('Verify with DOS ID');
  });

  it('does not auto-redirect when autoRedirect is omitted (in-app step-up dialogs)', async () => {
    const body = domHarness.installScopedDom();
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const qc = new QueryClient();
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <MfaChallengeForm onVerified={() => undefined} returnPath="/" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.redirectOauthMfa).not.toHaveBeenCalled();
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(false);
    expect(container.querySelector('button')?.textContent).toContain('Verify with DOS ID');
  });
});

// An unsigned JWT with these claims: the helpers read the payload and never verify it.
function fakeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'ES256', typ: 'JWT' })}.${part(claims)}.signature`;
}

const OLD_SESSION = '0b6c3f1e-2d4a-4c8b-9e7f-1a2b3c4d5e6f';
const NEW_SESSION = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a';
// What a Supabase Auth OAuth 2.1 server issues on an authorization code (v2.199.0): a new session, aal1, one first-factor amr entry.
const OAUTH_ONLY_AMR = [{ method: 'oauth_provider/authorization_code', timestamp: 1_765_000_000 }];

describe('OAuth step-up round trip that comes back without a second factor (#7255)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.oauth = OAUTH;
    state.listFactors.mockReset();
    state.redirectOauthMfa.mockReset();
    state.redirectOauthMfa.mockResolvedValue(undefined);
    state.accessToken.mockReset();
    state.accessToken.mockResolvedValue(null);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    delete (globalThis as Record<string, unknown>).sessionStorage;
  });

  it('reads a second factor in the amr the way the kernel does, and nothing else', () => {
    expect(tokenHasSecondFactor({ amr: OAUTH_ONLY_AMR })).toBe(false);
    expect(tokenHasSecondFactor({ amr: [{ method: 'password', timestamp: 1 }] })).toBe(false);
    expect(tokenHasSecondFactor({ amr: ['totp'] })).toBe(false);
    expect(tokenHasSecondFactor({ amr: 'totp' })).toBe(false);
    // The kernel skips an entry without a finite timestamp, so the screen does too.
    expect(tokenHasSecondFactor({ amr: [{ method: 'totp' }] })).toBe(false);
    expect(tokenHasSecondFactor({ amr: [{ method: 'totp', timestamp: '1765000100' }] })).toBe(false);
    expect(tokenHasSecondFactor(null)).toBe(false);
    for (const method of ['totp', 'mfa/totp', 'phone', 'mfa/phone', 'webauthn', 'mfa/webauthn']) {
      expect(tokenHasSecondFactor({ amr: [...OAUTH_ONLY_AMR, { method, timestamp: 1_765_000_100 }] })).toBe(true);
    }
  });

  it('says re-verifying cannot help only when a new session came back with no second factor', () => {
    const storage = createMemoryStorage();
    const start = 1_765_000_000_000;
    const before = fakeJwt({ session_id: OLD_SESSION, amr: OAUTH_ONLY_AMR });

    // No attempt yet: the normal button.
    expect(oauthStepUpOutcome(before, { storage, now: () => start })).toBe('none');

    markOauthStepUpAttempt(before, { storage, now: () => start });
    expect(JSON.parse(storage.data.get(OAUTH_STEP_UP_ATTEMPT_KEY) ?? 'null')).toEqual({ at: start, sessionId: OLD_SESSION });

    // The person came back without finishing on the provider: still the session it left from.
    expect(oauthStepUpOutcome(before, { storage, now: () => start + 1_000 })).toBe('none');
    // The provider signed them in again (a new session) and the token names no second factor: the loop.
    const after = fakeJwt({ session_id: NEW_SESSION.toUpperCase(), amr: OAUTH_ONLY_AMR });
    expect(oauthStepUpOutcome(after, { storage, now: () => start + 1_000 })).toBe('noSecondFactor');
    // A new session that does carry a second factor: the provider did its part, nothing to say.
    const withTotp = fakeJwt({ session_id: NEW_SESSION, amr: [{ method: 'totp', timestamp: 1_765_000_050 }, ...OAUTH_ONLY_AMR] });
    expect(oauthStepUpOutcome(withTotp, { storage, now: () => start + 1_000 })).toBe('none');
    // No token, or one without a session id: nothing is concluded.
    expect(oauthStepUpOutcome(null, { storage, now: () => start + 1_000 })).toBe('none');
    expect(oauthStepUpOutcome(fakeJwt({ amr: OAUTH_ONLY_AMR }), { storage, now: () => start + 1_000 })).toBe('none');

    // Expired after the TTL: removed.
    expect(oauthStepUpOutcome(after, { storage, now: () => start + OAUTH_STEP_UP_ATTEMPT_TTL_MS })).toBe('none');
    expect(storage.data.has(OAUTH_STEP_UP_ATTEMPT_KEY)).toBe(false);

    // Unreadable records are ignored and removed.
    for (const raw of ['not json', '{"at":"x","sessionId":null}', '{"at":1}', 'null']) {
      storage.setItem(OAUTH_STEP_UP_ATTEMPT_KEY, raw);
      expect(oauthStepUpOutcome(after, { storage, now: () => start })).toBe('none');
      expect(storage.data.has(OAUTH_STEP_UP_ATTEMPT_KEY)).toBe(false);
    }

    // Started with no session at all: any session that comes back without a second factor is the loop.
    markOauthStepUpAttempt(null, { storage, now: () => start });
    expect(oauthStepUpOutcome(after, { storage, now: () => start + 1_000 })).toBe('noSecondFactor');
    clearOauthStepUpAttempt(storage);
    expect(storage.data.has(OAUTH_STEP_UP_ATTEMPT_KEY)).toBe(false);
  });

  async function mountStepUp(locale: 'vi' | 'en') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            <StepUpPrompt action={locale === 'vi' ? 'cài mẫu Kế toán trưởng' : 'install the Chief accountant template'} onVerified={() => undefined} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    // The dialog reads the session token after mounting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return container;
  }

  it('records the session before the redirect, then shows the plain message in vi and en instead of the same loop', async () => {
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;
    const before = fakeJwt({ session_id: OLD_SESSION, amr: OAUTH_ONLY_AMR });
    state.accessToken.mockResolvedValue(before);

    // First time: the normal button, no message; pressing it records the session it leaves from, then redirects.
    let container = await mountStepUp('vi');
    expect(container.textContent).toContain('Xác thực lại với DOS ID');
    expect(container.textContent).not.toContain('không gửi kèm xác nhận xác thực hai lớp');
    const button = container.querySelector('button');
    await act(async () => {
      button!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.redirectOauthMfa).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.data.get(OAUTH_STEP_UP_ATTEMPT_KEY) ?? 'null')).toMatchObject({ sessionId: OLD_SESSION });
    await domHarness.teardownScopedDom();

    // Back from DOS ID on a new session that still names no second factor: say so plainly, keep a retry.
    state.accessToken.mockResolvedValue(fakeJwt({ session_id: NEW_SESSION, amr: OAUTH_ONLY_AMR }));
    container = await mountStepUp('vi');
    expect(container.textContent).toContain('DOS ID đã đăng nhập lại cho bạn nhưng không gửi kèm xác nhận xác thực hai lớp');
    expect(container.textContent).toContain('Hãy bật xác thực hai lớp trong tài khoản DOS ID rồi thử lại.');
    expect(container.querySelector('button')?.textContent).toContain('Thử xác thực lại với DOS ID');
    expect(String(container.querySelector('button')?.getAttribute('class') ?? '')).toMatch(/\bmin-h-11\b/);
    await domHarness.teardownScopedDom();

    container = await mountStepUp('en');
    expect(container.textContent).toContain('DOS ID signed you in again but did not confirm two-factor verification');
    expect(container.textContent).toContain('Try verifying again with DOS ID');
    expect(state.listFactors).not.toHaveBeenCalled();
  });

  it('keeps the normal button when the provider sent a second factor', async () => {
    const storage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = storage;
    markOauthStepUpAttempt(fakeJwt({ session_id: OLD_SESSION, amr: OAUTH_ONLY_AMR }), { storage });
    state.accessToken.mockResolvedValue(fakeJwt({ session_id: NEW_SESSION, amr: [{ method: 'totp', timestamp: 1_765_000_050 }] }));
    const container = await mountStepUp('en');
    expect(container.textContent).not.toContain('did not confirm two-factor verification');
    expect(container.querySelector('button')?.textContent).toContain('Re-verify with DOS ID');
  });
});
