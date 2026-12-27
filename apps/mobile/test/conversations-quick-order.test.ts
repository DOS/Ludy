// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Quick Order-in-Chat with VietQR: exact BigInt math, validation, RPC orchestration, summary formatting, and AI-off parity (issue #13112, Wave J5).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { CLOUD_API_ORIGIN, CLOUD_APP_ORIGIN } from '../src/config.ts';
import { createTranslator } from '../src/i18n.ts';
import {
  createQuickOrderWithVietQr,
  loadQuickOrderCatalog,
} from '../src/screens/conversations/actions.ts';
import {
  QUICK_ORDER_MESSAGES_EN,
  QUICK_ORDER_MESSAGES_VI,
} from '../src/screens/conversations/i18n-quick-order.ts';
import {
  adjustQuickOrderQuantity,
  buildPublicOrderUrl,
  computeQuickOrderLineAmounts,
  computeQuickOrderTotals,
  formatQuickOrderVietQrSummary,
  mergeQuickOrderCatalog,
  parseVatRateScaled,
  validateQuickOrderDraft,
  type QuickOrderCreatedSummary,
  type QuickOrderDraftLine,
} from '../src/screens/conversations/quick-order-model.ts';
import { counterCrypto, SERVER } from './helpers.ts';

const CONV_ID = '00000000-0000-4000-8000-000000000401';
const ORDER_ID = '00000000-0000-4000-8000-000000000402';
const PRESET_ID = '00000000-0000-4000-8000-000000000403';
const STOCK_ID = '00000000-0000-4000-8000-000000000404';

function makeLine(overrides: Partial<QuickOrderDraftLine> = {}): QuickOrderDraftLine {
  return {
    localId: 'line-1',
    description: 'Cà phê hạt Arabica 1kg',
    unit: 'gói',
    quantity: '2',
    unitPrice: '250000',
    vatRate: '8%',
    ...overrides,
  };
}

describe('Quick Order exact BigInt decimal math & validation', () => {
  it('computes exact line amounts, discounts, VAT, and totals without float drift', () => {
    expect(parseVatRateScaled('10%')).toBe(1000n);
    expect(parseVatRateScaled('8%')).toBe(800n);
    expect(parseVatRateScaled('KCT')).toBe(0n);
    expect(parseVatRateScaled('KKKNT')).toBe(0n);
    expect(parseVatRateScaled('KHAC:5.26%')).toBe(526n);

    // KHAC custom rate parity with @ludy/l10n-vn: 100,000 VND @ KHAC:5.26% = 5,260 VND VAT
    expect(
      computeQuickOrderLineAmounts(
        makeLine({ quantity: '1', unitPrice: '100000', vatRate: 'KHAC:5.26%' }),
        'VND',
      ),
    ).toEqual({
      amount: '100000',
      vatAmount: '5260',
    });

    // 2 x 250,000 = 500,000; 8% VAT = 40,000; total = 540,000 VND
    expect(computeQuickOrderLineAmounts(makeLine(), 'VND')).toEqual({
      amount: '500000',
      vatAmount: '40000',
    });

    // Half-up rounding in VND: 3 x 33333 = 99999; 10% VAT = 9999.9 -> 10000 VND
    expect(
      computeQuickOrderLineAmounts(
        makeLine({ quantity: '3', unitPrice: '33333', vatRate: '10%' }),
        'VND',
      ),
    ).toEqual({
      amount: '99999',
      vatAmount: '10000',
    });

    // Discount + USD 2-decimal precision without float drift (0.1 + 0.2 style check)
    const usdTotals = computeQuickOrderTotals(
      [
        makeLine({ quantity: '1', unitPrice: '100.10', discountPercent: '10', vatRate: '10%' }),
        makeLine({ quantity: '2', unitPrice: '0.10', vatRate: 'KCT' }),
      ],
      'USD',
    );
    expect(usdTotals).toEqual({
      subtotal: '90.29',
      vatAmount: '9.01',
      total: '99.30',
    });

    // Huge VND totals beyond Number.MAX_SAFE_INTEGER stay exact
    const huge = computeQuickOrderTotals(
      [makeLine({ quantity: '1', unitPrice: '9007199254740995', vatRate: '0%' })],
      'VND',
    );
    expect(huge.total).toBe('9007199254740995');

    // 3-decimal ISO currency (KWD) preserves 3 minor digits
    const kwdTotals = computeQuickOrderTotals(
      [makeLine({ quantity: '1', unitPrice: '12.345', vatRate: '0%' })],
      'KWD',
    );
    expect(kwdTotals).toEqual({ subtotal: '12.345', vatAmount: '0.000', total: '12.345' });
  });

  it('steps quantities cleanly with exact decimal floor at 1 and validates drafts strictly', () => {
    expect(adjustQuickOrderQuantity('1', 1)).toBe('2');
    expect(adjustQuickOrderQuantity('1', -1)).toBe('1');
    expect(adjustQuickOrderQuantity('2.5', 1)).toBe('3.5');
    expect(adjustQuickOrderQuantity('2.5', -1)).toBe('1.5');
    expect(adjustQuickOrderQuantity('0.5', -1)).toBe('1');

    expect(validateQuickOrderDraft({ lines: [] })).toEqual({ ok: false, code: 'no-lines' });
    expect(validateQuickOrderDraft({ lines: [makeLine({ quantity: '0' })] })).toEqual({
      ok: false,
      code: 'invalid-line',
    });
    expect(validateQuickOrderDraft({ lines: [makeLine({ unitPrice: '-10' })] })).toEqual({
      ok: false,
      code: 'invalid-line',
    });
    expect(validateQuickOrderDraft({ lines: [makeLine()], buyerName: 'Bad\u0000Name' })).toEqual({
      ok: false,
      code: 'invalid-char',
    });
    expect(validateQuickOrderDraft({ lines: [makeLine()] })).toEqual({ ok: true });
  });

  it('formats VietQR order summary cleanly in VI and EN (with bankNote fallback and Cloud split-origin link)', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const summary: QuickOrderCreatedSummary = {
      order: {
        id: ORDER_ID,
        number: 'DH-2026-0042',
        currency: 'VND',
        subtotal: '500000',
        vatAmount: '40000',
        total: '540000',
        paymentCode: 'LDYDH12345678',
        lines: [
          {
            lineNo: 1,
            kind: 'item',
            description: 'Cà phê hạt Arabica 1kg',
            unit: 'gói',
            quantity: '2',
            unitPrice: '250000',
            discountPercent: '0',
            vatRate: '8%',
            amount: '500000',
            vatAmount: '40000',
            stockItemId: null,
          },
        ],
      } as unknown as QuickOrderCreatedSummary['order'],
      paymentInfo: {
        orderId: ORDER_ID,
        orderNumber: 'DH-2026-0042',
        currency: 'VND',
        total: '540000',
        amountDue: '540000',
        paymentCode: 'LDYDH12345678',
        paymentStatus: 'unpaid',
        bankNote: null,
        vietQr: {
          status: 'pending',
          transferCode: 'LDYDH12345678',
          amount: '540000',
          currency: 'VND',
          bankCode: 'VCB',
          accountNumber: '0123456789',
          qrData: '000201...',
          paidAt: null,
        },
        paymentCollection: null,
        links: [],
      } as unknown as QuickOrderCreatedSummary['paymentInfo'],
      orderLink: {
        linkId: 'link-1',
        orderId: ORDER_ID,
        token: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345',
        expiresAt: '2027-03-01T00:00:00Z',
        path: '/-/order#ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345',
        paymentCode: 'LDYDH12345678',
      },
    };

    const viText = formatQuickOrderVietQrSummary(summary, {
      locale: 'vi',
      t: tVi,
      serverUrl: CLOUD_API_ORIGIN,
    });
    expect(viText).toContain('DH-2026-0042');
    expect(viText).toContain('2 gói x Cà phê hạt Arabica 1kg');
    expect(viText).toContain('540.000 ₫');
    expect(viText).toContain('VCB');
    expect(viText).toContain('0123456789');
    expect(viText).toContain('LDYDH12345678');
    expect(viText).toContain(`${CLOUD_APP_ORIGIN}/-/order#ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345`);
    expect(viText).not.toContain('#ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345#');

    const enText = formatQuickOrderVietQrSummary(
      {
        ...summary,
        paymentInfo: {
          ...summary.paymentInfo!,
          vietQr: null,
          bankNote: 'ACB 99887766 - CONG TY ABC',
        },
        orderLink: null,
      },
      { locale: 'en', t: tEn, serverUrl: SERVER },
    );
    expect(enText).toContain('Order Confirmation #DH-2026-0042');
    expect(enText).toContain('540,000 ₫');
    expect(enText).toContain('ACB 99887766 - CONG TY ABC');

    expect(buildPublicOrderUrl(SERVER, { path: '//evil.example', token: 'validtoken1234' })).toBeNull();
    expect(buildPublicOrderUrl(SERVER, { path: '/-/order', token: 'bad token!' })).toBeNull();
    expect(
      buildPublicOrderUrl(SERVER, {
        path: '/-/order#validtoken1234#extra',
        token: 'validtoken1234',
      }),
    ).toBeNull();
  });
});

describe('Quick Order RPC actions, Finance-off graceful fallback, and i18n/UX checks', () => {
  it('merges presets and stock catalog gracefully, honoring org quote setting defaultVat and global pack fallback', async () => {
    const client = {
      org: {
        get: vi.fn(async () => ({ baseCurrency: 'VND', localizationPack: 'vn' })),
      },
      crm: {
        quotes: {
          setting: vi.fn(async () => ({ defaultVat: '8%' })),
          presets: {
            list: vi.fn(async () => [
              {
                id: PRESET_ID,
                name: 'Gói bảo trì tháng',
                description: 'Bảo trì định kỳ',
                unit: 'tháng',
                unitPrice: '1500000',
                vatRate: '10%',
                reorderCycleDays: 30,
                active: true,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ]),
          },
          stockCatalog: vi.fn(async () => {
            throw Object.assign(new Error('Finance module off'), { code: 'MODULE_OFF', status: 403 });
          }),
        },
      },
    } as unknown as LudyClient;

    const res = await loadQuickOrderCatalog({ client, isOffline: false }, { search: 'bảo trì' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.financeEnabled).toBe(false);
      expect(res.value.currencyResolved).toBe(true);
      expect(res.value.defaultVat).toBe('8%');
      expect(res.value.entries).toHaveLength(1);
      expect(res.value.entries[0]?.quotePresetId).toBe(PRESET_ID);
    }

    const globalClient = {
      org: {
        get: vi.fn(async () => ({ baseCurrency: 'USD', localizationPack: 'global' })),
      },
      crm: {
        quotes: {
          presets: { list: vi.fn(async () => []) },
          stockCatalog: vi.fn(async () => ({
            financeEnabled: true,
            orgBaseCurrency: 'USD',
            items: [
              {
                id: STOCK_ID,
                sku: 'SKU-GLB',
                name: 'Global Service',
                unit: 'ea',
                onHand: '5',
                lastSoldPrice: '100.00',
                currency: 'USD',
                provisional: true,
              },
            ],
          })),
        },
      },
    } as unknown as LudyClient;

    const globalRes = await loadQuickOrderCatalog({ client: globalClient, isOffline: false });
    expect(globalRes.ok).toBe(true);
    if (globalRes.ok) {
      expect(globalRes.value.defaultVat).toBe('0%');
      expect(globalRes.value.entries[0]?.vatRate).toBe('0%');
    }

    const merged = mergeQuickOrderCatalog(
      [],
      [
        {
          id: STOCK_ID,
          sku: 'SKU-01',
          name: 'Cà phê hạt',
          unit: 'gói',
          onHand: '42',
          lastSoldPrice: '250000',
          currency: 'VND',
          provisional: true,
        },
        {
          id: '00000000-0000-4000-8000-000000000405',
          sku: 'SKU-USD',
          name: 'Máy pha nhập khẩu',
          unit: 'máy',
          onHand: '3',
          lastSoldPrice: '100',
          currency: 'USD',
          provisional: true,
        },
        {
          id: '00000000-0000-4000-8000-000000000406',
          sku: 'SKU-NONE',
          name: 'Hàng mới chưa bán',
          unit: 'cái',
          onHand: '10',
          lastSoldPrice: null,
          currency: null,
          provisional: true,
        },
      ],
      '10%',
      'VND',
    );
    expect(merged[0]).toMatchObject({
      source: 'stock',
      sku: 'SKU-01',
      onHand: '42',
      unitPrice: '250000',
      stockItemId: STOCK_ID,
    });
    // Cross-currency USD item in VND org must NEVER copy '100' as 100 VND
    expect(merged[1]?.unitPrice).toBeNull();
    // Unpriced stock item must NEVER fabricate '0'
    expect(merged[2]?.unitPrice).toBeNull();
  });

  it('creates direct order with idempotencyKey and fetches VietQR paymentInfo + public link (works with AI off)', async () => {
    const createDirect = vi.fn(async () => ({
      id: ORDER_ID,
      number: 'DH-2026-0099',
      currency: 'VND',
      subtotal: '500000',
      vatAmount: '40000',
      total: '540000',
      lines: [],
    }));
    const paymentInfo = vi.fn(async () => ({
      orderId: ORDER_ID,
      orderNumber: 'DH-2026-0099',
      currency: 'VND',
      total: '540000',
      paymentCode: 'LDYDH88887777',
      paymentStatus: 'unpaid',
      bankNote: null,
      vietQr: null,
      paymentCollection: null,
      links: [],
    }));
    const createLink = vi.fn(async () => ({
      linkId: 'link-99',
      orderId: ORDER_ID,
      token: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345',
      expiresAt: '2027-03-01T00:00:00Z',
      path: '/-/order',
      paymentCode: 'LDYDH88887777',
    }));

    const client = {
      crm: {
        salesOrders: { createDirect, paymentInfo, createLink },
      },
    } as unknown as LudyClient;

    // Viewer & offline blocked
    expect(
      await createQuickOrderWithVietQr(
        { client, crypto: counterCrypto(), isOffline: false },
        { conversationId: CONV_ID, lines: [makeLine()], role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await createQuickOrderWithVietQr(
        { client, crypto: counterCrypto(), isOffline: true },
        { conversationId: CONV_ID, lines: [makeLine()], role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    const res = await createQuickOrderWithVietQr(
      { client, crypto: counterCrypto(), isOffline: false },
      {
        conversationId: CONV_ID,
        buyerName: 'Thu Hà',
        buyerPhone: '0909123456',
        lines: [makeLine()],
        role: 'member',
      },
    );

    expect(res.ok).toBe(true);
    expect(createDirect).toHaveBeenCalledTimes(1);
    const callArg = (createDirect.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(callArg.conversationId).toBe(CONV_ID);
    expect(callArg.acceptedVia).toBe('chat');
    expect(typeof callArg.idempotencyKey).toBe('string');
    expect(paymentInfo).toHaveBeenCalledWith({ orderId: ORDER_ID });
    expect(createLink).toHaveBeenCalledWith({ orderId: ORDER_ID });
  });

  it('maintains VI/EN i18n parity, zero em/en dashes, and zero Dy/Uy chatbot strings', () => {
    expect(Object.keys(QUICK_ORDER_MESSAGES_EN).sort()).toEqual(
      Object.keys(QUICK_ORDER_MESSAGES_VI).sort(),
    );
    for (const value of [
      ...Object.values(QUICK_ORDER_MESSAGES_VI),
      ...Object.values(QUICK_ORDER_MESSAGES_EN),
    ]) {
      expect(value).not.toMatch(/[\u2014\u2013]/);
      expect(value).not.toMatch(/Hỏi Dy|Hỏi Uy|Ask Dy|Ask Uy/i);
    }

    const mobileRoot = join(import.meta.dirname, '..');
    const sheetSrc = readFileSync(
      join(mobileRoot, 'src', 'screens', 'conversations', 'QuickOrderSheet.tsx'),
      'utf8',
    );
    expect(sheetSrc).toContain('minHeight: 48');
    expect(sheetSrc).toContain('SafeAreaView');
    expect(sheetSrc).toContain('sessionTokenRef');
    expect(sheetSrc).toContain('orgConfigReady');
    expect(sheetSrc).toContain('catalogReloadTick');
    expect(sheetSrc).toContain('conversations.quickOrder.error.currencyUnavailable');
    expect(sheetSrc).toContain('if (submitting || !orgConfigReady) return;');
    expect(sheetSrc).toContain('if (!submitting) onClose();');
    expect(sheetSrc).not.toContain('replace(/[,\\s]/g');
    expect(sheetSrc).not.toMatch(/Hỏi Dy|Hỏi Uy|Ask Dy|Ask Uy/i);
  });
});
