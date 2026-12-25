// SPDX-License-Identifier: AGPL-3.0-only
// Static and i18n integrity tests for Wave H5 (#12631): Sales Order Returns, Exchanges & Warranty Claims.
// - Verifies EN/VI i18n key parity across orderReturns, orderDocument.returns, customerPortal.returns,
//   nav.orderReturns, wake readFaults, quote/direct-order warranty fields, and all 8 new kernel error codes.
// - Verifies zero em dashes / en dashes in UI copy and source files.
// - Verifies Vy-only conversational boundary (zero "Hỏi Dy" / "Ask Dy" chat UI on new screens) and PHONE_TARGET usage.
// - Verifies route & chunk-manifest registration under CRM.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { LOCALE_CHUNK_SPECS } from '../src/i18n/chunk-manifest.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [prefix];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const vals: string[] = [];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    vals.push(...collectLeafValues(v));
  }
  return vals;
}

describe('Wave H5 Order Returns, Exchanges & Warranty UI & i18n (#12631)', () => {
  it('maintains exact EN/VI i18n parity with zero em/en dashes for all returns & warranty namespaces', () => {
    expect(collectLeafKeys(viMessages.orderReturns)).toEqual(collectLeafKeys(en.orderReturns));
    expect(collectLeafKeys(viMessages.orderDocument.returns)).toEqual(collectLeafKeys(en.orderDocument.returns));
    expect(collectLeafKeys(viMessages.customerPortal.returns)).toEqual(collectLeafKeys(en.customerPortal.returns));
    expect(viMessages.nav.orderReturns).toBeTruthy();
    expect(en.nav.orderReturns).toBeTruthy();
    expect(viMessages.conversations.wake.readFaults.crm_wake_order_return_claims).toBeTruthy();
    expect(en.conversations.wake.readFaults.crm_wake_order_return_claims).toBeTruthy();
    expect(viMessages.quotes.ordersWorkspace.returnsQueueButton).toBeTruthy();
    expect(en.quotes.ordersWorkspace.returnsQueueButton).toBeTruthy();
    expect(viMessages.quotes.editor.warrantyMonthsLabel).toBeTruthy();
    expect(en.quotes.editor.warrantyMonthsLabel).toBeTruthy();
    expect(viMessages.quotes.directOrder.lineWarrantyLabel).toBeTruthy();
    expect(en.quotes.directOrder.lineWarrantyLabel).toBeTruthy();

    const newErrorCodes = [
      'CLAIM_QUANTITY_EXCEEDS_DELIVERED',
      'WARRANTY_NOT_CONFIGURED',
      'ORDER_RETURN_CLAIM_ALREADY_OPEN',
      'ORDER_RETURN_CLAIM_NOT_FOUND',
      'ORDER_RETURN_CLAIM_CLOSED',
      'ORDER_RETURN_CLAIM_NOT_APPROVED_FOR_REPLACEMENT',
      'REPLACEMENT_ORDER_ALREADY_CREATED',
      'PARTY_MERGED',
    ] as const;
    for (const code of newErrorCodes) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }

    const allCopy = [
      ...collectLeafValues(viMessages.orderReturns),
      ...collectLeafValues(en.orderReturns),
      ...collectLeafValues(viMessages.orderDocument.returns),
      ...collectLeafValues(en.orderDocument.returns),
      ...collectLeafValues(viMessages.customerPortal.returns),
      ...collectLeafValues(en.customerPortal.returns),
    ];
    for (const text of allCopy) {
      expect(text).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('registers the orderReturns route, CRM screen, and i18n chunk cleanly', () => {
    expect(MODULE_SCREENS.crm.routes.some((r) => r.path === 'orders/returns' && r.find === 'orderReturns')).toBe(true);
    expect(LOCALE_CHUNK_SPECS.crm.namespaces).toContain('orderReturns');

    const routerSrc = readFileSync(`${SRC_DIR}/router.tsx`, 'utf8');
    expect(routerSrc).toContain("path: 'orders/returns'");
    expect(routerSrc).toContain('orderReturnsRoute');
  });

  it('preserves Vy-only chat boundary (zero Hoi Dy / Ask Dy buttons), PHONE_TARGET touch targets, and zero em dashes in route sources', () => {
    const files = [
      `${SRC_DIR}/routes/order-returns.tsx`,
      `${SRC_DIR}/routes/order-document.tsx`,
      `${SRC_DIR}/routes/customer-portal.tsx`,
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/Hỏi\s+Dy|Ask\s+Dy|Chat\s+with\s+Dy|Nhắn\s+Dy/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
    }

    const returnsSrc = readFileSync(`${SRC_DIR}/routes/order-returns.tsx`, 'utf8');
    expect(returnsSrc).toContain('PHONE_TARGET');
    expect(returnsSrc).toContain('ProposalSurface');
  });
});
