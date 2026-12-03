// SPDX-License-Identifier: AGPL-3.0-only
// The Home create row on a phone and the shared PhoneActionBar's labelling (#4784).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { buildQuickCreateItems, homeCreateItems, type QuickCreateItem } from '../src/lib/quick-create.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: {},
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  fetchFile: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  const { createElement } = await import('react');
  return {
    ...actual,
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      [k: string]: unknown;
    }) => {
      let href = to;
      for (const [k, v] of Object.entries(params ?? {})) href = href.replace('$' + k, v);
      if (search) href += '?' + new URLSearchParams(search).toString();
      if (hash) href += '#' + hash;
      return createElement('a', { href, ...rest }, children);
    },
  };
});

const { HomeCreateBar, HomeCreateRow } = await import('../src/components/home-create-bar.tsx');
const { PhoneActionBar } = await import('../src/components/ui.tsx');

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const prev = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
        {node}
      </IntlProvider>,
    );
  } finally {
    setActiveLocale(prev);
  }
}

const items = (modules: string[], role: 'owner' | 'admin' | 'member' | 'viewer' | 'unknown' = 'owner'): QuickCreateItem[] =>
  buildQuickCreateItems({
    modules,
    role: role === 'unknown' ? undefined : role,
    canCreateTeamTask: role !== 'unknown' && role !== 'viewer',
    canQuickCapture: true,
  });
const ids = (list: readonly QuickCreateItem[]) => list.map((i) => i.id);

describe('homeCreateItems', () => {
  it('picks the first four jobs in the order of the lean navigation audit (#4800) when finance is on', () => {
    expect(ids(homeCreateItems(items(['finance', 'crm', 'notes', 'sign'])))).toEqual(['uploadDocument', 'createSalesInvoice', 'importBankStatement', 'paySupplier']);
  });

  it('puts the VAT return, the payroll and the contract next, up to the five of a desktop row', () => {
    expect(ids(homeCreateItems(items(['finance', 'hr', 'sign', 'crm']), 5))).toEqual(['uploadDocument', 'createSalesInvoice', 'importBankStatement', 'paySupplier', 'fileVat']);
    expect(ids(homeCreateItems(items(['finance', 'hr', 'sign', 'crm']), 8))).toEqual(['uploadDocument', 'createSalesInvoice', 'importBankStatement', 'paySupplier', 'fileVat', 'runPayroll', 'newSignEnvelope', 'newContact']);
  });

  it('shows only what the apps that are on offer, and never the quick-capture action', () => {
    // Nothing fills the place of a job whose app is off: a notes-only org has no weekly create job, a crm-only org has the contact, an org with no finance has the payroll and the contract.
    expect(ids(homeCreateItems(items(['notes'])))).toEqual([]);
    expect(ids(homeCreateItems(items(['crm'])))).toEqual(['newContact']);
    expect(ids(homeCreateItems(items(['hr', 'sign', 'crm'])))).toEqual(['runPayroll', 'newSignEnvelope', 'newContact']);
    expect(ids(homeCreateItems(items(['finance'])))).toEqual(['uploadDocument', 'createSalesInvoice', 'importBankStatement', 'paySupplier']);
  });

  it('shows a member only what a member may do: no supplier to pay, no VAT to file, no payroll to run', () => {
    expect(ids(homeCreateItems(items(['finance', 'hr', 'sign'], 'member'), 8))).toEqual(['uploadDocument', 'createSalesInvoice', 'importBankStatement', 'newSignEnvelope']);
    expect(ids(homeCreateItems(items(['finance', 'hr'], 'admin'), 8))).toContain('paySupplier');
    expect(ids(homeCreateItems(items(['finance', 'hr'], 'admin'), 8))).toContain('runPayroll');
  });

  it('opens Mua hàng on its payable panel, the bank page, the VAT page and the payroll', () => {
    const byId = Object.fromEntries(homeCreateItems(items(['finance', 'hr', 'sign']), 8).map((i) => [i.id, i]));
    expect(byId.paySupplier).toMatchObject({ to: '/o/$slug/vendors', hash: 'supplier-payable' });
    expect(byId.importBankStatement).toMatchObject({ to: '/o/$slug/bank' });
    expect(byId.fileVat).toMatchObject({ to: '/o/$slug/vat' });
    expect(byId.runPayroll).toMatchObject({ to: '/o/$slug/hr/payroll' });
    expect(byId.uploadDocument).toMatchObject({ to: '/o/$slug/inbox' });
    expect(byId.createSalesInvoice).toMatchObject({ to: '/o/$slug/sales-invoices' });
  });

  it('shows nothing to a viewer or while the role is unknown', () => {
    expect(homeCreateItems(items(['finance', 'crm'], 'viewer'))).toEqual([]);
    expect(homeCreateItems(items(['finance', 'crm'], 'unknown'))).toEqual([]);
  });

  it('never exceeds the asked maximum', () => {
    expect(homeCreateItems(items(['finance', 'crm']), 2)).toHaveLength(2);
    expect(homeCreateItems(items(['finance', 'crm']), 0)).toEqual([]);
  });
});

describe('HomeCreateBar', () => {
  it('renders a labelled group of 44 px links to the create screens, phone only', () => {
    const html = render(<HomeCreateBar slug="acme" items={items(['finance', 'crm'])} />);
    expect(html).toContain('data-testid="home-create-bar"');
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Việc hay làm"');
    expect(html).toContain('sm:hidden');
    expect(html).toContain('env(safe-area-inset-bottom)');
    expect(html).toContain('href="/o/acme/inbox"');
    expect(html).toContain('href="/o/acme/sales-invoices"');
    expect(html).toContain('href="/o/acme/bank"');
    // The payable panel of Mua hàng, by its anchor: paying a supplier starts in one click.
    expect(html).toContain('href="/o/acme/vendors#supplier-payable"');
    const q = viMessages.nav.quickCreate;
    for (const label of [q.uploadDocument, q.createSalesInvoice, q.importBankStatement, q.paySupplier]) {
      expect(html).toContain('<span>' + label + '</span>');
    }
    expect(html).not.toContain('href="/o/acme/vat"');
    // Every job is a real anchor, so it opens in a new tab and is announced as a link.
    expect(html.match(/<a /g)).toHaveLength(4);
    expect(html).toContain('min-h-11');
  });

  it('names the jobs as the audit does', () => {
    const q = viMessages.nav.quickCreate;
    expect([q.uploadDocument, q.createSalesInvoice, q.importBankStatement, q.paySupplier, q.fileVat, q.runPayroll, q.newSignEnvelope]).toEqual([
      'Tải hóa đơn mua',
      'Tạo hóa đơn bán',
      'Nhập sao kê ngân hàng',
      'Trả nhà cung cấp',
      'Khai thuế GTGT',
      'Chạy lương',
      'Gửi ký hợp đồng',
    ]);
  });

  it('an odd last link takes the whole row', () => {
    const three = render(<HomeCreateBar slug="acme" items={items(['hr', 'sign', 'crm'])} />);
    expect(three.match(/<a /g)).toHaveLength(3);
    expect(three.match(/col-span-2/g)).toHaveLength(1);
  });

  it('leaves room under the last of Home so the bar does not hide it', () => {
    expect(render(<HomeCreateBar slug="acme" items={items(['finance'])} />)).toMatch(/aria-hidden="true" class="h-\[calc\([^"]*safe-area-inset-bottom[^"]*\)\] sm:hidden"/);
  });

  it('renders nothing for a viewer or an org with no app that creates', () => {
    expect(render(<HomeCreateBar slug="acme" items={items(['finance'], 'viewer')} />)).toBe('');
    expect(render(<HomeCreateBar slug="acme" items={[]} />)).toBe('');
  });

  it('is named in English too', () => {
    const html = render(<HomeCreateBar slug="acme" items={items(['finance'])} />, 'en');
    expect(html).toContain('aria-label="' + enMessages.nav.quickCreate.homeRow + '"');
    expect(html).toContain('<span>' + enMessages.nav.quickCreate.uploadDocument + '</span>');
    expect(html).toContain('<span>' + enMessages.nav.quickCreate.paySupplier + '</span>');
  });
});

describe('HomeCreateRow', () => {
  it('shows the first five jobs that apply on a desktop, in the order of the audit, with the payable panel anchor', () => {
    const html = render(<HomeCreateRow slug="acme" items={items(['finance', 'hr', 'sign', 'crm'])} />);
    expect(html).toContain('data-testid="home-create-row"');
    // Hidden on a phone, where the thumb row carries the first four.
    expect(html).toMatch(/class="[^"]*\bhidden\b[^"]*\bsm:flex\b/);
    const q = viMessages.nav.quickCreate;
    expect([...html.matchAll(/<span>([^<]*)<\/span>/g)].map((m) => m[1])).toEqual([q.uploadDocument, q.createSalesInvoice, q.importBankStatement, q.paySupplier, q.fileVat]);
    expect(html).toContain('href="/o/acme/vendors#supplier-payable"');
    expect(html).toContain('href="/o/acme/vat"');
    expect(html).not.toContain('href="/o/acme/hr/payroll"');
    expect(html.match(/<a /g)).toHaveLength(5);
  });

  it('shows a member and an org without finance only what applies, and nothing to a viewer', () => {
    const member = render(<HomeCreateRow slug="acme" items={items(['finance', 'hr'], 'member')} />);
    expect(member).not.toContain('supplier-payable');
    expect(member).not.toContain('/hr/payroll');
    expect(render(<HomeCreateRow slug="acme" items={items(['hr', 'sign'])} />).match(/<a /g)).toHaveLength(2);
    expect(render(<HomeCreateRow slug="acme" items={items(['finance'], 'viewer')} />)).toBe('');
  });
});

describe('PhoneActionBar labelling', () => {
  it('is a group with a default name a screen reader announces, and keeps the safe-area inset and the phone-only class', () => {
    const html = render(
      <PhoneActionBar>
        <button type="button">Duyệt</button>
      </PhoneActionBar>,
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="' + viMessages.common.phoneActions + '"');
    expect(html).toContain('data-testid="phone-action-bar"');
    expect(html).toContain('env(safe-area-inset-bottom)');
    expect(html).toContain('sm:hidden');
    expect(html).toContain('[&amp;_button]:max-md:min-h-11');
  });

  it("takes the caller's own label over the default", () => {
    const html = render(
      <PhoneActionBar aria-label="Quyết định">
        <button type="button">Duyệt</button>
      </PhoneActionBar>,
    );
    expect(html).toContain('aria-label="Quyết định"');
    expect(html).not.toContain(viMessages.common.phoneActions);
  });
});
