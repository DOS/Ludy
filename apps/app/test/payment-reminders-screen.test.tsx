// SPDX-License-Identifier: AGPL-3.0-only
// Customers with custom payment terms on the payment reminders screen (#2544): listed even when nothing is overdue,
// editable/clearable by owners, admins and members with accessible labels and 44px mobile targets, read-only for viewers,
// hidden when empty, and surfacing query errors cleanly.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CadenceSummary, CollectionSetting, CustomerCollectionList, PaymentReminderCustomer, PaymentReminderDraft } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildPaymentRemindersCsv,
  classifyReminderAgingBucket,
  downloadPaymentRemindersCsv,
  escapeReminderCsvDecimalCell,
  filterReminderCustomers,
  filterRemindersByAgingBucket,
  isWithinRepeatGuard,
  mapSendStatusToOutcomeState,
  neutralizeReminderCsvText,
  oneLine,
  PAYMENT_REMINDERS_CSV_UTF8_BOM,
  paymentRemindersCsvFilename,
  resolveCustomerDefaultChannel,
  resolveCustomerStage,
  resolveDisplayTransferTag,
  resolveDraftStage,
  resolveEffectiveChannel,
  resolveSendSubject,
  summarizeReminderAgingBuckets,
  sumMoneyStrings,
} from '../src/lib/payment-reminders.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 enables event tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { AgingBucketStrip, CadenceAdvisorCard, CustomerTermsSection, DraftCard, SettingsCard } = await import('../src/routes/payment-reminders.tsx');

const KEY = ['paymentReminders', 'customer', 'list'] as const;

function renderSection(canEdit: boolean, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <I18nProvider>
          <CustomerTermsSection canEdit={canEdit} />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('CustomerTermsSection (#2544)', () => {
  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  it('renders nothing while loading or when no customer holds custom terms', () => {
    expect(renderSection(true)).toBe('');
    client.current.setQueryData([...KEY], { orgTermsDays: 30, customers: [], more: false } satisfies CustomerCollectionList);
    expect(renderSection(true)).toBe('');
  });

  it('shows an error alert when the custom-terms query fails', () => {
    client.current.setDefaultOptions({ queries: { retryOnMount: false } });
    const query = client.current.getQueryCache().build(client.current, { queryKey: [...KEY] });
    query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error('network down'), data: undefined, errorUpdateCount: 1 } as never);
    const html = renderSection(true, 'en');
    expect(html).toContain('role="alert"');
    expect(html).toContain('network down');
  });

  it('lists customers with custom terms, active pauses only, mobile 44px actions, and overflow hint for editors', () => {
    client.current.setQueryData([...KEY], {
      orgTermsDays: 30,
      customers: [
        { partyId: '0195a1b2-c3d4-7000-8000-000000000001', name: 'Công ty An Khang', termsDays: 60, pausedUntil: '2027-02-15', paused: true },
        { partyId: '0195a1b2-c3d4-7000-8000-000000000002', name: 'Công ty Bình Minh', termsDays: 1, pausedUntil: '2026-01-01', paused: false },
      ],
      more: true,
    } satisfies CustomerCollectionList);

    const viHtml = renderSection(true, 'vi');
    expect(viHtml).toContain('data-testid="reminder-custom-terms"');
    expect(viHtml).toContain('2 khách có hạn thanh toán riêng');
    expect(viHtml).toContain('Công ty An Khang');
    expect(viHtml).toContain('Hạn riêng: 60 ngày (tổ chức: 30 ngày)');
    expect(viHtml).toContain('Tạm dừng nhắc đến hết 15/02/2027');
    expect(viHtml).toContain('Công ty Bình Minh');
    expect(viHtml).toContain('Hạn riêng: 1 ngày (tổ chức: 30 ngày)');
    expect(viHtml).not.toContain('01/01/2026');
    expect(viHtml).toContain('aria-label="Sửa hạn thanh toán riêng của Công ty An Khang"');
    expect(viHtml).toContain('aria-label="Bỏ hạn thanh toán riêng của Công ty An Khang"');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain(viMessages.paymentReminders.customTerms.more);

    const enHtml = renderSection(true, 'en');
    expect(enHtml).toContain('2 customers with own payment terms');
    expect(enHtml).toContain('Own terms: 60 days (org default: 30 days)');
    expect(enHtml).toContain('Own terms: 1 day (org default: 30 days)');
    expect(enHtml).toContain('Paused through 15/02/2027');
    expect(enHtml).toContain('aria-label="Edit own payment terms for Công ty An Khang"');
    expect(enHtml).toContain('aria-label="Clear own payment terms for Công ty An Khang"');
    expect(enHtml).toContain(en.paymentReminders.customTerms.more);
  });

  it('lets a viewer read custom terms without rendering any edit or clear controls', () => {
    client.current.setQueryData([...KEY], {
      orgTermsDays: 45,
      customers: [{ partyId: '0195a1b2-c3d4-7000-8000-000000000001', name: 'Công ty Chỉ Xem', termsDays: 75, pausedUntil: null, paused: false }],
      more: false,
    } satisfies CustomerCollectionList);

    const html = renderSection(false, 'en');
    expect(html).toContain('Công ty Chỉ Xem');
    expect(html).toContain('Own terms: 75 days (org default: 45 days)');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<input');
  });

  it('keeps vi and en customTerms strings in sync with zero em or en dashes', () => {
    expect(Object.keys(viMessages.paymentReminders.customTerms).sort()).toEqual(Object.keys(en.paymentReminders.customTerms).sort());
    for (const value of [...Object.values(viMessages.paymentReminders.customTerms), ...Object.values(en.paymentReminders.customTerms)]) {
      expect(value).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

const PARTY_ID = '0195a1b2-c3d4-7000-8000-000000000001';
const CARD_ID = `reminder-${PARTY_ID}`;
const SUBJECT_ID = `${CARD_ID}-subject`;
const GREETING_ID = `${CARD_ID}-greeting`;
const LEAD_ID = `${CARD_ID}-lead`;
const CLOSING_ID = `${CARD_ID}-closing`;
const ERROR_ID = `${CARD_ID}-error`;

function sampleDraft(): PaymentReminderDraft {
  return {
    partyId: PARTY_ID,
    name: 'Công ty An Khang',
    email: 'ketoan@example.com',
    currency: 'VND',
    org: 'Công ty Mẫu',
    termsDays: 30,
    orgTermsDays: 30,
    ownTermsDays: null,
    invoiceKey: 'a'.repeat(64),
    level: 1,
    lang: 'vi',
    invoices: [
      {
        id: '0195a1b2-c3d4-7000-8000-000000000011',
        series: '1C26T',
        number: '0000001',
        date: '2026-01-01',
        dueDate: '2026-01-31',
        daysOverdue: 10,
        amountDue: '1000000',
        currency: 'VND',
        foreignTotal: null,
        foreignAmountDue: null,
      },
    ],
    total: '1000000',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: null,
    words: {
      subject: 'Nhắc thanh toán',
      greeting: 'Kính gửi Quý khách,',
      lead: 'Mở đầu mặc định.',
      closing: 'Trân trọng.',
    },
    payTo: [{ id: '0195a1b2-c3d4-7000-8000-000000000021', bank: 'VCB', number: '0123456789', holder: 'Công ty Mẫu' }],
    memo: 'LNABCD2345',
  };
}

type DraftCardProps = ComponentProps<typeof DraftCard>;

function draftProps(overrides: Partial<DraftCardProps> = {}): DraftCardProps {
  return {
    draft: sampleDraft(),
    legalEntityId: undefined,
    edit: {},
    approved: true,
    outcome: undefined,
    busy: false,
    onEdit: () => undefined,
    onApprove: () => undefined,
    onAsking: () => undefined,
    onRefresh: () => undefined,
    onResend: () => undefined,
    ...overrides,
  };
}

function renderDraft(overrides: Partial<DraftCardProps> = {}, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <I18nProvider>
          <DraftCard {...draftProps(overrides)} />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

function inputTag(html: string, id: string): string {
  const match = html.match(new RegExp(`<input\\b[^>]*\\bid="${id}"[^>]*>`));
  if (!match) throw new Error(`Input #${id} not found`);
  return match[0];
}

function textareaTag(html: string, id: string): string {
  const match = html.match(new RegExp(`<textarea\\b[^>]*\\bid="${id}"[^>]*>`));
  if (!match) throw new Error(`Textarea #${id} not found`);
  return match[0];
}

function aiTextInvalidError(message = 'Invalid AI wording', fields?: string[]): Error & { code: string; data?: { fields: string[] } } {
  return Object.assign(new Error(message), { code: 'REMINDER_AI_TEXT_INVALID', ...(fields ? { data: { fields } } : {}) });
}

describe('DraftCard transfer note and QR (#6709)', () => {
  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  const account = '0195a1b2-c3d4-7000-8000-000000000021';

  it('shows the transfer note of the reminder with the chosen account, in both languages, and no QR while the account has none', () => {
    const vi = renderDraft();
    expect(vi).toContain('data-testid="reminder-transfer-note"');
    expect(vi).toMatch(/data-testid="reminder-memo"[^>]*>LNABCD2345</);
    expect(vi).toContain('Nội dung chuyển khoản');
    expect(vi).not.toContain('data-testid="reminder-qr"');
    const en = renderDraft({}, 'en');
    expect(en).toContain('Transfer note');
    expect(en).toMatch(/data-testid="reminder-memo"[^>]*>LNABCD2345</);
  });

  it('draws the QR of the chosen account when its payload is there, and nothing when the person leaves the account out', () => {
    const draft = { ...sampleDraft(), payTo: [{ id: account, bank: 'VCB', number: '0123456789', holder: 'Công ty Mẫu', qr: '00020101021238540010A00000072701240006970001011001234567890208QRIBFTTA5303704540715000005802VN62140810LNABCD2345630434AA' }] };
    const html = renderDraft({ draft });
    expect(html).toContain('data-testid="reminder-qr"');
    expect(html).toContain('role="img"');
    expect(html).toContain('Mã QR chuyển khoản');
    // No account in the message: no note and no QR, since the mail names the note only with an account.
    const skipped = renderDraft({ draft, edit: { payToId: null } });
    expect(skipped).not.toContain('data-testid="reminder-transfer-note"');
    expect(skipped).not.toContain('data-testid="reminder-qr"');
    // No recorded account at all: nothing either.
    const none = renderDraft({ draft: { ...sampleDraft(), payTo: [] } });
    expect(none).not.toContain('data-testid="reminder-transfer-note"');
  });
});

describe('DraftCard (#2491)', () => {
  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  it('links both lead and closing textareas to the alert error when REMINDER_AI_TEXT_INVALID occurs with both AI flags or no flags', () => {
    const error = aiTextInvalidError('AI wording has numbers');
    for (const edit of [{ aiLead: true, aiClosing: true }, {}]) {
      const html = renderDraft({ edit, outcome: { state: 'error', error, repeat: false } });
      expect(html).toMatch(new RegExp(`<div\\b[^>]*\\brole="alert"[^>]*\\bid="${ERROR_ID}"|<div\\b[^>]*\\bid="${ERROR_ID}"[^>]*\\brole="alert"`));
      expect(html).toContain('AI wording has numbers');

      const lead = textareaTag(html, LEAD_ID);
      expect(lead).toContain('aria-invalid="true"');
      expect(lead).toContain(`aria-describedby="${ERROR_ID}"`);

      const closing = textareaTag(html, CLOSING_ID);
      expect(closing).toContain('aria-invalid="true"');
      expect(closing).toContain(`aria-describedby="${ERROR_ID}"`);
    }
  });

  it('marks only the AI-flagged textarea invalid when only lead or only closing is AI-drafted', () => {
    const error = aiTextInvalidError();

    const leadOnlyHtml = renderDraft({ edit: { aiLead: true, aiClosing: false }, outcome: { state: 'error', error, repeat: false } });
    const leadOnlyLead = textareaTag(leadOnlyHtml, LEAD_ID);
    const leadOnlyClosing = textareaTag(leadOnlyHtml, CLOSING_ID);
    expect(leadOnlyLead).toContain('aria-invalid="true"');
    expect(leadOnlyLead).toContain(`aria-describedby="${ERROR_ID}"`);
    expect(leadOnlyClosing).not.toContain('aria-invalid="');
    expect(leadOnlyClosing).not.toContain('aria-describedby="');

    const closingOnlyHtml = renderDraft({ edit: { aiLead: false, aiClosing: true }, outcome: { state: 'error', error, repeat: false } });
    const closingOnlyLead = textareaTag(closingOnlyHtml, LEAD_ID);
    const closingOnlyClosing = textareaTag(closingOnlyHtml, CLOSING_ID);
    expect(closingOnlyLead).not.toContain('aria-invalid="');
    expect(closingOnlyLead).not.toContain('aria-describedby="');
    expect(closingOnlyClosing).toContain('aria-invalid="true"');
    expect(closingOnlyClosing).toContain(`aria-describedby="${ERROR_ID}"`);
  });

  it('marks only the exact server-reported invalid fields when REMINDER_AI_TEXT_INVALID carries data.fields (#8256)', () => {
    const leadHtml = renderDraft({
      edit: { aiLead: false, aiClosing: true },
      outcome: { state: 'error', error: aiTextInvalidError('Lead invalid', ['lead']), repeat: false },
    });
    expect(textareaTag(leadHtml, LEAD_ID)).toContain('aria-invalid="true"');
    expect(textareaTag(leadHtml, LEAD_ID)).toContain(`aria-describedby="${ERROR_ID}"`);
    expect(textareaTag(leadHtml, CLOSING_ID)).not.toContain('aria-invalid="');
    expect(inputTag(leadHtml, SUBJECT_ID)).not.toContain('aria-invalid="');
    expect(inputTag(leadHtml, GREETING_ID)).not.toContain('aria-invalid="');

    const subjectHtml = renderDraft({
      edit: { aiLead: false, aiClosing: false },
      outcome: { state: 'error', error: aiTextInvalidError('Subject invalid', ['subject']), repeat: false },
    });
    expect(inputTag(subjectHtml, SUBJECT_ID)).toContain('aria-invalid="true"');
    expect(inputTag(subjectHtml, SUBJECT_ID)).toContain(`aria-describedby="${ERROR_ID}"`);
    expect(inputTag(subjectHtml, GREETING_ID)).not.toContain('aria-invalid="');
    expect(textareaTag(subjectHtml, LEAD_ID)).not.toContain('aria-invalid="');
    expect(textareaTag(subjectHtml, CLOSING_ID)).not.toContain('aria-invalid="');

    const greetingHtml = renderDraft({
      edit: { aiLead: false, aiClosing: false },
      outcome: { state: 'error', error: aiTextInvalidError('Greeting invalid', ['greeting']), repeat: false },
    });
    expect(inputTag(greetingHtml, GREETING_ID)).toContain('aria-invalid="true"');
    expect(inputTag(greetingHtml, GREETING_ID)).toContain(`aria-describedby="${ERROR_ID}"`);
    expect(inputTag(greetingHtml, SUBJECT_ID)).not.toContain('aria-invalid="');
    expect(textareaTag(greetingHtml, LEAD_ID)).not.toContain('aria-invalid="');
  });

  it('omits aria-invalid, aria-describedby, and the error id when outcome is null or another error code', () => {
    const cleanHtml = renderDraft({ edit: { aiLead: true, aiClosing: true }, outcome: undefined });
    expect(cleanHtml).not.toContain(`id="${ERROR_ID}"`);
    expect(cleanHtml).not.toContain('role="alert"');
    for (const id of [LEAD_ID, CLOSING_ID]) {
      const tag = textareaTag(cleanHtml, id);
      expect(tag).not.toContain('aria-invalid="');
      expect(tag).not.toContain('aria-describedby="');
    }

    const otherError = Object.assign(new Error('Stale reminder'), { code: 'STALE_REMINDER' });
    const otherHtml = renderDraft({ edit: { aiLead: true, aiClosing: true }, outcome: { state: 'error', error: otherError, repeat: false } });
    expect(otherHtml).toContain('role="alert"');
    expect(otherHtml).toContain('Stale reminder');
    expect(otherHtml).not.toContain(`id="${ERROR_ID}"`);
    for (const id of [LEAD_ID, CLOSING_ID]) {
      const tag = textareaTag(otherHtml, id);
      expect(tag).not.toContain('aria-invalid="');
      expect(tag).not.toContain('aria-describedby="');
    }
  });
});

describe('DraftCard focus management (#2491)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  function mountDraft() {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const render = async (overrides: Partial<DraftCardProps>) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <I18nProvider>
              <DraftCard {...draftProps(overrides)} />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
    };

    const activeElement = () => (globalThis.document as unknown as { activeElement: unknown }).activeElement;

    return { container, render, activeElement };
  }

  it('focuses the first invalid textarea on REMINDER_AI_TEXT_INVALID and does not steal focus while typing', async () => {
    const { container, render, activeElement } = mountDraft();
    await render({ edit: { aiLead: true, aiClosing: true }, outcome: undefined });

    const leadEl = container.querySelector(`#${LEAD_ID}`);
    const closingEl = container.querySelector(`#${CLOSING_ID}`);
    expect(leadEl).not.toBeNull();
    expect(closingEl).not.toBeNull();
    expect(activeElement()).not.toBe(leadEl);

    const firstError = aiTextInvalidError('First invalid');
    await render({ edit: { aiLead: true, aiClosing: true }, outcome: { state: 'error', error: firstError, repeat: false } });
    expect(activeElement()).toBe(leadEl);

    // Move focus to closing and simulate typing in lead (same error reference): focus must not jump back or steal.
    closingEl!.focus();
    expect(activeElement()).toBe(closingEl);
    await render({ edit: { lead: 'User typed text', aiLead: false, aiClosing: true }, outcome: { state: 'error', error: firstError, repeat: false } });
    expect(activeElement()).toBe(closingEl);

    // Move focus away, then trigger a new REMINDER_AI_TEXT_INVALID error with only closing AI-flagged: closing gets focus.
    leadEl!.focus();
    expect(activeElement()).toBe(leadEl);
    const secondError = aiTextInvalidError('Second invalid');
    await render({ edit: { lead: 'User typed text', aiLead: false, aiClosing: true }, outcome: { state: 'error', error: secondError, repeat: false } });
    expect(activeElement()).toBe(closingEl);

    // Server-reported explicit field targets exact subject / greeting / lead inputs regardless of AI flags (#8256).
    const subjectEl = container.querySelector(`#${SUBJECT_ID}`);
    const greetingEl = container.querySelector(`#${GREETING_ID}`);
    expect(subjectEl).not.toBeNull();
    expect(greetingEl).not.toBeNull();
    await render({
      edit: { aiLead: false, aiClosing: true },
      outcome: { state: 'error', error: aiTextInvalidError('Subject invalid', ['subject']), repeat: false },
    });
    expect(activeElement()).toBe(subjectEl);
    await render({
      edit: { aiLead: false, aiClosing: true },
      outcome: { state: 'error', error: aiTextInvalidError('Greeting invalid', ['greeting']), repeat: false },
    });
    expect(activeElement()).toBe(greetingEl);
    await render({
      edit: { aiLead: false, aiClosing: true },
      outcome: { state: 'error', error: aiTextInvalidError('Manual lead invalid', ['lead']), repeat: false },
    });
    expect(activeElement()).toBe(leadEl);
  });

  it('waits until busy becomes false before focusing the invalid textarea and ignores other error codes', async () => {
    const { container, render, activeElement } = mountDraft();
    const error = aiTextInvalidError();

    await render({ busy: true, edit: { aiLead: true, aiClosing: false }, outcome: { state: 'error', error, repeat: false } });
    const leadEl = container.querySelector(`#${LEAD_ID}`);
    expect(leadEl).not.toBeNull();
    expect(activeElement()).not.toBe(leadEl);

    await render({ busy: false, edit: { aiLead: true, aiClosing: false }, outcome: { state: 'error', error, repeat: false } });
    expect(activeElement()).toBe(leadEl);

    const closingEl = container.querySelector(`#${CLOSING_ID}`);
    closingEl!.focus();
    const staleError = Object.assign(new Error('Stale'), { code: 'STALE_REMINDER' });
    await render({ busy: false, edit: { aiLead: true, aiClosing: false }, outcome: { state: 'error', error: staleError, repeat: false } });
    expect(activeElement()).toBe(closingEl);
  });
});

describe('DraftCard invoice number normalization (#7014)', () => {
  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  it('strips format/bidi characters, collapses control and line separators, and truncates with ellipsis', () => {
    expect(oneLine('\u202EHD-001\u202C')).toBe('HD-001');
    expect(oneLine('  HD\n001\t\u2028A\u2029B  ')).toBe('HD 001 A B');
    expect(oneLine('A'.repeat(60), 50)).toBe(`${'A'.repeat(49)}…`);
    expect(oneLine('A'.repeat(205))).toBe(`${'A'.repeat(199)}…`);
  });

  it('normalizes bidi markers and control characters on opening invoice numbers in the review table', () => {
    const base = sampleDraft();
    const first = base.invoices[0]!;
    const draft: PaymentReminderDraft = {
      ...base,
      invoices: [
        { ...first, id: '0195a1b2-c3d4-7000-8000-000000000012', opening: true, series: '', number: '\u202EHD-001\u202C' },
        { ...first, id: '0195a1b2-c3d4-7000-8000-000000000013', opening: true, series: '', number: 'HD\n002\t' },
      ],
    };

    const viHtml = renderDraft({ draft }, 'vi');
    expect(viHtml).toContain('Số dư đầu kỳ, hóa đơn số HD-001');
    expect(viHtml).toContain('Số dư đầu kỳ, hóa đơn số HD 002');
    expect(viHtml).not.toContain('\u202E');
    expect(viHtml).not.toContain('\u202C');

    const enHtml = renderDraft({ draft }, 'en');
    expect(enHtml).toContain('Opening balance, invoice no. HD-001');
    expect(enHtml).toContain('Opening balance, invoice no. HD 002');
  });

  it('normalizes non-opening invoice numbers and series, falling back to dash when series sanitizes to empty', () => {
    const base = sampleDraft();
    const first = base.invoices[0]!;
    const longNumber = `INV-${'9'.repeat(60)}`;
    const draft: PaymentReminderDraft = {
      ...base,
      invoices: [
        { ...first, id: '0195a1b2-c3d4-7000-8000-000000000014', series: '\u202E1C26\nT\u202C', number: '\u202E000\t0007\u202C' },
        { ...first, id: '0195a1b2-c3d4-7000-8000-000000000015', series: '\u202E \n\t\u202C', number: longNumber },
      ],
    };

    const enHtml = renderDraft({ draft }, 'en');
    expect(enHtml).toContain('No. 000 0007, series 1C26 T');
    expect(enHtml).toContain(`No. ${longNumber.slice(0, 49)}…, series -`);
    expect(enHtml).not.toContain('\u202E');
    expect(enHtml).not.toContain('\u202C');
  });
});

describe('Wave 63c Payment Reminders workbench helpers & 3-stage filters', () => {
  const sampleCustomer = (overrides: Partial<PaymentReminderCustomer>): PaymentReminderCustomer => ({
    partyId: '0195a1b2-c3d4-7000-8000-000000000101',
    name: 'Công ty An Khang',
    email: 'ketoan@example.com',
    level: 1,
    lang: 'vi',
    invoiceCount: 1,
    daysOverdue: 5,
    total: '1500000',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: null,
    stage: 'overdue',
    noticeLevel: 1,
    zaloAvailable: false,
    zaloUnavailableReason: null,
    ...overrides,
  });

  it('classifies and filters customers across pre_due_3d, due, overdue, channel, and search', () => {
    const preDue = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000101',
      name: 'Công ty Sắp Hạn',
      daysOverdue: -2,
      stage: 'pre_due_3d',
      noticeLevel: null,
      zaloAvailable: true,
      total: '1200000.50',
    });
    const due = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000102',
      name: 'Công ty Đúng Hạn',
      email: null,
      daysOverdue: 0,
      stage: 'due',
      noticeLevel: null,
      zaloAvailable: true,
      total: '500000',
    });
    const overdue = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000103',
      name: 'Công ty Quá Hạn',
      daysOverdue: 18,
      stage: 'overdue',
      level: 2,
      noticeLevel: 2,
      zaloAvailable: false,
      total: '3000000.25',
    });
    const all = [preDue, due, overdue];

    expect(resolveCustomerStage(preDue)).toBe('pre_due_3d');
    expect(resolveCustomerStage(due)).toBe('due');
    expect(resolveCustomerStage(overdue)).toBe('overdue');
    expect(filterReminderCustomers(all, { stage: 'all', channel: 'all', search: '' })).toHaveLength(3);
    expect(filterReminderCustomers(all, { stage: 'pre_due_3d', channel: 'all', search: '' }).map((c) => c.partyId)).toEqual([preDue.partyId]);
    expect(filterReminderCustomers(all, { stage: 'due', channel: 'all', search: '' }).map((c) => c.partyId)).toEqual([due.partyId]);
    expect(filterReminderCustomers(all, { stage: 'overdue', channel: 'all', search: '' }).map((c) => c.partyId)).toEqual([overdue.partyId]);
    expect(filterReminderCustomers(all, { stage: 'all', channel: 'zalo_oa', search: '' }).map((c) => c.partyId)).toEqual([preDue.partyId, due.partyId]);
    expect(filterReminderCustomers(all, { stage: 'all', channel: 'email', search: '' }).map((c) => c.partyId)).toEqual([preDue.partyId, overdue.partyId]);
    expect(filterReminderCustomers(all, { stage: 'all', channel: 'all', search: 'quá hạn' }).map((c) => c.partyId)).toEqual([overdue.partyId]);
    expect(sumMoneyStrings([preDue.total, due.total, overdue.total])).toBe('4700000.75');
  });

  it('enforces 3-day repeat guard window and resolves effective channel and transfer tags', () => {
    expect(isWithinRepeatGuard('2026-12-09T10:00:00Z', '2026-12-10')).toBe(true);
    expect(isWithinRepeatGuard('2026-12-07T10:00:00Z', '2026-12-10')).toBe(true);
    expect(isWithinRepeatGuard('2026-12-06T10:00:00Z', '2026-12-10')).toBe(false);
    expect(isWithinRepeatGuard(null, '2026-12-10')).toBe(false);

    expect(resolveEffectiveChannel({ defaultChannel: 'zalo_oa', zaloAvailable: false }, undefined)).toBe('email');
    expect(resolveEffectiveChannel({ defaultChannel: 'zalo_oa', zaloAvailable: true }, undefined)).toBe('zalo_oa');
    expect(resolveEffectiveChannel({ defaultChannel: 'email', zaloAvailable: false }, 'zalo_oa')).toBe('email');

    const base = sampleDraft();
    const singleWithTag: PaymentReminderDraft = {
      ...base,
      stage: 'pre_due_3d',
      invoices: [{ ...base.invoices[0]!, daysOverdue: -3, transferTag: 'LDY 1C26T-0000001' }],
    };
    expect(resolveDraftStage(singleWithTag)).toBe('pre_due_3d');
    expect(resolveDisplayTransferTag(singleWithTag)).toBe('LDY 1C26T-0000001');
    expect(resolveDisplayTransferTag(base)).toBe('LNABCD2345');

    expect(mapSendStatusToOutcomeState('failed')).toBe('failed');
    expect(mapSendStatusToOutcomeState('suppressed')).toBe('suppressed');
    expect(mapSendStatusToOutcomeState('queued')).toBe('sent');
    expect(mapSendStatusToOutcomeState('sent')).toBe('sent');

    expect(resolveSendSubject('   ', 'Nhắc thanh toán', 'zalo_oa')).toBe('Nhắc thanh toán');
    expect(resolveSendSubject('Custom', 'Nhắc thanh toán', 'zalo_oa')).toBe('Custom');
    expect(resolveSendSubject('', 'Nhắc thanh toán', 'email')).toBe('');
  });
});

describe('Wave 63c DraftCard channel fallback, AI-off gating, VietQR LDY preview, and SettingsCard', () => {
  beforeEach(() => {
    client.current.clear();
    client.current.setDefaultOptions({});
  });

  it('shows unconnected Zalo OA banner and defaults to Email when zaloAvailable is false', () => {
    const draft: PaymentReminderDraft = {
      ...sampleDraft(),
      stage: 'pre_due_3d',
      defaultChannel: 'zalo_oa',
      zaloAvailable: false,
      zaloUnavailableReason: 'Chưa liên kết Zalo OA',
    };
    const html = renderDraft({ draft }, 'vi');
    expect(html).toContain('data-testid="reminder-channel-toggle"');
    expect(html).toContain('data-testid="reminder-zalo-unavailable"');
    expect(html).toContain('Chưa liên kết Zalo OA');
    // Email subject field stays visible because channel gracefully defaulted to email.
    expect(html).toContain(`id="${CARD_ID}-subject"`);
  });

  it('renders live VietQR SVG with LDY transfer tag, CoworkerAttribution, and hides QR when payToId is null', () => {
    const account = '0195a1b2-c3d4-7000-8000-000000000021';
    const base = sampleDraft();
    const draft: PaymentReminderDraft = {
      ...base,
      invoices: [{ ...base.invoices[0]!, transferTag: 'LDY 1C26T-0000001' }],
      payTo: [
        {
          id: account,
          bank: 'VCB',
          number: '0123456789',
          holder: 'Công ty Mẫu',
          qr: '00020101021238540010A00000072701240006970001011001234567890208QRIBFTTA5303704540710000005802VN62180814LDY1C26T0000016304ABCD',
        },
      ],
    };

    const html = renderDraft({ draft }, 'vi');
    expect(html).toContain('data-testid="reminder-qr"');
    expect(html).toContain('LDY 1C26T-0000001');
    expect(html).toContain('data-testid="reminder-memo-input"');
    expect(html).toContain('data-testid="coworker-attribution"');
    expect(html).toContain('Ly');
    expect(html).not.toContain('trợ lý');

    const skippedHtml = renderDraft({ draft, edit: { payToId: null } }, 'vi');
    expect(skippedHtml).not.toContain('data-testid="reminder-qr"');
    expect(skippedHtml).not.toContain('data-testid="reminder-transfer-note"');
  });

  it('disables Ly drafting cleanly and keeps template editable when useAiAvailability reports off or budgetStop', () => {
    client.current.setQueryData(['ai', 'meter'], { aiOn: false, state: 'ok', resetAt: null, percent: null });
    const offHtml = renderDraft({}, 'vi');
    expect(offHtml).toContain('data-testid="reminder-ai-off"');
    expect(offHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="reminder-wording"|<button[^>]*data-testid="reminder-wording"[^>]*disabled=""/);
    expect(offHtml).toContain('Mở đầu mặc định.');

    client.current.setQueryData(['ai', 'meter'], { aiOn: true, state: 'stop', resetAt: '2027-01-01', percent: 100 });
    const budgetHtml = renderDraft({}, 'en');
    expect(budgetHtml).toContain('data-testid="reminder-ai-budget"');
    expect(budgetHtml).toContain('Using deterministic template from the books');
  });

  it('renders 3-stage cadence SettingsCard controls for admins and read-only summary for viewers', () => {
    client.current.setQueryData(['paymentReminders', 'settings', 'get'], {
      termsDays: 30,
      weeklyItem: true,
      preDueDays: 3,
      enablePreDue: true,
      enableDueDay: true,
      defaultChannel: 'zalo_oa',
    } satisfies CollectionSetting);

    setActiveLocale('vi');
    const adminHtml = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <I18nProvider>
          <SettingsCard canManage />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(adminHtml).toContain('data-testid="reminder-settings"');
    expect(adminHtml).toContain('id="reminder-pre-due-days"');
    expect(adminHtml).toContain('id="reminder-enable-pre-due"');
    expect(adminHtml).toContain('id="reminder-enable-due-day"');
    expect(adminHtml).toContain('data-testid="reminder-settings-channel"');
    expect(adminHtml).toContain('data-slot="info-popover-trigger"');

    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <I18nProvider>
          <SettingsCard canManage={false} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).toContain('data-testid="reminder-settings-readonly"');
    expect(viewerHtml).toContain('30');
    expect(viewerHtml).toContain('Zalo OA');
  });

  it('shows an error alert and keeps the draft editable when send resolves with status failed', () => {
    const viHtml = renderDraft({ outcome: { state: 'failed' } }, 'vi');
    expect(viHtml).toContain('data-testid="reminder-failed"');
    expect(viHtml).toContain('role="alert"');
    expect(viHtml).toContain(viMessages.paymentReminders.sendFailed);
    expect(viHtml).not.toContain('data-testid="reminder-sent"');
    // Card remains actionable (channel toggle and editable fieldset stay enabled, not locked as sent).
    expect(viHtml).toContain('data-testid="reminder-channel-toggle"');
    expect(viHtml).not.toMatch(/<fieldset[^>]*disabled=""/);

    const enHtml = renderDraft({ outcome: { state: 'failed' } }, 'en');
    expect(enHtml).toContain('data-testid="reminder-failed"');
    expect(enHtml).toContain('role="alert"');
    expect(enHtml).toContain(en.paymentReminders.sendFailed);
    expect(enHtml).not.toContain('data-testid="reminder-sent"');
  });

  it('keeps vi and en paymentReminders nested keys in sync with zero em or en dashes', () => {
    const collectStrings = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> => {
      const out: Array<[string, string]> = [];
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') out.push([path, v]);
        else if (v && typeof v === 'object') out.push(...collectStrings(v as Record<string, unknown>, path));
      }
      return out;
    };
    const viEntries = collectStrings(viMessages.paymentReminders as Record<string, unknown>);
    const enEntries = collectStrings(en.paymentReminders as Record<string, unknown>);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());
    for (const [, value] of [...viEntries, ...enEntries]) {
      expect(value).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('Payment Reminders overdue aging buckets & formula-safe CSV export (#12110)', () => {
  const sampleCustomer = (overrides: Partial<PaymentReminderCustomer>): PaymentReminderCustomer => ({
    partyId: '0195a1b2-c3d4-7000-8000-000000000201',
    name: 'Công ty An Khang',
    email: 'ketoan@example.com',
    level: 1,
    lang: 'vi',
    invoiceCount: 1,
    daysOverdue: 15,
    total: '1000000',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: null,
    stage: 'overdue',
    noticeLevel: 1,
    zaloAvailable: false,
    zaloUnavailableReason: null,
    ...overrides,
  });

  it('classifies aging bucket boundaries deterministically and excludes non-overdue customers', () => {
    expect(classifyReminderAgingBucket(-3)).toBeNull();
    expect(classifyReminderAgingBucket(0)).toBeNull();
    expect(classifyReminderAgingBucket(1)).toBe('1_30d');
    expect(classifyReminderAgingBucket(30)).toBe('1_30d');
    expect(classifyReminderAgingBucket(31)).toBe('31_60d');
    expect(classifyReminderAgingBucket(60)).toBe('31_60d');
    expect(classifyReminderAgingBucket(61)).toBe('61_90d');
    expect(classifyReminderAgingBucket(90)).toBe('61_90d');
    expect(classifyReminderAgingBucket(91)).toBe('over_90d');
    expect(classifyReminderAgingBucket(365)).toBe('over_90d');
    expect(classifyReminderAgingBucket(Number.NaN)).toBeNull();
    expect(classifyReminderAgingBucket(Number.POSITIVE_INFINITY)).toBeNull();
    expect(classifyReminderAgingBucket(null)).toBeNull();
    expect(classifyReminderAgingBucket(undefined)).toBeNull();

    expect(classifyReminderAgingBucket(sampleCustomer({ stage: 'pre_due_3d', daysOverdue: -2 }))).toBeNull();
    expect(classifyReminderAgingBucket(sampleCustomer({ stage: 'due', daysOverdue: 0 }))).toBeNull();
    expect(classifyReminderAgingBucket(sampleCustomer({ stage: 'due', daysOverdue: 15 }))).toBeNull();
    expect(classifyReminderAgingBucket(sampleCustomer({ stage: undefined, daysOverdue: 31 }))).toBe('31_60d');
  });

  it('filters customers by aging bucket and summarizes exact decimal.js bucket totals', () => {
    const preDue = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000201', stage: 'pre_due_3d', daysOverdue: -2, total: '500000' });
    const due = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000202', stage: 'due', daysOverdue: 0, total: '750000' });
    const b1a = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000203', daysOverdue: 1, total: '0.1' });
    const b1b = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000204', daysOverdue: 30, total: '0.2' });
    const b2 = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000205', daysOverdue: 31, total: '1000000000000.12' });
    const b3 = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000206', daysOverdue: 90, total: '0.34' });
    const b4 = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000207', daysOverdue: 91, total: '2500000.50', zaloAvailable: true });
    const malformed = sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000208', daysOverdue: 45, total: 'NaN' });
    const all = [preDue, due, b1a, b1b, b2, b3, b4, malformed];

    expect(filterRemindersByAgingBucket(all, 'all')).toHaveLength(8);
    expect(filterRemindersByAgingBucket(all, '1_30d').map((c) => c.partyId)).toEqual([b1a.partyId, b1b.partyId]);
    expect(filterRemindersByAgingBucket(all, '31_60d').map((c) => c.partyId)).toEqual([b2.partyId, malformed.partyId]);
    expect(filterRemindersByAgingBucket(all, '61_90d').map((c) => c.partyId)).toEqual([b3.partyId]);
    expect(filterRemindersByAgingBucket(all, 'over_90d').map((c) => c.partyId)).toEqual([b4.partyId]);

    expect(
      filterReminderCustomers(all, { stage: 'all', channel: 'zalo_oa', agingBucket: 'over_90d', search: '' }).map((c) => c.partyId),
    ).toEqual([b4.partyId]);
    expect(
      filterReminderCustomers(all, { stage: 'pre_due_3d', channel: 'all', agingBucket: '1_30d', search: '' }),
    ).toHaveLength(0);

    const summary = summarizeReminderAgingBuckets(all);
    expect(summary.allOverdueCount).toBe(6);
    expect(summary.buckets['1_30d']).toEqual({ bucket: '1_30d', count: 2, total: '0.3' });
    expect(summary.buckets['31_60d']).toEqual({ bucket: '31_60d', count: 2, total: '1000000000000.12' });
    expect(summary.buckets['61_90d']).toEqual({ bucket: '61_90d', count: 1, total: '0.34' });
    expect(summary.buckets.over_90d).toEqual({ bucket: 'over_90d', count: 1, total: '2500000.5' });
    expect(summary.allOverdueTotal).toBe('1000002500001.26');
  });

  it('neutralizes formula injection payloads raw and after leading whitespace or invisible chars', () => {
    for (const payload of [
      '=SUM(A1:A5)',
      '+cmd|"/C calc"!A0',
      '-1+1',
      '@HYPERLINK("https://evil.example")',
      '\t=1+1',
      '\r=1+1',
      '   =1+1',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u202E-1+1',
      '\u3164@SUM(A1)',
      '\0=1+1',
    ]) {
      expect(neutralizeReminderCsvText(payload)).toBe(`'${payload}`);
    }
    expect(neutralizeReminderCsvText('Công ty An Khang')).toBe('Công ty An Khang');
    expect(neutralizeReminderCsvText('')).toBe('');

    expect(escapeReminderCsvDecimalCell('1500000.50')).toBe('1500000.50');
    expect(escapeReminderCsvDecimalCell('-3')).toBe('-3');
    expect(escapeReminderCsvDecimalCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(escapeReminderCsvDecimalCell('+100')).toBe("'+100");
  });

  it('builds RFC 4180 UTF-8 BOM CSV with canonical decimals, Vietnam date formatting, channel/status logic, and formula safety', () => {
    const c1 = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000301',
      name: '=HYPERLINK("http://evil","Click, now")',
      email: 'a@example.com',
      daysOverdue: 45,
      invoiceCount: 2,
      total: '1000000.10',
      other: '250000.20',
      // 18:00 UTC on Dec 22 is 01:00 ICT on Dec 23 in Vietnam (UTC+7).
      lastReminder: { at: '2026-12-22T18:00:00Z', level: 2, stage: 'overdue', channel: 'email' },
      zaloAvailable: false,
    });
    const c2 = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000302',
      name: 'Công ty "Bình Minh", TNHH',
      email: null,
      stage: 'pre_due_3d',
      daysOverdue: -2,
      invoiceCount: 1,
      total: '500000',
      other: '0',
      lastReminder: { at: '2026-12-10', level: 1, stage: 'pre_due_3d', channel: 'zalo_oa' },
      zaloAvailable: true,
    });
    const c3 = sampleCustomer({
      partyId: '0195a1b2-c3d4-7000-8000-000000000303',
      name: ' \u200B+Evil',
      email: null,
      stage: 'overdue',
      daysOverdue: 95,
      invoiceCount: 3,
      total: '3000000',
      other: '0',
      lastReminder: null,
      zaloAvailable: false,
    });

    expect(resolveCustomerDefaultChannel(c1, 'zalo_oa')).toBe('email');
    expect(resolveCustomerDefaultChannel(c2, 'email')).toBe('zalo_oa');
    expect(resolveCustomerDefaultChannel(c3, 'email')).toBe('none');

    const csv = buildPaymentRemindersCsv({
      customers: [c1, c2, c3],
      currency: 'vnd',
      today: '2026-12-23',
      defaultChannel: 'email',
      headers: en.paymentReminders.exportCsv.headers,
    });

    expect(csv.startsWith(PAYMENT_REMINDERS_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1, -2).split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Customer,Customer ID,Email,Stage,Aging bucket,Invoices,Days overdue,Overdue amount,Stage + uninvoiced balance,Currency,Default channel,Last reminded,Status');
    // Formula payload neutralized with leading quote, RFC 4180 double-quote escaping, and UTC->Vietnam date conversion.
    expect(lines[1]).toBe(`"'=HYPERLINK(""http://evil"",""Click, now"")",${c1.partyId},a@example.com,overdue,31_60d,2,45,1000000.10,1250000.3,VND,email,2026-12-23,repeat_guard`);
    // Pre-due customer has overdueAmount 0, stage + uninvoiced balance 500000, date-only preserved, zalo_oa channel.
    expect(lines[2]).toBe(`"Công ty ""Bình Minh"", TNHH",${c2.partyId},,pre_due_3d,,1,-2,0,500000,VND,zalo_oa,2026-12-10,ready`);
    // Masked formula payload neutralized, channel none, ready status.
    expect(lines[3]).toBe(`' \u200B+Evil,${c3.partyId},,overdue,over_90d,3,95,3000000,3000000,VND,none,,ready`);
  });

  it('sanitizes exported CSV filenames and triggers Blob download safely', () => {
    expect(
      paymentRemindersCsvFilename('2026-12-23', { stage: 'overdue', agingBucket: 'over_90d', channel: 'zalo_oa' }, 'Công ty Đa Nẵng / ../evil'),
    ).toBe('cong-ty-da-nang-evil-payment-reminders-2026-12-23-overdue-90d-plus-zalo-oa.csv');
    expect(paymentRemindersCsvFilename('not-a-date', {}, '')).toBe('payment-reminders-export.csv');

    const prevDocument = globalThis.document;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const origSetTimeout = globalThis.setTimeout;
    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    const scheduled: Array<() => void> = [];
    let clicked = false;
    let appended = false;
    let removed = false;
    const fakeLink = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click: () => {
        clicked = true;
      },
      remove: () => {
        removed = true;
      },
    };

    try {
      (globalThis as unknown as { document?: unknown }).document = undefined;
      expect(downloadPaymentRemindersCsv('test.csv', '\uFEFFa,b\r\n')).toBe(false);

      (globalThis as unknown as { document?: unknown }).document = {
        createElement: (tag: string) => {
          expect(tag).toBe('a');
          return fakeLink;
        },
        body: {
          appendChild: (node: unknown) => {
            expect(node).toBe(fakeLink);
            appended = true;
          },
        },
      };
      URL.createObjectURL = ((blob: Blob) => {
        createdBlobs.push(blob);
        return 'blob:reminder-csv-test';
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        revokedUrls.push(url);
      }) as typeof URL.revokeObjectURL;
      globalThis.setTimeout = ((fn: () => void) => {
        scheduled.push(fn);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;

      const ok = downloadPaymentRemindersCsv('../evil\u202E.csv', '\uFEFFa,b\r\n');
      expect(ok).toBe(true);
      expect(appended).toBe(true);
      expect(clicked).toBe(true);
      expect(removed).toBe(true);
      expect(fakeLink.href).toBe('blob:reminder-csv-test');
      expect(fakeLink.download).toBe('evil.csv');
      expect(fakeLink.rel).toBe('noopener noreferrer');
      expect(fakeLink.style.display).toBe('none');
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]?.type).toBe('text/csv;charset=utf-8');
      expect(scheduled).toHaveLength(1);
      scheduled[0]?.();
      expect(revokedUrls).toEqual(['blob:reminder-csv-test']);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      (globalThis as unknown as { document?: unknown }).document = prevDocument;
    }
  });

  it('renders AgingBucketStrip with aria-pressed, >= 44px mobile touch targets, bilingual labels, truncation notice, and AI-off support', () => {
    client.current.clear();
    client.current.setQueryData(['ai', 'meter'], { aiOn: false, state: 'ok', resetAt: null, percent: null });
    const summary = summarizeReminderAgingBuckets([
      sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000401', daysOverdue: 10, total: '1000000' }),
      sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000402', daysOverdue: 45, total: '2000000' }),
      sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000403', daysOverdue: 75, total: '3000000' }),
      sampleCustomer({ partyId: '0195a1b2-c3d4-7000-8000-000000000404', daysOverdue: 120, total: '4000000' }),
    ]);

    const renderStrip = (activeBucket: 'all' | '1_30d' | '31_60d' | '61_90d' | 'over_90d', locale: 'vi' | 'en', truncated = false) => {
      setActiveLocale(locale);
      try {
        return renderToStaticMarkup(
          <QueryClientProvider client={client.current}>
            <I18nProvider>
              <AgingBucketStrip summary={summary} currency="VND" activeBucket={activeBucket} onSelect={() => undefined} truncated={truncated} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      } finally {
        setActiveLocale('vi');
      }
    };

    const viHtml = renderStrip('31_60d', 'vi', true);
    expect(viHtml).toContain('data-testid="reminder-aging-strip"');
    expect(viHtml).toContain('role="group"');
    expect(viHtml).toContain('data-testid="reminder-aging-bucket-all"');
    expect(viHtml).toContain('data-testid="reminder-aging-bucket-1_30d"');
    expect(viHtml).toContain('data-testid="reminder-aging-bucket-31_60d"');
    expect(viHtml).toContain('data-testid="reminder-aging-bucket-61_90d"');
    expect(viHtml).toContain('data-testid="reminder-aging-bucket-over_90d"');
    expect(viHtml).toContain('aria-pressed="true"');
    expect(viHtml).toContain('aria-pressed="false"');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('1-30 ngày');
    expect(viHtml).toContain('31-60 ngày');
    expect(viHtml).toContain('61-90 ngày');
    expect(viHtml).toContain('Trên 90 ngày');
    expect(viHtml).toContain('Nhóm theo hóa đơn quá hạn lâu nhất');
    expect(viHtml).toContain('Tính trên 200 khách ưu tiên đầu tiên');
    expect(viHtml).toContain('4 khách quá hạn');
    expect(viHtml).not.toContain('Hỏi Ly');

    const enHtml = renderStrip('over_90d', 'en', false);
    expect(enHtml).toContain('Overdue aging buckets');
    expect(enHtml).toContain('Grouped by oldest overdue invoice');
    expect(enHtml).not.toContain('First 200 priority customers only');
    expect(enHtml).toContain('1-30 days');
    expect(enHtml).toContain('31-60 days');
    expect(enHtml).toContain('61-90 days');
    expect(enHtml).toContain('90+ days');
    expect(enHtml).toContain('4 overdue customers');
    expect(enHtml).not.toContain('Ask Ly');
  });

  it('renders CadenceAdvisorCard with 3 stages, AI-off deterministic support, 44px touch targets, VN/Global parity, viewer read-only, and zero coworker chat buttons (#13047)', () => {
    client.current.clear();
    client.current.setQueryData(['ai', 'meter'], { aiOn: false, state: 'ok', resetAt: null, percent: null });
    const summary: CadenceSummary = {
      upcoming_3d: {
        stage: 'upcoming_3d',
        count: 1,
        total: '1000000',
        partyIds: ['0195a1b2-c3d4-7000-8000-000000000501'],
        recurringCount: 1,
        readySnippetCount: 1,
      },
      overdue_7d: {
        stage: 'overdue_7d',
        count: 2,
        total: '3500000',
        partyIds: ['0195a1b2-c3d4-7000-8000-000000000502', '0195a1b2-c3d4-7000-8000-000000000503'],
        recurringCount: 0,
        readySnippetCount: 1,
      },
      overdue_30d: {
        stage: 'overdue_30d',
        count: 1,
        total: '5000000',
        partyIds: ['0195a1b2-c3d4-7000-8000-000000000504'],
        recurringCount: 1,
        readySnippetCount: 0,
      },
      totalCount: 4,
      totalAmount: '9500000',
    };

    const renderCadence = (opts: { locale: 'vi' | 'en'; canSend: boolean; isGlobal?: boolean }) => {
      setActiveLocale(opts.locale);
      try {
        return renderToStaticMarkup(
          <QueryClientProvider client={client.current}>
            <I18nProvider>
              <CadenceAdvisorCard
                summary={summary}
                currency={opts.isGlobal ? 'USD' : 'VND'}
                canSend={opts.canSend}
                isGlobal={opts.isGlobal}
                onPrepareProposal={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      } finally {
        setActiveLocale('vi');
      }
    };

    const viHtml = renderCadence({ locale: 'vi', canSend: true });
    expect(viHtml).toContain('data-testid="reminder-cadence-advisor"');
    expect(viHtml).toContain('data-testid="reminder-cadence-stage-upcoming_3d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-stage-overdue_7d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-stage-overdue_30d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-prepare-upcoming_3d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-prepare-overdue_7d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-prepare-overdue_30d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-recurring-upcoming_3d"');
    expect(viHtml).toContain('data-testid="reminder-cadence-snippet-upcoming_3d"');
    expect(viHtml).toContain('Chuẩn bị đề xuất nhắc nợ');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('tabular-nums');
    expect(viHtml).not.toContain('Hỏi Ly');

    // Global orgs hide VN-only Tingee snippet badges while preserving recurring template badges and prepare buttons.
    const globalHtml = renderCadence({ locale: 'en', canSend: true, isGlobal: true });
    expect(globalHtml).toContain('Prepare reminder proposal');
    expect(globalHtml).toContain('data-testid="reminder-cadence-recurring-upcoming_3d"');
    expect(globalHtml).not.toContain('data-testid="reminder-cadence-snippet-upcoming_3d"');
    expect(globalHtml).not.toContain('Ask Ly');

    // Viewer mode renders stage metrics without any prepare/send button.
    const viewerHtml = renderCadence({ locale: 'en', canSend: false });
    expect(viewerHtml).toContain('data-testid="reminder-cadence-advisor"');
    expect(viewerHtml).not.toContain('data-testid="reminder-cadence-prepare-upcoming_3d"');
    expect(viewerHtml).not.toContain('<button');

    // 1:1 EN/VI cadence key parity with zero em/en dashes.
    expect(Object.keys(viMessages.paymentReminders.cadence).sort()).toEqual(Object.keys(en.paymentReminders.cadence).sort());
    expect(Object.keys(viMessages.paymentReminders.cadence.stages).sort()).toEqual(Object.keys(en.paymentReminders.cadence.stages).sort());
    const flatValues = [
      ...Object.values(viMessages.paymentReminders.cadence).flatMap((v) => (typeof v === 'string' ? [v] : [])),
      ...Object.values(en.paymentReminders.cadence).flatMap((v) => (typeof v === 'string' ? [v] : [])),
      ...Object.values(viMessages.paymentReminders.cadence.stages).flatMap((s) => Object.values(s)),
      ...Object.values(en.paymentReminders.cadence.stages).flatMap((s) => Object.values(s)),
    ];
    for (const text of flatValues) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
