// SPDX-License-Identifier: AGPL-3.0-only
// UI, RBAC/AI-off compatibility, interactive cap/filter/pagination, and WCAG 2.2 AA accessibility tests
// for EmailApiUsagePanel (#10559).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmailApiUsageOverviewResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onMutation: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-session-token',
  auth: () => ({ mfa: { listFactors: () => Promise.reject(new Error('not fetched')) } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: () => Promise.reject(new Error('not called')),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => (client.onQuery ? client.onQuery(path, options?.input) : Promise.reject(new Error('not fetched'))),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: { onSuccess?: (data: unknown) => void }) => ({
            ...options,
            mutationFn: (input: unknown) => (client.onMutation ? client.onMutation(path, input) : Promise.resolve({})),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'STEP_UP_REQUIRED'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EmailApiUsagePanel } = await import('../src/components/email-api-usage-panel.tsx');

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"') || tag.includes('aria-hidden="true"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function makeOverview(overrides: Partial<EmailApiUsageOverviewResult> = {}): EmailApiUsageOverviewResult {
  return {
    utcDay: '2026-12-20',
    todaySentCount: 120,
    dailySendCap: 1000,
    windowDays: 30,
    counts: {
      total: 15,
      queued: 2,
      scheduled: 0,
      sending: 1,
      sent: 3,
      delivered: 6,
      bounced: 1,
      complained: 0,
      failed: 1,
      suppressed: 1,
      ambiguous: 0,
      cancelled: 0,
    },
    filteredTotal: 15,
    messages: [
      {
        id: '01950000-0000-7000-8000-000000000201',
        status: 'delivered',
        templateKey: 'email.order_receipt',
        recipientMasked: 'a***e@example.test',
        errorCode: null,
        attempts: 1,
        createdAt: '2026-12-20T01:00:00.000Z',
        sentAt: '2026-12-20T01:00:05.000Z',
        updatedAt: '2026-12-20T01:00:10.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000202',
        status: 'bounced',
        templateKey: 'email.api_v1',
        recipientMasked: null,
        errorCode: '550_USER_UNKNOWN',
        attempts: 1,
        createdAt: '2026-12-19T22:00:00.000Z',
        sentAt: null,
        updatedAt: '2026-12-19T22:01:00.000Z',
      },
    ],
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <QueryClientProvider client={client.current}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            {node}
          </IntlProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

afterEach(() => {
  client.onQuery = null;
  client.onMutation = null;
  client.current.clear();
});

describe('EmailApiUsagePanel (#10559)', () => {
  it('renders UTC daily usage card, Settings API keys link, 30-day counters, masked table, and WCAG 2.2 AA semantics in VI and EN', () => {
    const overview = makeOverview();
    client.current.setQueryData(['email', 'apiUsageOverview', { limit: 20, offset: 0 }], overview);
    client.current.setQueryData(['ai', 'meter', { module: 'email' }], {
      aiOn: true,
      state: 'ok',
      percent: 12,
      resetAt: null,
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(locale, <EmailApiUsagePanel orgSlug="acme" />);
      expect(html).toContain('data-testid="email-api-usage-panel"');
      expect(html).toContain('data-testid="email-api-daily-usage-card"');
      expect(html).toContain('data-testid="email-api-utc-day"');
      expect(html).toContain('2026-12-20');
      expect(html).toContain('120 / 1000');
      expect(html).toContain('12%');
      expect(html).toContain('href="/acme/settings/connections#org-api-keys"');
      expect(html).toContain('data-testid="email-api-daily-scope-note"');
      expect(html).toContain('role="progressbar"');
      expect(html).toContain('aria-valuemax="1000"');
      expect(html).toContain('aria-valuenow="120"');

      // Read-only API Limits & Idempotency Policy summary bar (#10876)
      expect(html).toContain('data-testid="email-api-limits-policy-card"');
      expect(html).toContain('data-testid="email-api-limits-policy-grid"');
      expect(html).toContain('120');
      expect(html).toContain('60');
      expect(html).toContain('64 KB');
      expect(html).toContain('X-RateLimit-Limit');
      expect(html).toContain('X-RateLimit-Remaining');
      expect(html).toContain('X-RateLimit-Reset');
      expect(html).not.toContain('ludy.vn');
      expect(html).not.toContain('ludy.so');

      // Primary 7 counters + non-zero sending & suppressed (ambiguous is 0 so hidden).
      for (const key of ['total', 'queued', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'sending', 'suppressed']) {
        expect(html).toContain(`data-testid="email-api-count-${key}"`);
      }
      expect(html).not.toContain('data-testid="email-api-count-ambiguous"');

      // Masked recipient and purged fallback, never raw email.
      expect(html).toContain('a***e@example.test');
      expect(html).toContain('email.order_receipt');
      expect(html).toContain('550_USER_UNKNOWN');
      expect(html).toContain(catalog(locale).email.messages.purgedRecipient);

      // AI-on Uy read-only attribution with zero "Hỏi Uy" or chat controls.
      expect(html).toContain('data-testid="email-api-coworker-card"');
      expect(html).toContain('data-testid="coworker-attribution"');
      expect(html).toContain('ludy_email_api_messages');
      expect(html).not.toContain('Hỏi Uy');
      expect(html).not.toContain('Ask Uy');

      // WCAG 2.2 AA checks: paired labels, caption, scope="col", >= 44px controls, role="status", aria-valuetext.
      assertPairedLabels(html);
      expect(html).toMatch(/<caption[^>]*class="[^"]*\bsr-only\b[^"]*"/);
      expect(html).toContain('scope="col"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-valuetext="');
    }
  });

  it('keeps full functionality cleanly with zero AI coworker banner or model calls when AI is off', () => {
    const overview = makeOverview({
      counts: {
        total: 4,
        queued: 1,
        scheduled: 0,
        sending: 0,
        sent: 1,
        delivered: 2,
        bounced: 0,
        complained: 0,
        failed: 0,
        suppressed: 0,
        ambiguous: 0,
        cancelled: 0,
      },
      filteredTotal: 4,
    });
    client.current.setQueryData(['email', 'apiUsageOverview', { limit: 20, offset: 0 }], overview);
    client.current.setQueryData(['ai', 'meter', { module: 'email' }], {
      aiOn: false,
      state: 'ok',
      percent: null,
      resetAt: null,
    });

    const html = renderWithIntl('vi', <EmailApiUsagePanel orgSlug="acme" />);
    expect(html).toContain('data-testid="email-api-daily-usage-card"');
    expect(html).toContain('data-testid="email-api-counts-grid"');
    expect(html).toContain('data-testid="email-api-messages-card"');
    expect(html).toContain('a***e@example.test');
    expect(html).not.toContain('data-testid="email-api-coworker-card"');
    expect(html).not.toContain('data-testid="email-api-count-sending"');
    expect(html).not.toContain('data-testid="email-api-count-suppressed"');
    expect(html).not.toContain('data-testid="email-api-count-ambiguous"');
  });

  it('supports inline daily cap update, validation, status filter, and pagination interactively', async () => {
    const domHarness = createScopedDomHarness();
    const recordedQueries: Array<{ path: string[]; input: unknown }> = [];
    const recordedMutations: Array<{ path: string[]; input: unknown }> = [];
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

    try {
      client.onQuery = async (path, input) => {
        recordedQueries.push({ path, input });
        const key = path.join('.');
        if (key === 'ai.meter') {
          return { aiOn: false, state: 'ok', percent: null, resetAt: null };
        }
        if (key === 'email.templates') {
          return { templates: [], builtins: [] };
        }
        if (key === 'email.template') {
          return { template: null, versions: [], allowedFields: [] };
        }
        if (key === 'email.domains') {
          return { domains: [] };
        }
        if (key === 'email.webhooks.list') {
          return { items: [], brokerAvailable: true };
        }
        if (key === 'email.webhooks.deliveries') {
          return { items: [] };
        }
        return makeOverview({ filteredTotal: 45 });
      };
      client.onMutation = async (path, input) => {
        recordedMutations.push({ path, input });
        return { apiDailySendCap: 2500 };
      };

      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('en');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <EmailApiUsagePanel orgSlug="acme" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      // Initial query ran with default limit=20, offset=0.
      expect(recordedQueries.some((q) => q.path.join('.') === 'email.apiUsageOverview')).toBe(true);

      // Invalid cap (0) shows validation alert and calls zero mutations.
      const capInput = container.querySelector('[data-testid="email-api-cap-input"]')!;
      const capForm = container.querySelector('form')!;
      expect(capInput).not.toBeNull();
      expect(capForm).not.toBeNull();

      await act(async () => {
        valueSetter.call(capInput, '0');
        capInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      await act(async () => {
        capForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(recordedMutations).toHaveLength(0);
      expect(container.textContent).toContain(catalog('en').email.apiUsage.capInvalidError);
      expect(capInput.getAttribute('aria-invalid')).toBe('true');
      expect(capInput.getAttribute('aria-describedby')).toContain('-error');

      // Valid cap (2500) submits updateMarketingSetting mutation.
      await act(async () => {
        valueSetter.call(capInput, '2500');
        capInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      await act(async () => {
        capForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(recordedMutations).toHaveLength(1);
      expect(recordedMutations[0]!.path).toEqual(['email', 'updateMarketingSetting']);
      expect(recordedMutations[0]!.input).toMatchObject({ apiDailySendCap: 2500 });

      // Next page increments offset to 20.
      const nextBtn = container.querySelector('[data-testid="email-api-next-page"]')!;
      await act(async () => {
        nextBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(
        recordedQueries.some(
          (q) =>
            q.path.join('.') === 'email.apiUsageOverview' &&
            JSON.stringify(q.input) === JSON.stringify({ limit: 20, offset: 20 }),
        ),
      ).toBe(true);

      // Status filter changes status and resets offset to 0.
      const statusSelect = container.querySelector('[data-testid="email-api-status-filter"]')!;
      await act(async () => {
        valueSetter.call(statusSelect, 'bounced');
        statusSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(
        recordedQueries.some(
          (q) =>
            q.path.join('.') === 'email.apiUsageOverview' &&
            JSON.stringify(q.input) === JSON.stringify({ status: 'bounced', limit: 20, offset: 0 }),
        ),
      ).toBe(true);
    } finally {
      setActiveLocale('vi');
      await domHarness.teardownScopedDom();
    }
  });
});
