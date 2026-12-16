// SPDX-License-Identifier: AGPL-3.0-only
// The send panel of a quote (#2694, bug #2825): it sits inside the editor's <form>, so it must not be a form itself. A nested form's submit bubbles to the editor's
// save, which would run with the same version as the send and make one of them fail. This app's unit tests run without a DOM, so what is pinned here is the markup: no
// form, a plain button and the group's label. That a click sends once and Enter in the address box sends instead of saving is the component's code (sendNow).
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CrmPartyHygieneOutput, Quote } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (args?: { input?: unknown }) => ({ queryKey: [...path, args?.input ?? {}], queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: new QC(), errorMessage: (e: unknown) => String(e) };
});

const { QuoteSendPanel } = await import('../src/components/quote-send.tsx');

const quote = { id: '00000000-0000-4000-8000-000000000001', version: 3, status: 'draft' } as unknown as Quote;

function render(dirty: boolean, wrapInForm = false): string {
  setActiveLocale('vi');
  const panel = <QuoteSendPanel quote={quote} dirty={dirty} onSent={() => undefined} />;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>{wrapInForm ? <form data-testid="quote-editor">{panel}</form> : panel}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('the send panel inside the quote editor (#2825)', () => {
  it('is not a form: a form inside the editor form would submit the editor\'s save with the send', () => {
    const html = render(false);
    expect(html).not.toContain('<form');
    expect(html).toContain('data-testid="quote-send"');
    expect(html).toContain('role="group"');
  });

  it('sends with a plain button, never a submit button, and the editor around it stays the only form', () => {
    const html = render(false, true);
    expect(html.split('<form').length - 1).toBe(1);
    expect(html).not.toContain('type="submit"');
    expect(html).toContain('type="button"');
  });

  it('is not offered to send while the editor has unsaved changes', () => {
    const html = render(true);
    expect(html).toContain('Hãy lưu báo giá trước khi gửi.');
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(render(false)).not.toContain('Hãy lưu báo giá trước khi gửi.');
  });

  it('shows inline bounced-email, MX, and MST risk warnings inside the send panel without nesting forms', () => {
    const partyId = '10000000-0000-4000-8000-000000000099';
    const dealId = '20000000-0000-4000-8000-000000000099';
    const quoteWithParty = {
      id: '00000000-0000-4000-8000-000000000002',
      partyId,
      dealId,
      version: 2,
      status: 'draft',
    } as unknown as Quote;

    const renderWithHygiene = (seeded: CrmPartyHygieneOutput, locale: 'vi' | 'en' = 'vi') => {
      setActiveLocale(locale);
      const qc = new QueryClient();
      qc.setQueryData(['crm', 'contacts', 'hygiene', { partyId, checkMx: false }], seeded);
      return renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <form data-testid="quote-editor">
              <QuoteSendPanel quote={quoteWithParty} dirty={false} onSent={() => undefined} />
            </form>
          </I18nProvider>
        </QueryClientProvider>,
      );
    };

    const bouncedHtml = renderWithHygiene({
      partyId,
      partyVersion: 1,
      emailRisk: {
        partyId,
        partyKind: 'organization',
        partyName: 'Công ty Thử Nghiệm',
        partyVersion: 1,
        email: 'billing@bounced.test',
        suppressed: true,
        suppressionScope: 'all',
        suppressionReason: 'hard_bounce',
        suppressedAt: '2026-12-10T00:00:00.000Z',
        mxStatus: 'unchecked',
        hasOpenDeal: true,
        hasSentQuote: true,
        latestDealId: dealId,
      },
      mstRisk: {
        partyId,
        partyKind: 'organization',
        partyName: 'Công ty Thử Nghiệm',
        partyVersion: 1,
        taxCode: '0301234567',
        cacheId: '30000000-0000-4000-8000-000000000099',
        mstStatus: 'suspended',
        statusText: 'Tạm ngừng kinh doanh',
        storedAddress: '1 Đường A, Q1',
        registeredAddress: '2 Đường B, Q3',
        addressDrifted: true,
        fetchedAt: '2026-12-10T00:00:00.000Z',
        hasOpenDeal: true,
        hasSentQuote: true,
        latestDealId: dealId,
      },
      checkedEmail: 'billing@bounced.test',
      mxStatus: 'no_mx',
      taxLookupEnabled: true,
    });

    expect(bouncedHtml.split('<form').length - 1).toBe(1);
    expect(bouncedHtml).not.toContain('type="submit"');
    expect(bouncedHtml).toContain('data-testid="hygiene-risk-banner"');
    expect(bouncedHtml).toContain('data-slot="alert"');
    expect(bouncedHtml).toContain('role="alert"');
    expect(bouncedHtml).toContain('billing@bounced.test');
    expect(bouncedHtml).toContain('Lỗi trả về vĩnh viễn');
    expect(bouncedHtml).toContain('0301234567');
    expect(bouncedHtml).toContain('Tạm ngừng kinh doanh');
    expect(bouncedHtml).toContain('2 Đường B, Q3');

    const mxOnlyHtml = renderWithHygiene(
      {
        partyId,
        partyVersion: 1,
        emailRisk: null,
        mstRisk: null,
        checkedEmail: 'no-mx@broken-domain.example',
        mxStatus: 'no_mx',
        taxLookupEnabled: false,
      },
      'en',
    );
    expect(mxOnlyHtml.split('<form').length - 1).toBe(1);
    expect(mxOnlyHtml).toContain('data-slot="alert"');
    expect(mxOnlyHtml).toContain('role="status"');
    expect(mxOnlyHtml).toContain('no-mx@broken-domain.example');
    expect(mxOnlyHtml).toContain('Domain cannot receive mail');
  });
});
