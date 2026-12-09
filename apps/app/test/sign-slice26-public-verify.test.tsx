// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 26 (#7831):
//   - Hash fragment parser/scrubber and public verify URL builder
//   - Standalone public SignPublicVerifyPage renders zero workspace/AI chrome
//   - Authenticated SignVerifyPage renders cleanly
//   - VI/EN i18n completeness for sign.verify and zero em/en dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_VERIFY_PAGE_PATH,
  buildPublicVerifyUrl,
  readVerifyCodeFromHash,
} from '../src/lib/sign-hash.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

import { SignPublicVerifyPage, SignVerifyPage } from '../src/routes/sign-verify.tsx';

function renderWithIntl(element: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = testState.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 26 public verification hash helpers (#7831)', () => {
  it('parses valid certificate codes from #code= and bare fragment forms', () => {
    expect(readVerifyCodeFromHash('#code=CS-7831-ABCD-EF01')).toBe('CS-7831-ABCD-EF01');
    expect(readVerifyCodeFromHash('#code=cs-7831-abcd-ef01')).toBe('CS-7831-ABCD-EF01');
    expect(readVerifyCodeFromHash('#CS-7831-ABCD-EF01')).toBe('CS-7831-ABCD-EF01');
    expect(readVerifyCodeFromHash('')).toBeNull();
    expect(readVerifyCodeFromHash('#code=bad!code')).toBeNull();
    expect(readVerifyCodeFromHash('#code=ab')).toBeNull();
  });

  it('builds public verify URL with certificate code strictly in the URL fragment', () => {
    expect(SIGN_VERIFY_PAGE_PATH).toBe('/-/sign/verify');
    expect(buildPublicVerifyUrl('cs-7831-abcd-ef01', 'https://app.ludy.vn/')).toBe(
      'https://app.ludy.vn/-/sign/verify#code=CS-7831-ABCD-EF01',
    );
  });
});

describe('eSign Slice 26 SignPublicVerifyPage and SignVerifyPage SSR (#7831)', () => {
  it('renders standalone public verifier without any workspace partner-note or AI trigger', () => {
    const html = renderWithIntl(<SignPublicVerifyPage />, 'vi');
    expect(html).toContain('data-testid="sign-public-verify-page"');
    expect(html).toContain('data-testid="verify-pdf-dropzone"');
    expect(html).toContain('data-testid="verify-cert-code-input"');
    expect(html).not.toContain('data-testid="verify-partner-note-card"');
    expect(html).not.toContain('data-testid="verify-vy-note-btn"');
  });

  it('renders authenticated workspace SignVerifyPage cleanly', () => {
    const html = renderWithIntl(<SignVerifyPage />, 'vi');
    expect(html).toContain('data-testid="verify-pdf-dropzone"');
    expect(html).toContain('data-testid="verify-cert-code-input"');
  });

  it('has complete VI and EN sign.verify catalogs with zero em/en dashes', () => {
    const viVerify = (catalog('vi') as { sign: { verify: Record<string, string> } }).sign.verify;
    const enVerify = (catalog('en') as { sign: { verify: Record<string, string> } }).sign.verify;
    const viKeys = Object.keys(viVerify).sort();
    const enKeys = Object.keys(enVerify).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      expect(viVerify[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enVerify[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
