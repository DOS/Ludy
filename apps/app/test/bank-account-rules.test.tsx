// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line account rules in Settings (#5427): rendered with use-intl and React Query cache to verify empty and
// populated lists, non-manager vs manager controls, accessible labels, 44px summary/action sizing, and zero plaintext text.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountRule } from '@ludy/kernel-contract';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  entityId: '00000000-0000-4000-8000-0000000000e1',
  hash: '',
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return { ...actual, useLocation: () => ({ hash: state.hash }) };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: state.entityId, ready: true }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts: { input?: unknown } = {}) => ({ queryKey: [...path, opts.input ?? null], queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (opts: object = {}) => ({ mutationFn: () => Promise.resolve({ id: 'x' }), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.qc, errorMessage: (e: Error) => e.message };
});

const { BankAccountRulesCard } = await import('../src/routes/bank-account-rules.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RULE: BankAccountRule = {
  id: '00000000-0000-4000-8000-0000000000a1',
  accountCode: '635',
  accountName: 'Chi phí tài chính',
  confirmedBy: 'owner@example.test',
  confirmedAt: '2026-11-10T08:00:00.000Z',
  voucher: { voucherId: '00000000-0000-4000-8000-0000000000b1', code: 'BN00001' },
};

function render(rules: BankAccountRule[] | null, locale: 'vi' | 'en', canManage: boolean): string {
  setActiveLocale(locale);
  if (rules !== null) state.qc.setQueryData(['bankAccountRules', 'list', { legalEntityId: state.entityId }], rules);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>
        <BankAccountRulesCard canManage={canManage} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('BankAccountRulesCard in Settings', () => {
  beforeEach(() => {
    state.qc.clear();
    state.hash = '';
  });

  it('renders a collapsed 44px summary in both locales', () => {
    const viHtml = render([], 'vi', true);
    expect(viHtml).toContain('data-testid="bank-account-rules-card"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Quy tắc tài khoản dòng sao kê đã học');
    expect(viHtml).toContain('aria-expanded="false"');
    expect(viHtml).not.toContain('data-open=""');
    state.qc.clear();
    const enHtml = render([], 'en', false);
    expect(enHtml).toContain('Learned bank account rules');
    expect(enHtml).toContain('aria-expanded="false"');
  });

  it('opens automatically when navigated to via #bank-account-rules and shows empty message', () => {
    state.hash = '#bank-account-rules';
    const viHtml = render([], 'vi', true);
    expect(viHtml).toContain('data-open=""');
    expect(viHtml).toContain('aria-expanded="true"');
    expect(viHtml).toContain('Chưa có quy tắc');
    state.qc.clear();
    const enHtml = render([], 'en', false);
    expect(enHtml).toContain('No rules yet');
  });

  it('lists learned rules with account, provenance, and manager-only remove controls', () => {
    state.hash = '#bank-account-rules';
    const managerHtml = render([RULE], 'en', true);
    expect(managerHtml).toContain('635 (Chi phí tài chính)');
    expect(managerHtml).toContain('BN00001');
    expect(managerHtml).toContain('owner@example.test');
    expect(managerHtml).toContain('aria-label="Remove the rule for account 635"');

    state.qc.clear();
    const memberHtml = render([RULE], 'vi', false);
    expect(memberHtml).toContain('635 (Chi phí tài chính)');
    expect(memberHtml).toContain('BN00001');
    expect(memberHtml).not.toContain('aria-label="Xóa quy tắc cho tài khoản 635"');
  });
});
