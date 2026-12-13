// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet card (#8159), rendered on the server with the answer of finance.bad_debt.provision seeded in the cache, in Vietnamese and English: it says on its face that it is a worksheet
// and nothing is posted, shows each invoice with its share and the article next to the band, flags a typed share, warns when the reporting date is past the circular's validity, shows the totals and the top-up or release,
// gates the entry button by role, shows the reason when no entry is offered, and links to an already-posted entry instead of the button.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { badDebtKey, type BadDebtProvision } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      hash,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      hash?: string;
      className?: string;
      'data-testid'?: string;
    }) =>
      createElement(
        'a',
        { href: to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '') + (hash ? `#${hash}` : ''), className, 'data-testid': testId },
        children,
      ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001', entities: [] }),
}));

// FormPanel portals to document.body, which renderToString does not emit; render its body inline so pre-filled fields can be asserted.
vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: { title: string; description?: ReactNode; footer: ReactNode | ((close: () => void) => ReactNode); children: ReactNode }) =>
      createElement(
        'form',
        { 'aria-label': p.title },
        p.description ? createElement('p', null, p.description) : null,
        p.children,
        typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

const { BadDebtProvisionCard, overridesOf } = await import('../src/components/bad-debt-provision-card.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const DOC1 = '0190a000-0000-7000-8000-0000000000a1';
const DOC2 = '0190a000-0000-7000-8000-0000000000a2';
const PARTY = '0190a000-0000-7000-8000-0000000000b1';
const RULE = { source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31', expired: false };
const DATA: BadDebtProvision = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  rule: RULE,
  rows: [
    { documentId: DOC1, partyId: PARTY, partyName: 'Acme Inc', series: 'C25TAA', number: '17', dueDate: '2026-03-01', amountDue: '10000000', daysOverdue: 295, monthsOverdue: 9, band: 'months_6_to_12', tablePercent: '30', percent: '30', overridden: false, provision: '3000000' },
    { documentId: DOC2, partyId: PARTY, partyName: 'Beta Co', series: 'C25TAA', number: '18', dueDate: '2026-11-01', amountDue: '4000000', daysOverdue: 60, monthsOverdue: 1, band: 'under_6_months', tablePercent: null, percent: '100', overridden: true, provision: '4000000' },
  ],
  required: '7000000',
  existing: '2000000',
  difference: '5000000',
  kind: 'top_up',
  overrideCount: 1,
  undated: '0',
  truncated: false,
  provisional: true,
};

interface RenderOptions {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  entries?: Array<{ id: string; entryDate: string; description: string; sourceType: string; lines: Array<{ accountCode: string }>; reverses: unknown; reversedBy: unknown; voucher?: { code: string } | null }>;
}

function render(data: BadDebtProvision | null, locale: 'vi' | 'en', options: RenderOptions = {}): string {
  cache.current.clear();
  if (data) cache.current.setQueryData(['financeBadDebtProvision', 'get'], data, { updatedAt: 1000 });
  if (options.role) cache.current.setQueryData(['org', 'get'], { role: options.role }, { updatedAt: 1000 });
  if (options.entries) cache.current.setQueryData(['journal', 'list'], options.entries, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <BadDebtProvisionCard slug="acme" ready today={new Date('2026-12-06T05:00:00Z')} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('overridesOf', () => {
  it('takes a percent with a dot and up to two decimals, skips empty text and lists the rest as invalid', () => {
    expect(overridesOf({ b: '12.5', a: '100', c: '', d: '  ' })).toEqual({ overrides: [{ documentId: 'a', percent: '100' }, { documentId: 'b', percent: '12.5' }], invalid: [] });
    expect(overridesOf({ a: '101', b: '12,5', c: 'abc', d: '5.123' }).invalid).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('the year-end bad-debt provision card (#8159)', () => {
  it('says on its face that it is a worksheet, nothing is posted and the figures are provisional, before any answer', () => {
    const en = render(null, 'en');
    expect(en).toContain('data-testid="bad-debt-badge"');
    expect(en).toContain('Worksheet, nothing posted');
    expect(en).toContain('Provisional figures');
    expect(en).toMatch(/id="bad-debt-date"[^>]*value="31\/12\/2026"/);
    expect(render(null, 'vi')).toContain('Bảng tính, chưa ghi sổ gì');
    expect(render(null, 'vi')).toContain('Số liệu tạm');
  });

  it('shows each invoice with its share, the article next to the band, the typed share flagged, and the totals', () => {
    const vi = render(DATA, 'vi');
    expect(vi.match(/data-testid="bad-debt-row"/g)).toHaveLength(2);
    expect(vi).toContain('Điều 6 khoản 2 điểm a TT48/2019/TT-BTC');
    expect(vi).toContain('data-testid="bad-debt-article"');
    expect(vi.match(/data-testid="bad-debt-overridden"/g)).toHaveLength(1);
    expect(vi).toContain('data-overridden="true"');
    expect(vi).toContain('Sửa tay');
    expect(vi).toMatch(/data-testid="bad-debt-required">[^<]*7[.,]000[.,]000/);
    expect(vi).toMatch(/data-testid="bad-debt-existing">[^<]*2[.,]000[.,]000/);
    expect(vi).toMatch(/data-testid="bad-debt-difference">[^<]*5[.,]000[.,]000/);
    expect(vi).toContain('Trích lập bổ sung');
    expect(render({ ...DATA, difference: '-1000000', kind: 'release' }, 'en')).toContain('Release (reduces the expense)');
    expect(render(DATA, 'en')).toContain('Table: 30% per Điều 6 khoản 2 điểm a TT48/2019/TT-BTC');
  });

  it('warns plainly only when the reporting date is past the circular\'s validity', () => {
    expect(render(DATA, 'vi')).not.toContain('data-testid="bad-debt-expired"');
    const late = render({ ...DATA, asOf: '2027-01-31', rule: { ...RULE, expired: true } }, 'vi');
    expect(late).toContain('data-testid="bad-debt-expired"');
    expect(late).toContain('Thông tư 48 chỉ áp dụng đến hết 31/12/2026; kiểm tra văn bản thay thế trước khi ghi sổ');
  });

  it('gates the entry button by role and shows the reason inline when no entry is offered', () => {
    const owner = render(DATA, 'vi', { role: 'owner', entries: [] });
    expect(owner).toContain('data-testid="bad-debt-propose-button"');
    expect(owner).toContain('min-h-11');
    expect(render(DATA, 'en', { role: 'member', entries: [] })).toContain('data-testid="bad-debt-propose-button"');
    expect(render(DATA, 'vi', { role: 'viewer', entries: [] })).not.toContain('data-testid="bad-debt-propose-button"');
    const nothing = render({ ...DATA, difference: '0', kind: 'none' }, 'en', { role: 'owner', entries: [] });
    expect(nothing).toContain('data-block="nothing_to_post"');
    const cut = render({ ...DATA, truncated: true }, 'en', { role: 'owner', entries: [] });
    expect(cut).toContain('data-block="truncated"');
    expect(cut).toContain('data-testid="bad-debt-truncated"');
  });

  it('shows the two disclosures: nothing posts until an owner approves, and one standing entry per date', () => {
    const en = render(DATA, 'en', { role: 'owner', entries: [] });
    expect(en).toContain('data-testid="bad-debt-inbox-disclosure"');
    expect(en).toContain('only after an owner approves it in the Inbox');
    expect(en).toContain('data-testid="bad-debt-reversal-disclosure"');
  });

  it('shows the posted status and link instead of the button while an entry stands, and the button again once it is reversed', () => {
    const standing = { id: 'e1', entryDate: '2026-12-31', description: `${badDebtKey('2026-12-31')} Trích lập`, sourceType: 'finance.journal_voucher', lines: [{ accountCode: '642' }, { accountCode: '2293' }], reverses: null, reversedBy: null, voucher: { code: 'NVK00007' } };
    const html = render(DATA, 'vi', { role: 'owner', entries: [standing] });
    expect(html).toContain('data-testid="bad-debt-posted"');
    expect(html).toContain('NVK00007');
    expect(html).toContain('data-testid="bad-debt-posted-link"');
    expect(html).not.toContain('data-testid="bad-debt-propose-button"');
    const reversed = render(DATA, 'vi', { role: 'owner', entries: [{ ...standing, reversedBy: { id: 'r1' } }] });
    expect(reversed).not.toContain('data-testid="bad-debt-posted"');
    expect(reversed).toContain('data-testid="bad-debt-propose-button"');
  });
});
