// SPDX-License-Identifier: AGPL-3.0-only
// Per-recorder opt-in toggle for auto-emailing post-meeting summaries to internal org attendees (#13619).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient, mail: true }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: state.qc, errorMessage: (e: unknown) => String(e) };
});
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'meetings'], mailEnabled: state.mail }) }));

const { SummaryMailSetting } = await import('../src/components/summary-mail-setting.tsx');

function render(opts: { enabled: boolean; muted?: boolean; locale?: 'en' | 'vi' }): string {
  state.qc.clear();
  state.qc.setQueryData(['meetings', 'summaryMail', 'get'], { sendToInternalAttendees: opts.enabled });
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <SummaryMailSetting muted={opts.muted === true} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.mail = true;
});

describe('SummaryMailSetting (#13619)', () => {
  it('defaults OFF, explains that external guests are never auto-emailed, and keeps 44px touch targets', () => {
    const html = render({ enabled: false, locale: 'vi' });
    expect(html).toContain('data-testid="summary-mail-setting"');
    expect(html).toContain('min-h-11');
    expect(html).toMatch(/aria-checked="false"|data-state="unchecked"/);
    expect(html).toContain(catalog('vi').notifications.summaryMail.externalNote);
    expect(html).not.toContain(catalog('vi').notifications.summaryMail.mutedNote);
    expect(html).not.toContain(catalog('vi').notifications.summaryMail.mailOff);
  });

  it('shows checked state when enabled, muted note when muted, and mail-off note when outbound email is disabled', () => {
    state.mail = false;
    const html = render({ enabled: true, muted: true, locale: 'en' });
    expect(html).toMatch(/aria-checked="true"|data-state="checked"/);
    expect(html).toContain(catalog('en').notifications.summaryMail.mutedNote);
    expect(html).toContain(catalog('en').notifications.summaryMail.mailOff);
  });

  it('derives muted state from notifications.list cache when rendered without a muted prop', () => {
    state.qc.clear();
    state.qc.setQueryData(['meetings', 'summaryMail', 'get'], { sendToInternalAttendees: false });
    state.qc.setQueryData(['notifications', 'list'], { items: [], muted: ['meetings.summary_ready'] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SummaryMailSetting />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain(catalog('vi').notifications.summaryMail.mutedNote);
  });
});
