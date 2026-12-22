// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for minor-unit-aware CRM order amount formatting in WhatsApp templates and Zalo ZNS notices (#11701, #11194).
import { describe, expect, it } from 'vitest';
import { CURRENCY_MINOR_UNITS } from '@ludy/kernel-contract';
import { formatOrderAmountDisplay } from '../src/booking-zns.ts';
import { buildOrderZnsTemplateData } from '../src/order-zns.ts';
import { buildWhatsAppTemplateBodyParams } from '../src/whatsapp-templates.ts';

describe('formatOrderAmountDisplay', () => {
  it('formats 0-decimal currencies (VND, JPY, KRW) without trailing decimal places', () => {
    expect(formatOrderAmountDisplay('500000.00', 'VND')).toBe('500000 VND');
    expect(formatOrderAmountDisplay('1500000', 'VND')).toBe('1500000 VND');
    expect(formatOrderAmountDisplay('1500000.0000', null)).toBe('1500000 VND');
    expect(formatOrderAmountDisplay('1500000', undefined)).toBe('1500000 VND');
    expect(formatOrderAmountDisplay('1500000', '  vnd  ')).toBe('1500000 VND');
    expect(formatOrderAmountDisplay('12500.00', 'JPY')).toBe('12500 JPY');
    expect(formatOrderAmountDisplay('99000', 'KRW')).toBe('99000 KRW');
  });

  it('formats 2-decimal currencies (USD, EUR) with 2 minor units', () => {
    expect(formatOrderAmountDisplay('1250.5', 'USD')).toBe('1250.50 USD');
    expect(formatOrderAmountDisplay('1250.50', 'USD')).toBe('1250.50 USD');
    expect(formatOrderAmountDisplay('99', 'EUR')).toBe('99.00 EUR');
    expect(formatOrderAmountDisplay('1250.555', 'USD')).toBe('1250.56 USD');
  });

  it('preserves 3 minor units for 3-decimal currencies (KWD, BHD, OMR, JOD, TND) without truncating to 2', () => {
    expect(formatOrderAmountDisplay('1.234', 'KWD')).toBe('1.234 KWD');
    expect(formatOrderAmountDisplay('1.2', 'KWD')).toBe('1.200 KWD');
    expect(formatOrderAmountDisplay('125.5000', 'BHD')).toBe('125.500 BHD');
    expect(formatOrderAmountDisplay('1.234', 'OMR')).toBe('1.234 OMR');
    expect(formatOrderAmountDisplay('1.234', 'JOD')).toBe('1.234 JOD');
    expect(formatOrderAmountDisplay('1.234', 'TND')).toBe('1.234 TND');
  });

  it('preserves 4 minor units for CLF without truncating to 2', () => {
    expect(formatOrderAmountDisplay('1.2345', 'CLF')).toBe('1.2345 CLF');
    expect(formatOrderAmountDisplay('1.2', 'CLF')).toBe('1.2000 CLF');
    expect(formatOrderAmountDisplay('0', 'CLF')).toBe('0.0000 CLF');
  });

  it('matches CURRENCY_MINOR_UNITS for every supported currency and avoids -0 or prototype collisions', () => {
    for (const [code, minorUnits] of Object.entries(CURRENCY_MINOR_UNITS)) {
      const formatted = formatOrderAmountDisplay('10', code);
      const [numPart, unitPart] = formatted.split(' ');
      expect(unitPart).toBe(code);
      const fraction = numPart?.split('.')[1] ?? '';
      expect(fraction.length, code).toBe(minorUnits);
    }
    expect(formatOrderAmountDisplay('-0.0001', 'VND')).toBe('0 VND');
    expect(formatOrderAmountDisplay('-0.0001', 'USD')).toBe('0.00 USD');
    expect(formatOrderAmountDisplay('12.34', 'constructor')).toBe('12.34 CONSTRUCTOR');
  });
});

describe('WhatsApp and ZNS order notification amount rendering (#11701)', () => {
  const cases = [
    { raw: '1500000.00', currency: 'VND', expected: '1500000 VND' },
    { raw: '1250.5', currency: 'USD', expected: '1250.50 USD' },
    { raw: '1.234', currency: 'KWD', expected: '1.234 KWD' },
    { raw: '1.2345', currency: 'CLF', expected: '1.2345 CLF' },
  ] as const;

  it.each(cases)('formats $currency order_total as $expected in WhatsApp template params', ({ raw, currency, expected }) => {
    const params = buildWhatsAppTemplateBodyParams({
      noticeType: 'order_confirmation',
      paramMap: { '1': 'customer_name', '2': 'order_number', '3': 'order_total', '4': 'order_date' },
      customerName: 'Acme Buyer',
      businessName: 'Ludy Shop',
      orderNumber: 'DH-2026-0100',
      orderTotal: raw,
      orderCurrency: currency,
      orderDate: '2026-12-22',
    });
    expect(params).toEqual(['Acme Buyer', 'DH-2026-0100', expected, '2026-12-22']);
  });

  it('formats payment_receipt VND payment_amount consistently with 0-decimal VND order_total', () => {
    const params = buildWhatsAppTemplateBodyParams({
      noticeType: 'payment_receipt',
      paramMap: { '1': 'customer_name', '2': 'business_name', '3': 'payment_amount', '4': 'order_total', '5': 'receipt_reference' },
      customerName: 'Acme Buyer',
      businessName: 'Ludy Shop',
      orderNumber: 'DH-2026-0100',
      orderTotal: '500000.00',
      orderCurrency: 'VND',
      receiptAmountVnd: '500000.00',
      receiptDate: '22/12/2026',
    });
    expect(params).toEqual(['Acme Buyer', 'Ludy Shop', '500000 VND', '500000 VND', 'DH-2026-0100']);
  });

  it.each(cases)('formats $currency order_total as $expected in Zalo ZNS templateData', ({ raw, currency, expected }) => {
    const data = buildOrderZnsTemplateData({
      paramMap: { order_code: 'order_number', total: 'order_total', shop: 'business_name' },
      orderNumber: 'DH-2026-0100',
      customerName: 'Acme Buyer',
      orderTotal: raw,
      orderCurrency: currency,
      orderDate: '2026-12-22',
      businessName: 'Ludy Shop',
    });
    expect(data).toEqual({
      order_code: 'DH-2026-0100',
      total: expected,
      shop: 'Ludy Shop',
    });
  });
});
