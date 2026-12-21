// SPDX-License-Identifier: AGPL-3.0-only
// Simplified organization creation screen (#6923), rendered on the server:
// asks only for the organization name (first) and organization kind (OrgKindPicker),
// and does not render tax code, address, or invite email inputs.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        return node([...path, prop]);
      },
    });
  return {
    client: { org: { create: vi.fn() } },
    orpc: node([]),
    queryClient: queryClientHolder.current,
    errorMessage: (e: unknown) => String(e),
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ to, children, className }: { to: string; children: unknown; className?: string }) => (
    <a href={to} className={className}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance'], taxCodeLookup: true, supportUrl: null }),
  auth: {},
  authErrorText: () => '',
  authFailure: () => ({}),
}));

vi.mock('../src/lib/session-actions.ts', () => ({
  signOut: vi.fn(),
}));

const { OnboardingPage } = await import('../src/routes/onboarding.tsx');

function renderPage(orgs: { slug: string; name: string }[] = [], locale: 'vi' | 'en' = 'vi'): string {
  const qc = queryClientHolder.current;
  qc.clear();
  qc.setQueryData(['me', 'get'], { orgs });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <OnboardingPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('OnboardingPage', () => {
  beforeEach(() => {
    queryClientHolder.current.clear();
  });

  it('renders the required organization name input first, followed by OrgKindPicker, and omits tax code, address, and invite email fields', () => {
    const html = renderPage();
    const formMatch = html.match(/<form[^>]*>([\s\S]*?)<\/form>/);
    expect(formMatch).not.toBeNull();
    const formHtml = formMatch?.[1] ?? '';

    // Name input is rendered first, before the OrgKindPicker fieldset.
    const nameLabelIdx = formHtml.indexOf(viMessages.onboarding.nameLabel);
    const kindFieldsetIdx = formHtml.indexOf('<fieldset');
    expect(nameLabelIdx).toBeGreaterThan(-1);
    expect(kindFieldsetIdx).toBeGreaterThan(nameLabelIdx);

    // Only one non-radio input (the required organization name) plus the OrgKindPicker and Region/Pack radio groups.
    const allInputs = [...formHtml.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
    const nonRadioInputs = allInputs.filter((input) => !input.includes('type="radio"'));
    const kindRadios = allInputs.filter((input) => input.includes('name="onboarding-kind"'));
    const localeRadios = allInputs.filter((input) => input.includes('name="onboarding-localization-pack"'));
    expect(nonRadioInputs).toHaveLength(1);
    expect(nonRadioInputs[0]).toContain('required=""');
    expect(nonRadioInputs[0]).toContain(`placeholder="${viMessages.onboarding.namePlaceholder}"`);
    expect(kindRadios).toHaveLength(2);
    expect(localeRadios).toHaveLength(2);
    expect(formHtml).toContain('data-testid="onboarding-country-select"');
    expect(formHtml).toContain('data-testid="onboarding-currency-select"');

    // Removed fields and controls are absent even with finance and taxCodeLookup enabled in config.
    expect(formHtml).not.toContain('onboarding-tax-code');
    expect(formHtml).not.toContain('Mã số thuế');
    expect(formHtml).not.toContain('Địa chỉ');
    expect(formHtml).not.toContain('Email người cần mời');
    expect(formHtml).not.toContain('type="email"');
    expect(formHtml).not.toContain('inputmode="numeric"');
    expect(formHtml).not.toContain('Tra cứu');

    // Submit button and first-org heading are present; Back link is hidden when the user has no orgs.
    expect(html).toContain(viMessages.onboarding.title);
    expect(formHtml).toContain(viMessages.onboarding.create);
    expect(html).not.toContain(`>${viMessages.onboarding.back}<`);
  });

  it('shows the add-another heading and back link when the user already has an organization', () => {
    const html = renderPage([{ slug: 'acme', name: 'Acme' }]);
    expect(html).toContain(viMessages.onboarding.titleAnother);
    expect(html).toContain(`>${viMessages.onboarding.back}<`);
  });
});
