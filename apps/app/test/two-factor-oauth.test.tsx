// SPDX-License-Identifier: AGPL-3.0-only
// Two-factor UI under OAuth App sign-in (issue #6650): Supabase Auth refuses `/auth/v1/factors/*` for OAuth client
// access tokens, so MfaChallengeForm, TwoFactorCard and StepUpPrompt make zero `/factors/*` calls when
// `oauthSignIn` is configured and instead guide the user to verify or manage 2FA on the identity provider. Non-OAuth
// deployments keep the existing 6-digit TOTP form and enrollment card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { OauthSignInConfig } from '../src/lib/oauth-login.ts';

const state = vi.hoisted(() => ({
  oauth: null as OauthSignInConfig | null,
  listFactors: vi.fn(),
  challengeAndVerify: vi.fn(),
  enroll: vi.fn(),
  redirectOauthMfa: vi.fn(),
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
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => state.oauth,
  redirectOauthMfa: state.redirectOauthMfa,
  verifySecondFactor: state.challengeAndVerify,
}));

const { MfaChallengeForm, StepUpPrompt, TwoFactorCard } = await import('../src/components/two-factor.tsx');

const OAUTH: OauthSignInConfig = {
  clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
  authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
  tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
  name: 'DOS ID',
};

const FACTOR = { id: 'f1', factor_type: 'totp', status: 'verified' };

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
    expect(challenge).toContain('autocomplete="one-time-code"');
    expect(challenge).not.toContain('Verify with');

    const card = render(<TwoFactorCard />, 'en', { totp: [], all: [] });
    expect(card).toContain('Turn on two-factor authentication');

    const stepUp = render(<StepUpPrompt action="approve posting" onVerified={() => undefined} />, 'en', { totp: [FACTOR], all: [FACTOR] });
    expect(stepUp).toContain('<form');
    expect(stepUp).toContain('autocomplete="one-time-code"');
  });
});
