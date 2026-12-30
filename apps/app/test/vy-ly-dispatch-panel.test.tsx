// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering tests for VyLyDispatchPanel inside Vy workspace (Wave 40-1, #13966).
// Confirms DESIGN.md 1.1 compliance (zero "Hoi Ly" / "Ask Ly" buttons, no Ly chat drawer),
// all 7 packs selectable, unhired/disabled /agents gating, kill-switch notice, and zero em dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VY_LY_DISPATCH_KINDS, type VyLyReadinessResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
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
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationKey: path,
            mutationFn: () => Promise.reject(new Error('not mutated in SSR test')),
            ...opts,
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    clientForOrg: () => ({}),
    queryClient: apiState.current,
    errorMessage: String,
  };
});

const { VyLyDispatchPanel } = await import('../src/components/vy/vy-ly-dispatch-panel.tsx');

function renderPanel(
  locale: 'vi' | 'en',
  opts: {
    defaultOpen?: boolean;
    canManageCoworkers?: boolean;
    isAdminOrOwner?: boolean;
    readiness?: VyLyReadinessResult;
  } = {},
): string {
  const qc = apiState.current;
  qc.clear();
  if (opts.readiness) {
    qc.setQueryData(['financeVyLy', 'readiness', {}], opts.readiness);
  }
  qc.setQueryData(['bookEntities', 'list'], []);
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <VyLyDispatchPanel
            orgId="11111111-1111-4111-8111-111111111111"
            slug="acme"
            gmName="Vy"
            financeName="Ly"
            canManageCoworkers={opts.canManageCoworkers ?? true}
            isAdminOrOwner={opts.isAdminOrOwner}
            defaultOpen={opts.defaultOpen}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const ACTIVE_READINESS: VyLyReadinessResult = {
  coworkerKey: 'finance',
  readiness: 'active',
  appEnabled: true,
  billingEntitled: true,
  killSwitched: false,
  actionHintVi: 'Ly san sang',
  actionHintEn: 'Ly is ready',
  readTools: ['ly_month_close'],
};

describe('VyLyDispatchPanel (#13966)', () => {
  it('renders a collapsed 44px phone-accessible trigger inside Vy with zero Ask Ly buttons', () => {
    const html = renderPanel('vi', { defaultOpen: false });
    expect(html).toContain('data-testid="vy-ly-dispatch-trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
    expect(html).not.toContain('\u2014');
  });

  it('lists all 7 draft-only packs with safety note and zero em dashes in VI and EN', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderPanel(locale, {
        defaultOpen: true,
        readiness: ACTIVE_READINESS,
      });
      expect(html).toContain('data-testid="vy-ly-dispatch-form"');
      for (const kind of VY_LY_DISPATCH_KINDS) {
        expect(html, `${locale} missing ${kind}`).toContain(`value="${kind}"`);
      }
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(html).not.toContain('\u2014');
      expect(html).toContain('R3');
    }
  });

  it('shows kill-switch notice when finance AI kill switch is active', () => {
    const html = renderPanel('en', {
      defaultOpen: true,
      readiness: { ...ACTIVE_READINESS, killSwitched: true },
    });
    expect(html).toContain('data-testid="vy-ly-dispatch-kill-switch"');
    expect(html).toContain('kill switch');
  });

  it('gates /agents activation link to owner/admin when Ly is unhired or disabled', () => {
    const unhiredAdmin = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: true,
      readiness: {
        ...ACTIVE_READINESS,
        readiness: 'unhired',
        billingEntitled: false,
        readTools: [],
      },
    });
    expect(unhiredAdmin).toContain('data-testid="vy-ly-dispatch-unhired"');
    expect(unhiredAdmin).toContain('/$slug/agents');

    const unhiredNonAdmin = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: false,
      readiness: {
        ...ACTIVE_READINESS,
        readiness: 'disabled',
        appEnabled: false,
        readTools: [],
      },
    });
    expect(unhiredNonAdmin).toContain('data-testid="vy-ly-dispatch-disabled"');
    expect(unhiredNonAdmin).not.toContain('/$slug/agents');
  });

  it('limits non-admin finance.vat.file members to month_end_close_pack only', () => {
    const html = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: false,
      isAdminOrOwner: false,
      readiness: ACTIVE_READINESS,
    });
    expect(html).toContain('value="month_end_close_pack"');
    expect(html).not.toContain('value="ar_reminder_drafts"');
    expect(html).not.toContain('value="ap_payout_batch_draft"');
  });
});
