// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for confirming a supplier's new bank account on a held payment (#7287): the button only for a held, unconfirmed
// payment, the "confirmed" line with its channel, and the wiring of the form (three channels, R3 step-up, evidence-only text).
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPLIER_PAYMENT_CHANNELS } from '@ludy/kernel-contract';
import type { SupplierPayment } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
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
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    apiFetch: () => Promise.reject(new Error('not used')),
  };
});

const { PaymentConfirm } = await import('../src/components/supplier-payment-confirm.tsx');

function payment(over: Partial<SupplierPayment> = {}): SupplierPayment {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    partyId: '01900000-0000-7000-8000-000000000002',
    purchaseDocumentId: '01900000-0000-7000-8000-000000000003',
    amount: '1500000.00',
    currency: 'VND',
    status: 'approved',
    bankName: 'Vietcombank',
    last4: '1234',
    approvedAt: '2026-12-08T01:00:00.000Z',
    payableAfter: '2026-12-09T01:00:00.000Z',
    holdReason: 'new_account',
    confirmedAt: null,
    confirmedChannel: null,
    staleAt: null,
    cancelledAt: null,
    paidAt: null,
    exportedAt: null,
    exportCount: 0,
    ...over,
  };
}

function render(p: SupplierPayment, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PaymentConfirm payment={p} name="Công ty An Phát" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('confirming a new bank account (#7287)', () => {
  beforeEach(() => state.qc.clear());

  it('shows the button on a held, unconfirmed payment, labelled with the supplier, in both languages', () => {
    const vi_ = render(payment());
    expect(vi_).toContain('data-testid="supplier-payment-confirm"');
    expect(vi_).toContain(`>${viMessages.vendors.payments.confirm}<`);
    expect(vi_).toContain('aria-label="Đã hỏi lại nhà cung cấp Công ty An Phát"');
    expect(render(payment(), 'en')).toContain(`>${en.vendors.payments.confirm}<`);
    // The form is opened by the button, so the static markup holds the button and not the form.
    expect(vi_).not.toContain('data-testid="supplier-payment-confirm-form"');
  });

  it('has no button on a payment with no hold', () => {
    expect(render(payment({ holdReason: null, payableAfter: null }))).toBe('');
  });

  it('shows who-less evidence, the channel and the time, and no button, once confirmed', () => {
    for (const channel of SUPPLIER_PAYMENT_CHANNELS) {
      const html = render(payment({ confirmedAt: '2026-12-08T03:00:00.000Z', confirmedChannel: channel }));
      expect(html).toContain('data-testid="supplier-payment-confirmed"');
      expect(html).toContain(viMessages.vendors.payments.confirmedVia[channel]);
      expect(html).toContain('Đã xác nhận với nhà cung cấp bằng cách');
      expect(html).not.toContain('data-testid="supplier-payment-confirm"');
    }
  });

  it('keeps both catalogs complete: three channels, the warning and the evidence-only line', () => {
    for (const m of [viMessages, en]) {
      expect(Object.keys(m.vendors.payments.confirmChannel).sort()).toEqual([...SUPPLIER_PAYMENT_CHANNELS].sort());
      expect(Object.keys(m.vendors.payments.confirmedVia).sort()).toEqual([...SUPPLIER_PAYMENT_CHANNELS].sort());
      for (const key of ['confirm', 'confirmOf', 'confirmHint', 'confirmChoice', 'confirmSave', 'confirmBack', 'confirmStepUp', 'confirmed'] as const) {
        expect(m.vendors.payments[key]).toBeTruthy();
      }
    }
    expect(viMessages.vendors.payments.confirmHint).toContain('không rút ngắn thời gian giữ 24 giờ');
    expect(viMessages.vendors.payments.confirmHint).toContain('thư báo đổi tài khoản');
    expect(en.vendors.payments.confirmHint).toContain('does not shorten the 24-hour hold');
  });

  it('wires the form to the R3 command with a step-up prompt, three radios and focus handling, and the panel shows it on every row', () => {
    const src = readFileSync(new URL('../src/components/supplier-payment-confirm.tsx', import.meta.url), 'utf8');
    expect(src).toContain('orpc.supplierPayment.confirmAccount.mutationOptions');
    expect(src).toMatch(/confirm\.mutate\(\{ paymentId: payment\.id, channel \}\)/);
    expect(src).toMatch(/<StepUpPrompt action=\{t\('confirmStepUp'\)\} onVerified=\{\(\) => confirm\.mutate/);
    expect(src).toContain('SUPPLIER_PAYMENT_CHANNELS.map');
    expect(src).toContain('type="radio"');
    expect(src).toContain('disabled={channel === null || stepUp}');
    expect(src).toContain('trigger.current?.focus()');
    // The prompt is a form of its own, so it must sit beside the confirm form and not inside it.
    expect(src.indexOf('</form>')).toBeLessThan(src.indexOf('<StepUpPrompt'));
    expect(src).toContain('disabled={confirm.isPending || stepUp}');
    expect(src).toContain('onSettled');
    const panel = readFileSync(new URL('../src/components/supplier-payments-panel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain('<PaymentConfirm payment={p}');
  });
});
