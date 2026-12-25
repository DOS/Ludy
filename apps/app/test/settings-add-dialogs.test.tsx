// SPDX-License-Identifier: AGPL-3.0-only
// The add forms of Settings are dialogs (#3608, owner rule of 2026-11-17): each card holds a button and no open form, and the dialog behind it asks
// for what the person knows first and flags a repeat before saving. The dialogs portal to the body, which the server does not render, so a stand-in
// for FormDialog draws the form in place; the cards are rendered from a seeded cache as the other card tests do.
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { localCalendarIsoDate } from '../src/lib/accounts.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const queryCalls = vi.hoisted(() => [] as Array<{ path: string[]; input: unknown }>);

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            queryCalls.push({ path, input: opts?.input });
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: () => Promise.reject(new Error('not fetched')),
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false };
});
// The dialogs that record a bank account number hold a step-up dialog (#6816), which is closed until the kernel asks for a second factor: a stand-in, as it portals to the body.
vi.mock('../src/components/two-factor.tsx', () => ({ StepUpDialog: () => null }));
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ ready: true, legalEntityId: undefined }) }));
vi.mock('../src/components/form-dialog.tsx', async () => {
  const React = await import('react');
  return {
    useLive: () => ({ current: true }),
    FormDialog: (p: { title: string; submitLabel: string; children: unknown }) =>
      React.createElement('form', { 'aria-label': p.title }, p.children as never, React.createElement('button', { type: 'submit' }, p.submitLabel)),
  };
});

const { BankAccountNumbersCard, AddBankNumberDialog } = await import('../src/routes/bank-account-numbers.tsx');
const { ChartOfAccountsCard, AddSubAccountDialog } = await import('../src/routes/accounts.tsx');
const { AccountRulesCard, AddKeywordRuleDialog } = await import('../src/routes/account-rules.tsx');
const { AddDayOffDialog } = await import('../src/routes/working-hours.tsx');

const chart = [
  { code: '112', name: 'Tiền gửi ngân hàng', parentCode: null, rootCode: '112', active: true, custom: false },
  { code: '1121', name: 'Tiền gửi VND', parentCode: '112', rootCode: '112', active: true, custom: false },
  { code: '1121.VCB', name: 'Vietcombank', parentCode: '1121', rootCode: '112', active: true, custom: true },
];
const entity = { id: 'e1', name: 'Công ty An', kind: 'company', taxCode: null, parentId: null, isDefault: true, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' };
const numbers = [{ id: 'n1', bankAccount: '1121', accountNumber: '0123456789', legalEntityId: 'e1', createdAt: '2026-10-01T00:00:00Z' }];

function render(node: React.ReactNode, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Settings cards hold a button, not an open form (#3608)', () => {
  beforeEach(() => {
    client.current.clear();
    queryCalls.length = 0;
    client.current.setQueryData(['bankAccountNumbers', 'list'], numbers);
    client.current.setQueryData(['accounts', 'list'], chart);
    client.current.setQueryData(['accounts', 'list', { date: vietnamToday() }], chart);
    client.current.setQueryData(['legalEntities', 'list'], [entity]);
    client.current.setQueryData(['accountRules', 'list', { legalEntityId: undefined }], []);
  });

  it('bank account numbers: a button opens the dialog, and the list stays first', () => {
    const html = render(<BankAccountNumbersCard canManage />);
    expect(html).toContain('role="region"');
    expect(html).toContain(`aria-label="${en.bankAccountNumbers.title}"`);
    expect(html).toMatch(new RegExp(`<div[^>]*data-slot="card"[^>]*role="region"[^>]*aria-label="${en.bankAccountNumbers.title}"`));
    expect(html).not.toContain('<form');
    expect(html).toContain(`>${en.bankAccountNumbers.addTitle}<`);
    expect(html.indexOf('0123456789')).toBeLessThan(html.indexOf(`>${en.bankAccountNumbers.addTitle}<`));
    const viHtml = render(<BankAccountNumbersCard canManage />, 'vi');
    expect(viHtml).toContain('role="region"');
    expect(viHtml).toContain(`aria-label="${viMessages.bankAccountNumbers.title}"`);
    expect(render(<BankAccountNumbersCard canManage={false} />)).toBe('');
  });

  it('bank account numbers: each row says its bank or that none is chosen, with a button to change it (#6709)', () => {
    client.current.setQueryData(['bankAccountNumbers', 'list'], [...numbers, { ...numbers[0]!, id: 'n2', accountNumber: '0987654321', bankCode: 'VCB' }]);
    const html = render(<BankAccountNumbersCard canManage />);
    expect(html).toContain(en.bankAccountNumbers.noBank);
    expect(html).toContain('Vietcombank');
    expect(html).toContain(`aria-label="${en.bankAccountNumbers.changeBankOf.replace('{number}', '0987654321')}"`);
    expect(render(<BankAccountNumbersCard canManage />, 'vi')).toContain(viMessages.bankAccountNumbers.noBank);
  });

  it('chart of accounts: a button for a sub-account, only for who manages, plus full browser toggle and CSV export (#12112)', () => {
    const html = render(<ChartOfAccountsCard canManage />);
    expect(html).toContain('role="region"');
    expect(html).toContain(`aria-label="${en.accounts.title}"`);
    expect(html).not.toContain('<form');
    expect(html).toContain(`>${en.accounts.addTitle}<`);
    expect(html).toContain('data-testid="coa-browser-toggle"');
    expect(html).toContain('data-testid="coa-export-csv"');
    expect(html).toContain('aria-expanded="false"');
    const readOnlyHtml = render(<ChartOfAccountsCard canManage={false} />);
    expect(readOnlyHtml).not.toContain(`>${en.accounts.addTitle}<`);
    // Read-only members can still browse the chart and export CSV.
    expect(readOnlyHtml).toContain('data-testid="coa-browser-toggle"');
    expect(readOnlyHtml).toContain('data-testid="coa-export-csv"');

    // Open full browser renders search input, class filter pills with aria-pressed, show-inactive toggle, and full COA table in both en and vi.
    for (const locale of ['en', 'vi'] as const) {
      const messages = catalog(locale).accounts;
      const openHtml = render(<ChartOfAccountsCard canManage defaultBrowserOpen />, locale);
      expect(openHtml).not.toContain('<form');
      expect(openHtml).toContain('data-testid="coa-browser-panel"');
      expect(openHtml).toContain('data-testid="coa-search-input"');
      expect(openHtml).toContain('data-testid="coa-toggle-inactive"');
      expect(openHtml).toContain('aria-pressed="true"');
      expect(openHtml).toContain('aria-pressed="false"');
      expect(openHtml).toContain('data-testid="coa-filter-all"');
      expect(openHtml).toContain('data-testid="coa-filter-custom"');
      expect(openHtml).toContain('data-testid="coa-filter-asset"');
      expect(openHtml).toContain('data-testid="coa-filter-liability"');
      expect(openHtml).toContain('data-testid="coa-filter-equity"');
      expect(openHtml).toContain('data-testid="coa-filter-revenue"');
      expect(openHtml).toContain('data-testid="coa-filter-expense"');
      expect(openHtml).toContain('data-testid="coa-browser-table"');
      expect(openHtml).toContain('max-md:min-h-11');
      expect(openHtml).toContain(messages.filters.all);
      expect(openHtml).toContain(messages.filters.custom);
      expect(openHtml).toContain(messages.showInactive);
      expect(openHtml).toContain(messages.exportCsv);
      expect(openHtml).toContain('Tiền gửi ngân hàng');
      expect(openHtml).toContain('1121.VCB');
      // Zero coworker chat controls (DESIGN.md 1.1 / #1210).
      expect(openHtml).not.toContain('Hỏi Ly');
      expect(openHtml).not.toContain('Ask Ly');
    }

    // Verify entity-scoped query is requested for the full chart browser and CSV export.
    expect(
      queryCalls.some(
        (call) =>
          call.path.join('.') === 'accounts.list' &&
          typeof call.input === 'object' &&
          call.input !== null &&
          ('legalEntityId' in call.input || 'date' in call.input),
      ),
    ).toBe(true);

    // Global mode renders global intro and classifies Global 4-digit codes accurately per row.
    const globalChart = [
      { code: '1000', name: 'Cash on Hand', parentCode: null, rootCode: '1000', active: true, custom: false },
      { code: '2000', name: 'Accounts Payable', parentCode: null, rootCode: '2000', active: true, custom: false },
      { code: '4000', name: 'Operating Revenue', parentCode: null, rootCode: '4000', active: true, custom: false },
      { code: '5000', name: 'Cost of Goods Sold', parentCode: null, rootCode: '5000', active: true, custom: false },
    ];
    client.current.setQueryData(['accounts', 'list', { date: localCalendarIsoDate() }], globalChart);
    const globalHtml = render(<ChartOfAccountsCard canManage isGlobal orgSlug="acme-global" defaultBrowserOpen />);
    expect(globalHtml).toContain(en.accounts.globalIntro);
    expect(globalHtml).toMatch(/Cash on Hand<\/td><td[^>]*>Assets<\/td>/);
    expect(globalHtml).toMatch(/Accounts Payable<\/td><td[^>]*>Liabilities<\/td>/);
    expect(globalHtml).toMatch(/Operating Revenue<\/td><td[^>]*>Revenue<\/td>/);
    expect(globalHtml).toMatch(/Cost of Goods Sold<\/td><td[^>]*>Expenses<\/td>/);

    // Global org receiving TT133 fallback rows still classifies them by observed VN codes, never misclassifying as Global.
    const tt133Fallback = [
      { code: '211', name: 'Tài sản cố định hữu hình', parentCode: null, rootCode: '211', active: true, custom: false },
      { code: '331', name: 'Phải trả cho người bán', parentCode: null, rootCode: '331', active: true, custom: false },
      { code: '411', name: 'Vốn đầu tư của chủ sở hữu', parentCode: null, rootCode: '411', active: true, custom: false },
      { code: '511', name: 'Doanh thu bán hàng', parentCode: null, rootCode: '511', active: true, custom: false },
    ];
    client.current.setQueryData(['accounts', 'list', { date: localCalendarIsoDate() }], tt133Fallback);
    const fallbackHtml = render(<ChartOfAccountsCard canManage isGlobal orgSlug="acme-legacy" defaultBrowserOpen />);
    expect(fallbackHtml).toMatch(/Tài sản cố định hữu hình<\/td><td[^>]*>Assets<\/td>/);
    expect(fallbackHtml).toMatch(/Phải trả cho người bán<\/td><td[^>]*>Liabilities<\/td>/);
    expect(fallbackHtml).toMatch(/Vốn đầu tư của chủ sở hữu<\/td><td[^>]*>Equity<\/td>/);
    expect(fallbackHtml).toMatch(/Doanh thu bán hàng<\/td><td[^>]*>Revenue<\/td>/);
  });

  it('keyword rules: a button for a rule, only for who manages', () => {
    expect(render(<AccountRulesCard canManage />)).not.toContain('<form');
    expect(render(<AccountRulesCard canManage />)).toContain(`>${en.accountRules.addTitle}<`);
    expect(render(<AccountRulesCard canManage={false} />)).not.toContain(`>${en.accountRules.addTitle}<`);
  });
});

describe('the add dialogs ask for what the person knows first', () => {
  beforeEach(() => client.current.clear());

  it('bank number: the number before the bank account, with its own duplicate line', () => {
    client.current.setQueryData(['accounts', 'list'], chart);
    const html = render(<AddBankNumberDialog bankAccounts={chart} entities={[entity] as never} numbers={numbers} onClose={() => undefined} />);
    expect(html.indexOf(en.bankAccountNumbers.number)).toBeLessThan(html.indexOf(en.bankAccountNumbers.bankAccount));
    expect(html).toContain(`aria-label="${en.bankAccountNumbers.addTitle}"`);
    // The bank comes after the bank account, from the bank list, and nothing is flagged before anything is typed.
    expect(html.indexOf(en.bankAccountNumbers.bank + '<')).toBeGreaterThan(html.indexOf(en.bankAccountNumbers.bankAccount));
    expect(html).toContain('hr-bank-select');
    expect(html).not.toContain('bank-number-duplicate');
  });

  it('sub-account: the name first, then the parent, then the code', () => {
    const html = render(<AddSubAccountDialog accounts={chart} onClose={() => undefined} />);
    const at = [en.accounts.name, en.accounts.parent, en.accounts.code].map((label) => html.indexOf(label));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('keyword rule: the keyword, then the account', () => {
    client.current.setQueryData(['accounts', 'list'], chart);
    const html = render(<AddKeywordRuleDialog rules={[]} onClose={() => undefined} />);
    expect(html.indexOf(en.accountRules.keyword)).toBeLessThan(html.indexOf(en.accountRules.account));
  });

  it('day off: two dates and a line for an overlap, in Vietnamese too', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = render(<AddDayOffDialog tz="Asia/Ho_Chi_Minh" off={[]} onClose={() => undefined} />, locale);
      expect(html).toContain(catalog(locale).workingHours.from);
      expect(html).toContain(catalog(locale).workingHours.toHint);
    }
  });
});

describe('duplicate lines are wired to the dialogs and worded in both languages', () => {
  const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  it('each dialog warns before saving and keeps the button off while a repeat stands', () => {
    expect(read('routes/bank-account-numbers.tsx')).toContain('duplicateBankNumber(numbers, number)');
    expect(read('routes/bank-account-numbers.tsx')).toContain('submitDisabled={repeated !== null}');
    expect(read('routes/accounts.tsx')).toContain('duplicateAccountCode(accounts, code)');
    expect(read('routes/accounts.tsx')).toContain('repeated !== null');
    // Switching Global accounting standards must invalidate accounts.list so the COA browser and CSV export refresh immediately (#12112).
    expect(read('components/finance/global-books-settings-card.tsx')).toContain('orpc.accounts.list.key()');
    expect(read('components/finance/global-finance-setup-card.tsx')).toContain('orpc.accounts.list.key()');
    expect(read('routes/account-rules.tsx')).toContain('duplicateKeywordRule(rules, keyword, vendorPartyId, direction)');
    expect(read('routes/account-rules.tsx')).toContain('repeated !== null');
    expect(read('routes/settings/members-card.tsx')).toContain('invitedEmailState(email, members, pendingInvites.data ?? [])');
    // An address with an invitation waiting may be invited again (the new one replaces it); only a member is refused.
    expect(read('routes/settings/members-card.tsx')).toContain("known === 'member'");
    expect(read('routes/working-hours.tsx')).toContain('overlappingDayOff(off, tz, from, to || from)');
  });
  it('a day off whose last day is before its first is refused, not turned into one day', () => {
    const src = read('routes/working-hours.tsx');
    expect(src).toContain("const endBeforeStart = from !== '' && to !== '' && to < from;");
    expect(src).toContain('if (!from || endBeforeStart) return;');
    for (const locale of ['vi', 'en'] as const) expect(catalog(locale).workingHours.endBeforeStart.length).toBeGreaterThan(10);
  });
  it('a discarded invite starts again from a member with nothing chosen, and a late second-factor answer sends nothing', () => {
    const members = read('routes/settings/members-card.tsx');
    expect(members).toContain("setRole('member');");
    expect(members).toContain('live.current && invite.variables');
    expect(read('routes/agents.tsx')).toContain('live.current && create.mutate(v, cleared)');
    expect(read('routes/agents.tsx')).toContain('live.current && set.mutate(v, done)');
    // The invite's draft counts as changed when anything but the address changed too.
    expect(members).toContain("role !== 'member' || scoped || departmentKey !== '' || entityIds.length > 0");
  });
  it('every warning has words in Vietnamese and English with the same arguments', () => {
    for (const locale of ['vi', 'en'] as const) {
      const c = catalog(locale);
      expect(c.bankAccountNumbers.duplicate).toContain('{account}');
      expect(c.accounts.duplicate).toContain('{code}');
      expect(c.accountRules.duplicate).toContain('{keyword}');
      expect(c.accountRules.duplicateForVendor).toContain('{keyword}');
      expect(c.accountRules.duplicateForVendor).toContain('{vendor}');
      expect(c.accountRules.duplicateForVendor).toContain('{code}');
      expect(c.settings.inviteAlreadyMember).toContain('{email}');
      expect(c.settings.inviteAlreadyInvited).toContain('{email}');
      expect(c.workingHours.dayOffOverlap).toContain('{from}');
    }
    expect(catalog('vi').settings.inviteTitle).toBe('Mời thành viên');
    expect(catalog('vi').bankAccountNumbers.addTitle).toBe('Ghi số tài khoản');
  });
});
