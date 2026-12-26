// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { EMAIL_IMPORT_MAX_ROWS, type EmailMessageListResult, type EmailTemplateList } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { isAllowedEmailPreviewOriginUrl } from '../src/lib/email-preview-url.ts';
import { DEFAULT_EMAIL_TAB, parseEmailSearch } from '../src/lib/email-search.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onMutation: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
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
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: (url: string) => url.startsWith('https://usercontent.example.com/api/email/preview'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EmailTemplatesPanel } = await import('../src/components/email-templates-panel.tsx');
const { JourneyBuilderPanel } = await import('../src/components/marketing/journey-builder.tsx');
const { EmailMessagesPanel } = await import('../src/components/email-messages-panel.tsx');
const { EmailCampaignsPanel, CampaignSenderSummary } = await import('../src/components/email-campaigns-panel.tsx');
const { EmailLintChecklist } = await import('../src/components/email-lint-checklist.tsx');
const { CsvImportTab, EmailQuickStartBanner, hostedSignupFormUrl, localDateStartIso, parseCsvRecords, parseEmailCsv, parseEmailCsvWithMeta } = await import(
  '../src/routes/email.tsx'
);

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('Email E4 UI panels (#541)', () => {
  it('renders templates and built-in slots without unsafe HTML sinks', () => {
    const data: EmailTemplateList = {
      templates: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          kind: 'transactional',
          slot: 'kernel.member.invite',
          apiSlug: null,
          locale: 'vi',
          name: 'Mời thành viên',
          subject: 'Lời mời tham gia {{org_name}}',
          preheader: '',
          blocks: [{ type: 'text', text: 'Nội dung {{org_name}}' }],
          publishedVersion: 2,
          archivedAt: null,
          aiDrafted: false,
          createdAt: '2026-10-20T00:00:00.000Z',
          updatedAt: '2026-10-20T00:00:00.000Z',
          lintIssues: [],
        },
      ],
      builtins: [
        {
          slot: 'kernel.member.invite',
          locale: 'vi',
          subject: 'Lời mời tham gia {{org_name}} trên {{brand_name}}',
          preheader: '',
          blocks: [{ type: 'text', text: 'Mặc định' }],
          allowedFields: ['org_name', 'brand_name'],
          overridden: true,
        },
      ],
    };
    client.current.setQueryData(['email', 'templates'], data);

    const html = renderWithIntl('vi', <EmailTemplatesPanel />);
    expect(html).toContain('Mời thành viên');
    expect(html).toContain('Phiên bản 2');
    expect(html).toContain('Đã tùy chỉnh');
    expect(html).not.toContain('srcdoc');
  });

  it('renders message log statuses and recipient rows in English and Vietnamese', () => {
    const data: EmailMessageListResult = {
      total: 3,
      messages: [
        {
          id: '22222222-2222-2222-2222-222222222222',
          stream: 'transactional',
          source: 'kernel.member.invite.create',
          templateKey: 'kernel.member.invite',
          templateVersion: 1,
          toAddress: 'alice@example.test',
          status: 'delivered',
          attempts: 1,
          provider: 'smtp',
          errorCode: null,
          createdAt: '2026-10-20T01:00:00.000Z',
          updatedAt: '2026-10-20T01:01:00.000Z',
          scheduledAt: null,
          sentAt: '2026-10-20T01:01:00.000Z',
          tags: [],
          lastEvent: {
            id: '33333333-3333-3333-3333-333333333333',
            kind: 'delivered',
            provider: 'smtp',
            occurredAt: '2026-10-20T01:02:00.000Z',
          },
        },
        {
          id: '44444444-4444-4444-4444-444444444444',
          stream: 'system',
          source: 'kernel.member.invite.create',
          templateKey: 'kernel.member.invite',
          templateVersion: 1,
          toAddress: null,
          status: 'bounced',
          attempts: 1,
          provider: 'smtp',
          errorCode: '550',
          createdAt: '2026-10-20T02:00:00.000Z',
          updatedAt: '2026-10-20T02:01:00.000Z',
          scheduledAt: null,
          sentAt: '2026-10-20T02:01:00.000Z',
          tags: [],
          lastEvent: null,
        },
        {
          id: '55555555-5555-5555-5555-555555555555',
          stream: 'transactional',
          source: 'email.api_v1',
          templateKey: 'email.api_v1',
          templateVersion: 1,
          toAddress: 'scheduled@example.test',
          status: 'scheduled',
          attempts: 0,
          provider: null,
          errorCode: null,
          createdAt: '2026-10-20T03:00:00.000Z',
          updatedAt: '2026-10-20T03:00:00.000Z',
          scheduledAt: '2026-10-21T03:00:00.000Z',
          sentAt: null,
          tags: [{ name: 'service', value: 'billing' }],
          lastEvent: null,
        },
      ],
    };
    client.current.setQueryData(['email', 'messages', { limit: 50, offset: 0 }], data);

    const viHtml = renderWithIntl('vi', <EmailMessagesPanel />);
    expect(viHtml).toContain('alice@example.test');
    expect(viHtml).toContain('Đã tới hộp thư');
    expect(viHtml).toContain('Bị trả lại');
    expect(viHtml).toContain('Đã hẹn gửi');
    expect(viHtml).toContain('service:billing');

    const enHtml = renderWithIntl('en', <EmailMessagesPanel />);
    expect(enHtml).toContain('Delivered');
    expect(enHtml).toContain('Bounced');
    expect(enHtml).toContain('Scheduled');
    expect(enHtml).toContain('service:billing');
  });

  it('validates preview iframe URLs against configured userContentUrl or expected server/page origin', () => {
    expect(
      isAllowedEmailPreviewOriginUrl('https://usercontent.example.com/api/email/preview?ticket=t1', {
        userContentUrl: 'https://usercontent.example.com',
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(true);

    expect(
      isAllowedEmailPreviewOriginUrl('https://evil.example/api/email/preview?ticket=t1', {
        userContentUrl: 'https://usercontent.example.com',
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(false);

    expect(
      isAllowedEmailPreviewOriginUrl('https://api.example.com/other?ticket=t1', {
        userContentUrl: null,
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(false);

    expect(
      isAllowedEmailPreviewOriginUrl('https://api.example.com/api/email/preview?ticket=t1', {
        userContentUrl: null,
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(true);
  });

  it('builds copyable hosted signup form URLs using serverOrigin() rather than window.location.origin (#6306)', () => {
    expect(hostedSignupFormUrl('ban-tin', 'https://api.ludy.vn')).toBe('https://api.ludy.vn/-/f/ban-tin');
    const routeSource = readFileSync(new URL('../src/routes/email.tsx', import.meta.url), 'utf8');
    expect(routeSource).not.toContain('window.location.origin');
    expect(routeSource).toContain('serverOrigin()');
  });

  it('renders attested CSV import consent origin options using email.contacts translator tc (#6306)', () => {
    const viHtml = renderWithIntl('vi', <CsvImportTab topics={[]} initialConsentMode="import_attested" />);
    expect(viHtml).toContain('Quầy lễ tân');
    expect(viHtml).toContain('Hội thảo / sự kiện');
    expect(viHtml).toContain('type="time"');

    const enHtml = renderWithIntl('en', <CsvImportTab topics={[]} initialConsentMode="import_attested" />);
    expect(enHtml).toContain('Front desk');
    expect(enHtml).toContain('Trade show / event');
    expect(enHtml).toContain('type="time"');
  });

  it('detects full_name/fullname/ten headers accurately in parseEmailCsv and defers recipient search (#6327)', () => {
    expect(parseEmailCsv('contact,full_name\nalice@example.com,Alice Nguyen')).toEqual([
      { email: 'alice@example.com', name: 'Alice Nguyen' },
    ]);
    expect(parseEmailCsv('fullname,email\nBob Tran,bob@example.com')).toEqual([
      { email: 'bob@example.com', name: 'Bob Tran' },
    ]);
    expect(parseEmailCsv('ten,e-mail\nAn Le,an@example.com')).toEqual([
      { email: 'an@example.com', name: 'An Le' },
    ]);
    expect(parseEmailCsv('alice@example.com,Alice')).toEqual([
      { email: 'alice@example.com', name: 'Alice' },
    ]);
    expect(parseEmailCsv('an@example.com,Ten\nbob@example.com,Bob')).toEqual([
      { email: 'an@example.com', name: 'Ten' },
      { email: 'bob@example.com', name: 'Bob' },
    ]);
    expect(localDateStartIso('2026-12-04')).toBe(new Date(2026, 11, 4, 0, 0, 0, 0).toISOString());
    expect(localDateStartIso('2026-12-04', '15:30')).toBe(new Date(2026, 11, 4, 15, 30, 0, 0).toISOString());
    expect(localDateStartIso('2026-12-04', '15:30:45')).toBe(new Date(2026, 11, 4, 15, 30, 45, 0).toISOString());
    expect(localDateStartIso('', '')).toBeNull();
    expect(localDateStartIso('2026-12', '')).toBeNull();
    expect(localDateStartIso('2026-13-40')).toBeNull();
    expect(localDateStartIso('2026-02-30')).toBeNull();
    expect(localDateStartIso('2026-12-04', '25:00')).toBeNull();
    expect(localDateStartIso('2026-12-04', '12:99')).toBeNull();
    expect(localDateStartIso('2026-12-04', 'not-a-time')).toBeNull();
  });

  it('parses RFC-4180 multiline quoted CSV fields and flags excess rows above EMAIL_IMPORT_MAX_ROWS (#6308)', () => {
    const multilineCsv =
      '\uFEFFemail,name,basis\n' +
      '"alice@example.com","Nguyen\nThi Lan",form\n' +
      'bob@example.com,"Tran ""Bob""\r\nVan, Jr.",in_person\n\n' +
      'carol@example.com,Carol\n';
    expect(parseEmailCsv(multilineCsv)).toEqual([
      { email: 'alice@example.com', name: 'Nguyen\nThi Lan', basis: 'form' },
      { email: 'bob@example.com', name: 'Tran "Bob"\nVan, Jr.', basis: 'in_person' },
      { email: 'carol@example.com', name: 'Carol', basis: 'none' },
    ]);

    expect(parseEmailCsv('alice@example.com,"Line 1\nLine 2"\nbob@example.com,Bob')).toEqual([
      { email: 'alice@example.com', name: 'Line 1\nLine 2' },
      { email: 'bob@example.com', name: 'Bob' },
    ]);

    expect(parseEmailCsvWithMeta('email,name\n"alice@example.com","Unclosed')).toEqual({
      rows: [],
      totalRows: 0,
      exceededLimit: false,
      unterminatedQuote: true,
    });

    const exactLimitCsv = ['email,name', ...Array.from({ length: EMAIL_IMPORT_MAX_ROWS }, (_, i) => `u${i}@example.com,User ${i}`)].join('\n');
    const exactParsed = parseEmailCsvWithMeta(exactLimitCsv);
    expect(exactParsed.totalRows).toBe(EMAIL_IMPORT_MAX_ROWS);
    expect(exactParsed.exceededLimit).toBe(false);
    expect(exactParsed.unterminatedQuote).toBe(false);
    expect(exactParsed.rows).toHaveLength(EMAIL_IMPORT_MAX_ROWS);

    const exactWithBlanksCsv = [
      'email,name',
      ...Array.from({ length: 50 }, (_, i) => `,Blank ${i}`),
      ...Array.from({ length: EMAIL_IMPORT_MAX_ROWS }, (_, i) => `u${i}@example.com,User ${i}`),
    ].join('\n');
    const exactWithBlanksParsed = parseEmailCsvWithMeta(exactWithBlanksCsv);
    expect(exactWithBlanksParsed.totalRows).toBe(EMAIL_IMPORT_MAX_ROWS);
    expect(exactWithBlanksParsed.exceededLimit).toBe(false);
    expect(exactWithBlanksParsed.unterminatedQuote).toBe(false);
    expect(exactWithBlanksParsed.rows).toHaveLength(EMAIL_IMPORT_MAX_ROWS);

    const excessWithBlanksCsv = [
      'email,name',
      ...Array.from({ length: 50 }, (_, i) => `,Blank ${i}`),
      ...Array.from({ length: EMAIL_IMPORT_MAX_ROWS + 5 }, (_, i) => `u${i}@example.com,User ${i}`),
    ].join('\n');
    const excessWithBlanksParsed = parseEmailCsvWithMeta(excessWithBlanksCsv);
    expect(excessWithBlanksParsed.totalRows).toBe(EMAIL_IMPORT_MAX_ROWS + 1);
    expect(excessWithBlanksParsed.exceededLimit).toBe(true);
    expect(excessWithBlanksParsed.unterminatedQuote).toBe(false);
    expect(excessWithBlanksParsed.rows).toHaveLength(EMAIL_IMPORT_MAX_ROWS + 1);

    const excessCount = EMAIL_IMPORT_MAX_ROWS + 500;
    const largeCsv = [
      'email,name',
      ...Array.from({ length: excessCount }, (_, i) => `u${i}@example.com,User ${i}`),
      '"tail@example.com","Unclosed tail quote beyond cutoff',
    ].join('\n');
    const largeParsed = parseEmailCsvWithMeta(largeCsv);
    expect(largeParsed.totalRows).toBe(EMAIL_IMPORT_MAX_ROWS + 1);
    expect(largeParsed.exceededLimit).toBe(true);
    expect(largeParsed.unterminatedQuote).toBe(false);
    expect(largeParsed.rows).toHaveLength(EMAIL_IMPORT_MAX_ROWS + 1);

    const streamedRecords: string[][] = [];
    const earlyStop = parseCsvRecords(
      ['email,name', ...Array.from({ length: 10 }, (_, i) => `u${i}@example.com,User ${i}`)].join('\n'),
      (record) => {
        streamedRecords.push(record);
        return streamedRecords.length < 3;
      },
    );
    expect(earlyStop).toEqual({ unterminated: false, stoppedEarly: true });
    expect(streamedRecords).toHaveLength(3);

    const viLimitHtml = renderWithIntl('vi', <CsvImportTab topics={[]} initialCsvText={largeCsv} />);
    expect(viLimitHtml).toContain('hơn 2.000');
    expect(viLimitHtml).toContain('vượt quá giới hạn');
    expect(viLimitHtml).not.toContain('2.001');
    expect(viLimitHtml).not.toContain('2.500');

    const enLimitHtml = renderWithIntl('en', <CsvImportTab topics={[]} initialCsvText={largeCsv} />);
    expect(enLimitHtml).toContain('more than 2,000');
    expect(enLimitHtml).toContain('exceeding the');
    expect(enLimitHtml).not.toContain('2,001');
    expect(enLimitHtml).not.toContain('2,500');

    const viUnterminatedHtml = renderWithIntl('vi', <CsvImportTab topics={[]} initialCsvText={'email,name\n"a@example.com","oops'} />);
    expect(viUnterminatedHtml).toContain('chưa được đóng');

    const enUnterminatedHtml = renderWithIntl('en', <CsvImportTab topics={[]} initialCsvText={'email,name\n"a@example.com","oops'} />);
    expect(enUnterminatedHtml).toContain('unclosed quote');
  });

  it('blocks CsvImportTab preview and commit mutations when CSV exceeds EMAIL_IMPORT_MAX_ROWS (#6470)', async () => {
    const excessCsv = ['email,name', ...Array.from({ length: EMAIL_IMPORT_MAX_ROWS + 25 }, (_, i) => `u${i}@example.com,User ${i}`)].join(
      '\n',
    );
    const recordedMutations: Array<{ path: string[]; input: unknown }> = [];
    const domHarness = createScopedDomHarness();
    try {
      client.current.clear();
      client.onMutation = async (path, input) => {
        recordedMutations.push({ path, input });
        return {
          total: 1,
          newCount: 1,
          existingContactCount: 0,
          existingPartyCount: 0,
          duplicateInFileCount: 0,
          suppressedCount: 0,
          invalidCount: 0,
          rows: [{ rowNumber: 1, email: 'alice@example.com', name: 'Alice', status: 'new' }],
        };
      };
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      for (const locale of ['vi', 'en'] as const) {
        setActiveLocale(locale);
        await act(async () => {
          root.render(
            <I18nProvider>
              <QueryClientProvider client={client.current}>
                <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                  <CsvImportTab key={`excess-${locale}`} topics={[]} initialConsentMode="none" initialCsvText={excessCsv} />
                </IntlProvider>
              </QueryClientProvider>
            </I18nProvider>,
          );
          await Promise.resolve();
        });
        expect(container.textContent).toContain(locale === 'vi' ? 'hơn 2.000' : 'more than 2,000');
        const buttons = container.querySelectorAll('button');
        const previewBtn = buttons.find((b) => b.textContent.trim() === catalog(locale).email.importTab.previewButton)!;
        const commitBtn = buttons.find((b) => b.textContent.trim() === catalog(locale).email.importTab.commitButton)!;
        expect(previewBtn).toBeDefined();
        expect(commitBtn).toBeDefined();
        await act(async () => {
          previewBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
          commitBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
          for (let i = 0; i < 4; i += 1) await Promise.resolve();
        });
        expect(recordedMutations).toEqual([]);
      }

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <CsvImportTab key="valid-csv" topics={[]} initialConsentMode="none" initialCsvText={'email,name\nalice@example.com,Alice'} />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        await Promise.resolve();
      });
      const validPreviewBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent.trim() === catalog('en').email.importTab.previewButton)!;
      await act(async () => {
        validPreviewBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(recordedMutations).toEqual([
        {
          path: ['email', 'previewImport'],
          input: { rows: [{ email: 'alice@example.com', name: 'Alice' }] },
        },
      ]);
    } finally {
      client.onMutation = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('detects email column index and non-overlapping name column in headerless CSV imports (#6428)', () => {
    expect(parseEmailCsv('Alice Nguyen,alice@example.com\nBob Tran,bob@example.com')).toEqual([
      { email: 'alice@example.com', name: 'Alice Nguyen' },
      { email: 'bob@example.com', name: 'Bob Tran' },
    ]);

    expect(parseEmailCsv('An Le,VIP,an@example.com\nBinh Vo,Lead,binh@example.com')).toEqual([
      { email: 'an@example.com', name: 'An Le' },
      { email: 'binh@example.com', name: 'Binh Vo' },
    ]);

    expect(parseEmailCsv('alice@example.com,Alice Nguyen\nbob@example.com,')).toEqual([
      { email: 'alice@example.com', name: 'Alice Nguyen' },
      { email: 'bob@example.com' },
    ]);

    expect(parseEmailCsv('alice@example.com\nbob@example.com')).toEqual([
      { email: 'alice@example.com' },
      { email: 'bob@example.com' },
    ]);

    expect(
      parseEmailCsv('"Nguyen\nThi Lan",alice@example.com\n"Tran ""Bob""\r\nVan, Jr.",bob@example.com'),
    ).toEqual([
      { email: 'alice@example.com', name: 'Nguyen\nThi Lan' },
      { email: 'bob@example.com', name: 'Tran "Bob"\nVan, Jr.' },
    ]);

    expect(parseEmailCsv('email,basis\nalice@example.com,form')).toEqual([
      { email: 'alice@example.com', basis: 'form' },
    ]);
  });

  it('debounces rapid recipient keystrokes before querying email messages (#6327)', async () => {
    const domHarness = createScopedDomHarness();
    const recordedInputs: unknown[] = [];
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    vi.useFakeTimers();
    try {
      client.current.clear();
      client.onQuery = async (_path, input) => {
        recordedInputs.push(input);
        return { total: 0, messages: [] } satisfies EmailMessageListResult;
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
                <EmailMessagesPanel />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        await Promise.resolve();
      });
      expect(recordedInputs).toEqual([{ limit: 50, offset: 0 }]);

      const searchInput = container.querySelector('#email-msg-recipient')!;
      expect(searchInput).not.toBeNull();
      if (searchInput.type === '') searchInput.type = 'search';
      for (const prefix of ['a', 'al', 'ali']) {
        await act(async () => {
          valueSetter.call(searchInput, prefix);
          searchInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
          await vi.advanceTimersByTimeAsync(100);
        });
      }
      // Rapid keystrokes must not fire intermediate queries for 'a' or 'al'.
      expect(recordedInputs).toEqual([{ limit: 50, offset: 0 }]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(recordedInputs).toEqual([
        { limit: 50, offset: 0 },
        { recipient: 'ali', limit: 50, offset: 0 },
      ]);
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
      vi.useRealTimers();
    }
  });

  it('renders deterministic email lint checklist (compact warnings, auto-expanded errors) and decluttered campaign list in vi and en (#546, #7074)', () => {
    const cleanVi = renderWithIntl('vi', <EmailLintChecklist issues={[]} />);
    expect(cleanVi).toContain('email-lint-checklist');

    const warningsOnlyEn = renderWithIntl(
      'en',
      <EmailLintChecklist
        issues={[{ code: 'ALL_CAPS_SUBJECT', severity: 'warning', path: 'subject', detail: 'Subject is all uppercase' }]}
      />,
    );
    expect(warningsOnlyEn).toContain('Warning (1)');
    expect(warningsOnlyEn).toContain('Show details');
    expect(warningsOnlyEn).not.toContain('Subject is all uppercase');

    const issuesEn = renderWithIntl(
      'en',
      <EmailLintChecklist
        issues={[
          { code: 'ALL_CAPS_SUBJECT', severity: 'warning', path: 'subject', detail: 'Subject is all uppercase' },
          { code: 'LINK_SHORTENER', severity: 'warning', path: 'blocks[0].url', detail: 'Avoid bit.ly links' },
          {
            code: 'PROMOTIONAL_IN_TRANSACTIONAL',
            severity: 'error',
            path: 'blocks[1]',
            detail: 'Promotional block not allowed in transactional template',
          },
        ]}
      />,
    );
    expect(issuesEn).toContain('Subject is all uppercase');
    expect(issuesEn).toContain('Avoid bit.ly links');
    expect(issuesEn).toContain('Promotional block not allowed in transactional template');

    client.current.setQueryData(['email', 'marketingStatus'], {
      setting: {
        qcLabelEnabled: true,
        fourEyesEnabled: true,
        fourEyesAbove: 500,
        clickTrackingEnabled: false,
        openTrackingEnabled: true,
        warmupDailyCap: 200,
        maxDailyCap: 5000,
        monthlySendCap: 2500,
        apiDailySendCap: 1000,
        guardPausedAt: null,
        guardPauseReason: null,
        guardResumedAt: null,
        guardResumeReason: null,
      },
      metrics: {
        windowDays: 7,
        sentCount: 0,
        complaintCount: 0,
        hardBounceCount: 0,
        complaintRate: 0,
        hardBounceRate: 0,
        sentToday: 0,
        effectiveDailyCap: 200,
        sentThisMonth: 1200,
        effectiveMonthlyCap: 2500,
        apiDailySentToday: 0,
        complaintsSupported: true,
      },
    });
    client.current.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    client.current.setQueryData(['email', 'campaigns', {}], { campaigns: [] });

    const campaignVi = renderWithIntl('vi', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(campaignVi).toContain('email-marketing-guard-card');
    expect(campaignVi).toContain('email-monthly-quota-meter');
    expect(campaignVi).toContain('Hạn mức gửi tháng này: 1200 / 2500');
    expect(campaignVi).toContain('email-open-tracking-toggle');
    expect(campaignVi).toContain('email-open-tracking-mpp-notice');
    expect(campaignVi).toContain('+ Tạo chiến dịch');
    expect(campaignVi).not.toContain('email-campaign-composer-sheet');

    const campaignEn = renderWithIntl('en', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(campaignEn).toContain('email-marketing-guard-card');
    expect(campaignEn).toContain('Monthly sends used: 1200 / 2500');
    expect(campaignEn).toContain('Apple MPP');
    expect(campaignEn).toContain('+ Create campaign');
    expect(campaignEn).not.toContain('email-campaign-composer-sheet');
  });

  it('shows the sender mailbox, the reply-to and the marketing coworker attribution where a person submits or approves a campaign (#6451 review N2, #8204)', () => {
    const ai = renderWithIntl('en', <CampaignSenderSummary campaign={{ fromLocalPart: 'news', replyTo: 'help@shop.example', aiDrafted: true }} />);
    expect(ai).toContain('From mailbox');
    expect(ai).toContain('news');
    expect(ai).toContain('Reply-to address');
    expect(ai).toContain('help@shop.example');
    expect(ai).toContain('data-testid="coworker-attribution"');
    expect(ai).toContain('data-source-tag="ai"');
    expect(ai).toContain('border-dashed');
    expect(ai).toContain('Drafted by Uy');
    const person = renderWithIntl('vi', <CampaignSenderSummary campaign={{ fromLocalPart: 'no-reply', replyTo: null, aiDrafted: false }} />);
    expect(person).toContain('Hộp thư gửi đi');
    expect(person).toContain('no-reply');
    expect(person).toContain('Không có (người nhận không phản hồi được)');
    expect(person).not.toContain('data-testid="coworker-attribution"');

    const inboxDefault = renderWithIntl(
      'vi',
      <CampaignSenderSummary
        campaign={{ fromLocalPart: 'news', replyTo: null, aiDrafted: false }}
        conversationAddress="hoa-mai@in.example.com"
        orgSlug="hoa-mai"
      />,
    );
    expect(inboxDefault).toContain('Hộp thư (hoa-mai@in.example.com)');
    expect(inboxDefault).not.toContain('email-campaign-reply-to-setup-guide');

    const noInbox = renderWithIntl(
      'en',
      <CampaignSenderSummary
        campaign={{ fromLocalPart: 'news', replyTo: null, aiDrafted: false }}
        conversationAddress={null}
        orgSlug="hoa-mai"
      />,
    );
    expect(noInbox).toContain('Connect inbound address in Inbox');
    expect(noInbox).toContain('/hoa-mai/social/inbox');
  });

  it('renders A/B campaign and winner badges in list view in Vietnamese and English (#8769)', () => {
    client.current.setQueryData(['email', 'campaigns', {}], {
      campaigns: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          name: 'Chiến dịch A/B tháng 12',
          topicId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          topicName: 'Khuyến mãi',
          audienceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          audienceName: 'Khách hàng SME',
          locale: 'vi',
          fromLocalPart: 'news',
          replyTo: null,
          subject: '[QC] Bản A ưu đãi cuối năm',
          preheader: 'Xem ưu đãi ngay',
          blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
          revision: 2,
          contentHash: 'a'.repeat(64),
          status: 'sent',
          aiDrafted: false,
          scheduledAt: '2026-12-14T08:00:00.000Z',
          startedAt: '2026-12-14T08:00:00.000Z',
          sentAt: '2026-12-14T13:00:00.000Z',
          pausedAt: null,
          pauseReason: null,
          cancelledAt: null,
          totalRecipients: 100,
          queuedCount: 100,
          skippedCount: 0,
          createdBy: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          createdAt: '2026-12-14T07:00:00.000Z',
          updatedAt: '2026-12-14T13:00:00.000Z',
          abEnabled: true,
          abSubjectB: '[QC] Bản B tiết kiệm 20% hôm nay',
          abPreheaderB: 'Chỉ áp dụng tuần này',
          abSplitPercent: 20,
          abWaitHours: 4,
          abWinnerMetric: 'clicks',
          abTestStartedAt: '2026-12-14T08:05:00.000Z',
          abWinner: 'B',
          abWinnerDecidedAt: '2026-12-14T12:10:00.000Z',
          abWinnerReason: 'higher_click_rate',
          utmEnabled: true,
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
          lintIssues: [],
        },
      ],
    });

    const viHtml = renderWithIntl('vi', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(viHtml).toContain('email-campaign-card-ab-badge');
    expect(viHtml).toContain('email-campaign-card-ab-winner');
    expect(viHtml).toContain('email-campaign-card-clone');
    expect(viHtml).toContain('Nhân bản');
    expect(viHtml).toContain('Thắng: Bản B');

    const enHtml = renderWithIntl('en', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(enHtml).toContain('email-campaign-card-ab-badge');
    expect(enHtml).toContain('email-campaign-card-clone');
    expect(enHtml).toContain('Clone');
    expect(enHtml).toContain('Winner: Variant B');
  });

  it('renders monthly_cap pause reason badge on paused campaign cards in VI and EN (#9082)', () => {
    client.current.setQueryData(['email', 'campaigns', {}], {
      campaigns: [
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          name: 'Chiến dịch chạm hạn mức tháng',
          topicId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          topicName: 'Khuyến mãi',
          audienceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          audienceName: 'Khách hàng SME',
          locale: 'vi',
          fromLocalPart: 'news',
          replyTo: null,
          subject: '[QC] Bản tin tháng 12',
          preheader: '',
          blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
          revision: 1,
          contentHash: 'b'.repeat(64),
          status: 'paused',
          aiDrafted: false,
          scheduledAt: '2026-12-14T08:00:00.000Z',
          startedAt: '2026-12-14T08:00:00.000Z',
          sentAt: null,
          pausedAt: '2026-12-14T08:05:00.000Z',
          pauseReason: 'monthly_cap',
          cancelledAt: null,
          totalRecipients: 500,
          queuedCount: 100,
          skippedCount: 0,
          createdBy: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          createdAt: '2026-12-14T07:00:00.000Z',
          updatedAt: '2026-12-14T08:05:00.000Z',
          abEnabled: false,
          abSubjectB: null,
          abPreheaderB: null,
          abSplitPercent: null,
          abWaitHours: null,
          abWinnerMetric: null,
          abTestStartedAt: null,
          abWinner: null,
          abWinnerDecidedAt: null,
          abWinnerReason: null,
          utmEnabled: false,
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
          lintIssues: [],
        },
      ],
    });

    const viHtml = renderWithIntl('vi', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(viHtml).toContain('email-campaign-card-pause-reason');
    expect(viHtml).toContain('Đạt hạn mức tháng');

    const enHtml = renderWithIntl('en', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(enHtml).toContain('email-campaign-card-pause-reason');
    expect(enHtml).toContain('Monthly send cap reached');
  });

  it('validates ?tab= search params cleanly and defaults to campaigns (#8767)', () => {
    expect(DEFAULT_EMAIL_TAB).toBe('campaigns');
    expect(parseEmailSearch({})).toEqual({});
    expect(parseEmailSearch({ tab: 'campaigns' })).toEqual({ tab: 'campaigns' });
    expect(parseEmailSearch({ tab: 'sequences' })).toEqual({ tab: 'sequences' });
    expect(parseEmailSearch({ tab: 'journeys' })).toEqual({ tab: 'journeys' });
    expect(parseEmailSearch({ tab: 'audiences' })).toEqual({ tab: 'audiences' });
    expect(parseEmailSearch({ tab: 'contacts' })).toEqual({ tab: 'contacts' });
    expect(parseEmailSearch({ tab: 'templates' })).toEqual({ tab: 'templates' });
    expect(parseEmailSearch({ tab: 'topics' })).toEqual({ tab: 'topics' });
    expect(parseEmailSearch({ tab: 'import' })).toEqual({ tab: 'import' });
    expect(parseEmailSearch({ tab: 'domains' })).toEqual({ tab: 'domains' });
    expect(parseEmailSearch({ tab: 'messages' })).toEqual({ tab: 'messages' });
    expect(parseEmailSearch({ tab: 'api' })).toEqual({ tab: 'api' });
    expect(parseEmailSearch({ tab: 'unknown-tab' })).toEqual({});
    expect(parseEmailSearch({ tab: 123 })).toEqual({});

    const routeSource = readFileSync(new URL('../src/routes/email.tsx', import.meta.url), 'utf8');
    expect(routeSource).toContain("case 'api':");
    expect(routeSource).toContain("tab === 'api'");
    expect(routeSource).toContain('<EmailApiUsagePanel');
  });

  it('renders compact 3-step SME quick-start banner in VI and EN with role-gated domain action (#8767)', () => {
    const ownerVi = renderWithIntl(
      'vi',
      <EmailQuickStartBanner
        canManage
        hasVerifiedDomain={false}
        hasContactsOrForm
        hasCampaign={false}
        activeTab="campaigns"
        onSelectTab={() => {}}
      />,
    );
    expect(ownerVi).toContain('data-testid="email-quick-start-banner"');
    expect(ownerVi).toContain('data-slot="info-popover-trigger"');
    expect(ownerVi).toContain('Bắt đầu nhanh Email Marketing');
    expect(ownerVi).toContain('1/3 bước');
    expect(ownerVi).toContain('data-testid="email-quickstart-domain"');
    expect(ownerVi).toContain('data-testid="email-quickstart-form"');
    expect(ownerVi).toContain('data-testid="email-quickstart-import"');
    expect(ownerVi).toContain('data-testid="email-quickstart-campaign"');
    expect(ownerVi).toContain('>Xong<');

    const memberEn = renderWithIntl(
      'en',
      <EmailQuickStartBanner
        canManage={false}
        hasVerifiedDomain={false}
        hasContactsOrForm={false}
        hasCampaign={false}
        activeTab="campaigns"
        onSelectTab={() => {}}
      />,
    );
    expect(memberEn).toContain('Email Marketing quick start');
    expect(memberEn).toContain('0/3 steps');
    expect(memberEn).toContain('Admin required');
    expect(memberEn).not.toContain('data-testid="email-quickstart-domain"');
  });

  it('renders visual Customer Journey Builder with 4 SME templates and zero chatbot UI (#13110)', () => {
    client.current.clear();
    client.current.setQueryData(['email', 'journeys', {}], { journeys: [] });
    client.current.setQueryData(['email', 'recommendJourneysWithAi', { language: 'vi' }], {
      source: 'deterministic_fallback',
      tainted: false,
      recommendations: [
        {
          templateKey: 'welcome_new_customer',
          priority: 'high',
          reason: 'Chưa bật kịch bản chào mừng tự động cho khách mới đăng ký.',
          metricHint: '10 liên hệ',
        },
      ],
    });
    client.current.setQueryData(['email', 'contacts', { limit: 50 }], { contacts: [] });

    const viHtml = renderWithIntl(
      'vi',
      <JourneyBuilderPanel topics={[]} role="owner" active localizationPack="vn" />,
    );
    expect(viHtml).toContain('data-testid="journey-builder-panel"');
    expect(viHtml).toContain('data-testid="journey-template-welcome_new_customer"');
    expect(viHtml).toContain('data-testid="journey-template-abandoned_quote_48h"');
    expect(viHtml).toContain('data-testid="journey-template-post_purchase_vip"');
    expect(viHtml).toContain('data-testid="journey-template-winback_30d"');
    expect(viHtml).not.toContain('Hỏi Uy');

    client.current.setQueryData(['email', 'recommendJourneysWithAi', { language: 'en' }], {
      source: 'deterministic_fallback',
      tainted: false,
      recommendations: [
        {
          templateKey: 'abandoned_quote_48h',
          priority: 'high',
          reason: 'Follow up politely on open quotes after 48h.',
          metricHint: '48h follow-up',
        },
      ],
    });
    const enHtml = renderWithIntl(
      'en',
      <JourneyBuilderPanel topics={[]} role="member" active localizationPack="global" />,
    );
    expect(enHtml).toContain('Welcome New Customer');
    expect(enHtml).toContain('48h Abandoned Quote / Order Follow-up');
    expect(enHtml).not.toContain('Ask Uy');
  });

  it('gates action_zns, un-wired triggers, and unbacked CRM conditions in the Journey Builder error/copy catalog (#13110)', async () => {
    const {
      EMAIL_JOURNEY_LIVE_CONDITION_FIELDS,
      EMAIL_JOURNEY_LIVE_TRIGGER_KINDS,
      EMAIL_JOURNEY_TEMPLATES,
      findUnsupportedLiveJourneyIssues,
    } = await import('@ludy/kernel-contract');
    expect(EMAIL_JOURNEY_LIVE_TRIGGER_KINDS).toEqual(['topic_subscribed', 'manual']);
    expect(EMAIL_JOURNEY_LIVE_CONDITION_FIELDS).toEqual(['email_subscribed', 'zns_opted_in', 'has_replied']);
    for (const tpl of EMAIL_JOURNEY_TEMPLATES) {
      expect(findUnsupportedLiveJourneyIssues(tpl.buildGraph('vi'))).toEqual([]);
      expect(findUnsupportedLiveJourneyIssues(tpl.buildGraph('en'))).toEqual([]);
    }
  });
});
