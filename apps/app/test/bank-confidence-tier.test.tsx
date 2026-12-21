// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for deterministic 3-tier confidence badges, reason chips, and tier filter pills
// on the Bank Statements page and Bank Account Suggestion panel (#8838).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountSuggestion as BankAccountSuggestionData, BankLine, BankMatchGroups, BankMatchLine } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  bankLineConfidenceOf,
  filterBankLinesByConfidence,
  indexBankMatchConfidence,
} from '../src/lib/bank-confidence.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => ({ account: '1121', month: '2026-11' }),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; [key: string]: unknown }) => {
      const href = to.replace(/\$(\w+)/g, (_m, n: string) => params?.[n] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k.startsWith('data-')) domProps[k] = v;
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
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
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.resolve({ files: [] }),
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => false };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: undefined }),
}));

vi.mock('../src/components/bank-candidates-sentence.tsx', () => ({
  BankCandidatesSentence: () => null,
}));

const { BankPage } = await import('../src/routes/bank.tsx');
const { BankAccountSuggestion } = await import('../src/components/bank-account-suggestion.tsx');

function renderNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const LINE_HIGH: BankLine = {
  id: '00000000-0000-7000-8000-000000000001',
  date: '2026-11-10',
  description: 'CK MST 0309876546 TT HD 123',
  amount: '1500000',
  balance: '10000000',
  reference: 'FT001',
  ambiguous: false,
  importId: '00000000-0000-7000-8000-000000000099',
  state: { status: 'open' },
};

const LINE_MEDIUM: BankLine = {
  id: '00000000-0000-7000-8000-000000000002',
  date: '2026-11-11',
  description: 'KHACH HANG AN PHU TT',
  amount: '2200000',
  balance: '12200000',
  reference: 'FT002',
  ambiguous: false,
  importId: '00000000-0000-7000-8000-000000000099',
  state: { status: 'open' },
};

const LINE_LOW_UNMATCHED: BankLine = {
  id: '00000000-0000-7000-8000-000000000003',
  date: '2026-11-12',
  description: 'PHI DUY TRI TAI KHOAN',
  amount: '-55000',
  balance: '12145000',
  reference: 'FT003',
  ambiguous: false,
  importId: '00000000-0000-7000-8000-000000000099',
  state: { status: 'open' },
};

const LINE_MATCHED: BankLine = {
  id: '00000000-0000-7000-8000-000000000004',
  date: '2026-11-13',
  description: 'DA DOI CHIEU',
  amount: '500000',
  balance: '12645000',
  reference: 'FT004',
  ambiguous: false,
  importId: '00000000-0000-7000-8000-000000000099',
  state: { status: 'matched', voucherId: '00000000-0000-7000-8000-000000000088', code: 'BC-0001' },
};

const MATCH_HIGH: BankMatchLine = {
  bankAccount: '1121',
  line: LINE_HIGH,
  voucher: { type: 'bank_credit', date: '2026-11-10', amount: '1500000', description: LINE_HIGH.description, counterAccount: '131' },
  suggested: { party: { id: 'p1', name: 'Cong ty An Phu', taxCode: '0309876546' }, reason: 'tax_code' },
  candidates: [{ party: { id: 'p1', name: 'Cong ty An Phu', taxCode: '0309876546' }, reason: 'tax_code' }],
  confidenceTier: 'high',
  confidenceScore: '0.94',
  confidenceReasons: ['bank_match_strong'],
  group: 'clean',
  why: null,
};

const MATCH_MEDIUM: BankMatchLine = {
  bankAccount: '1121',
  line: LINE_MEDIUM,
  voucher: { type: 'bank_credit', date: '2026-11-11', amount: '2200000', description: LINE_MEDIUM.description, counterAccount: '131' },
  suggested: { party: { id: 'p1', name: 'Cong ty An Phu', taxCode: '0309876546' }, reason: 'name' },
  candidates: [{ party: { id: 'p1', name: 'Cong ty An Phu', taxCode: '0309876546' }, reason: 'name' }],
  confidenceTier: 'medium',
  confidenceScore: '0.76',
  confidenceReasons: ['bank_match_learned'],
  group: 'look',
  why: 'weak',
};

const MATCH_GROUPS: BankMatchGroups = {
  clean: [MATCH_HIGH],
  look: [MATCH_MEDIUM],
  more: false,
};

beforeEach(() => {
  state.qc.clear();
});

describe('bank-confidence helpers', () => {
  it('resolves deterministic confidence for matched, unmatched, ambiguous, and already-settled lines', () => {
    const byLine = indexBankMatchConfidence(MATCH_GROUPS);
    expect(bankLineConfidenceOf(LINE_HIGH, byLine, true)).toEqual({
      confidenceTier: 'high',
      confidenceScore: '0.94',
      confidenceReasons: ['bank_match_strong'],
    });
    expect(bankLineConfidenceOf(LINE_MEDIUM, byLine, true)).toEqual({
      confidenceTier: 'medium',
      confidenceScore: '0.76',
      confidenceReasons: ['bank_match_learned'],
    });
    expect(bankLineConfidenceOf(LINE_LOW_UNMATCHED, byLine, true)).toEqual({
      confidenceTier: 'low',
      confidenceScore: '0.00',
      confidenceReasons: ['bank_match_none'],
    });
    expect(bankLineConfidenceOf({ ...LINE_LOW_UNMATCHED, ambiguous: true }, byLine, true)).toEqual({
      confidenceTier: 'low',
      confidenceScore: '0.00',
      confidenceReasons: ['bank_match_ambiguous', 'bank_match_none'],
    });
    expect(bankLineConfidenceOf(LINE_MATCHED, byLine, true)).toBeNull();
  });

  it('filters bank lines by confidence tier accurately', () => {
    const byLine = indexBankMatchConfidence(MATCH_GROUPS);
    const all = [LINE_HIGH, LINE_MEDIUM, LINE_LOW_UNMATCHED, LINE_MATCHED];
    expect(filterBankLinesByConfidence(all, 'all', byLine, true)).toHaveLength(4);
    expect(filterBankLinesByConfidence(all, 'high', byLine, true).map((l) => l.id)).toEqual([LINE_HIGH.id]);
    expect(filterBankLinesByConfidence(all, 'medium', byLine, true).map((l) => l.id)).toEqual([LINE_MEDIUM.id]);
    expect(filterBankLinesByConfidence(all, 'low', byLine, true).map((l) => l.id)).toEqual([LINE_LOW_UNMATCHED.id]);
  });
});

describe('BankPage confidence UI (#8838)', () => {
  function seedBankPage() {
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [] });
    state.qc.setQueryData(['accounts', 'list'], [
      { code: '1121', name: 'Vietcombank VND', rootCode: '112', active: true },
    ]);
    state.qc.setQueryData(['bank', 'lines', { bankAccount: '1121', period: '2026-11', legalEntityId: undefined }], {
      bankAccount: '1121',
      from: '2026-11-01',
      to: '2026-11-30',
      lines: [LINE_HIGH, LINE_MEDIUM, LINE_LOW_UNMATCHED, LINE_MATCHED],
      moneyIn: '4200000',
      moneyOut: '55000',
    });
    state.qc.setQueryData(['bank', 'matchGroups', { bankAccount: '1121', period: '2026-11', legalEntityId: undefined }], MATCH_GROUPS);
  }

  it('renders accessible tier filter pills, semantic tier badges, and reason chips in Vietnamese', () => {
    seedBankPage();
    const html = renderNode(<BankPage />, 'vi');
    expect(html).toContain('data-testid="bank-confidence-filter-group"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Tin cậy cao (1)');
    expect(html).toContain('Cần xem nhanh (1)');
    expect(html).toContain('Cần kiểm tra kỹ (1)');
    expect(html).toContain('data-confidence-tier="high"');
    expect(html).toContain('data-confidence-tier="medium"');
    expect(html).toContain('data-confidence-tier="low"');
    expect(html).toContain('data-testid="confidence-reason-bank_match_strong"');
    expect(html).toContain('data-testid="confidence-reason-bank_match_learned"');
    expect(html).toContain('data-testid="confidence-reason-bank_match_none"');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Trao đổi với Ly');
  });

  it('renders English tier filter pills, badges, and reason chips with full en parity', () => {
    seedBankPage();
    const html = renderNode(<BankPage />, 'en');
    expect(html).toContain('High confidence (1)');
    expect(html).toContain('Quick review (1)');
    expect(html).toContain('Careful review (1)');
    expect(html).toContain('Matched by tax code, invoice number, or reminder code');
    expect(html).toContain('Matched by a learned party rule');
    expect(html).toContain('No matching party found');
  });
});

describe('BankAccountSuggestion confidence UI (#8838)', () => {
  it('shows medium confidence badge and AI reason chip for LLM picks, requiring explicit human click', () => {
    const data: BankAccountSuggestionData = {
      ai: 'used',
      suggestion: {
        account: '635',
        name: 'Chi phí tài chính',
        source: 'ai',
        confidenceTier: 'medium',
        confidenceScore: '0.58',
        confidenceReasons: ['bank_account_ai_suggested'],
      },
    };
    state.qc.setQueryData(['bank', 'accountSuggest', { bankLineId: LINE_LOW_UNMATCHED.id }], data);
    const html = renderNode(
      <BankAccountSuggestion bankLineId={LINE_LOW_UNMATCHED.id} currentAccount="331" onUse={() => undefined} />,
      'vi',
    );
    expect(html).toContain('data-testid="bank-account-suggestion-confidence"');
    expect(html).toContain('data-confidence-tier="medium"');
    expect(html).not.toContain('data-confidence-tier="high"');
    expect(html).toContain('data-testid="confidence-reason-bank_account_ai_suggested"');
    expect(html).toContain('Dùng tài khoản 635');
  });

  it('shows deterministic learned badge and reason chip when AI is off', () => {
    const data: BankAccountSuggestionData = {
      ai: 'none',
      suggestion: {
        account: '6422',
        name: 'Chi phí quản lý doanh nghiệp',
        source: 'learned',
        confidenceTier: 'medium',
        confidenceScore: '0.78',
        confidenceReasons: ['bank_account_learned'],
      },
    };
    state.qc.setQueryData(['bank', 'accountSuggest', { bankLineId: LINE_LOW_UNMATCHED.id }], data);
    const html = renderNode(
      <BankAccountSuggestion bankLineId={LINE_LOW_UNMATCHED.id} currentAccount="331" onUse={() => undefined} />,
      'en',
    );
    expect(html).toContain('data-confidence-tier="medium"');
    expect(html).toContain('data-testid="confidence-reason-bank_account_learned"');
    expect(html).toContain('Use account 6422');
  });
});
