// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  EXPENSE_CLAIM_KIND,
  JOURNAL_VOUCHER_KIND,
  SUPPLIER_PAYMENT_KIND,
  VOUCHER_KIND,
} from '@ludy/kernel-contract';
import { evaluateProposalConfidence } from '@ludy/l10n-vn';
import { resolveProposalConfidenceCurrency } from '../src/queries.ts';

describe('resolveProposalConfidenceCurrency (#12750)', () => {
  it('uses org bookCurrency for domestic USD and VND purchase proposals', () => {
    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'USD',
        payloadCurrency: 'USD',
        hasConvertedForeign: false,
      }),
    ).toBe('USD');

    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'VND',
        payloadCurrency: 'VND',
        hasConvertedForeign: false,
      }),
    ).toBe('VND');
  });

  it('uses invoice currency for unconverted foreign invoices and org bookCurrency once converted via invoice.foreign', () => {
    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'VND',
        payloadCurrency: ' usd ',
        hasConvertedForeign: false,
      }),
    ).toBe('USD');

    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'VND',
        payloadCurrency: 'USD',
        hasConvertedForeign: true,
      }),
    ).toBe('VND');
  });

  it('uses payload currency for supplier payments and employee advance proposals, and org bookCurrency for voucher/journal/expense kinds', () => {
    for (const kind of [SUPPLIER_PAYMENT_KIND, ADVANCE_REQUEST_KIND, ADVANCE_REFUND_KIND]) {
      expect(
        resolveProposalConfidenceCurrency({
          kind,
          orgBookCurrency: 'VND',
          payloadCurrency: 'EUR',
        }),
        kind,
      ).toBe('EUR');
    }

    for (const kind of [VOUCHER_KIND, JOURNAL_VOUCHER_KIND, EXPENSE_CLAIM_KIND]) {
      expect(
        resolveProposalConfidenceCurrency({
          kind,
          orgBookCurrency: 'USD',
          payloadCurrency: 'VND',
        }),
        kind,
      ).toBe('USD');
    }
  });

  it('falls back safely when payload or org currency is empty, malformed, or a prototype key', () => {
    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'USD',
        payloadCurrency: '__proto__',
        hasConvertedForeign: false,
      }),
    ).toBe('USD');

    expect(
      resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: null,
        payloadCurrency: '',
        hasConvertedForeign: false,
      }),
    ).toBe('VND');
  });

  it('caps a 2,000 USD proposal below high while preserving 20,000,000 VND parity when wired into evaluateProposalConfidence', () => {
    const baseInput = {
      kind: 'finance.purchase',
      extractionMethod: 'einvoice_xml',
      signatureStatus: 'verified',
      ruleSources: [{ source: 'learned' as const, ruleId: 'rule-1', scope: 'vendor' as const, matchKind: 'description' as const }],
      learnedRuleIds: ['rule-1'],
      otherRuleLines: 0,
      extracted: true,
      requestedByAgent: false,
      requestedByMcp: false,
    };

    const usd2000 = evaluateProposalConfidence({
      ...baseInput,
      total: '2000',
      bookCurrency: resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'USD',
        payloadCurrency: 'USD',
        hasConvertedForeign: false,
      }),
    });
    expect(usd2000.tier).toBe('medium');
    expect(usd2000.score).toBe('0.79');
    expect(usd2000.reasons).toContain('high_value_amount');

    const vnd19m = evaluateProposalConfidence({
      ...baseInput,
      total: '19999999',
      bookCurrency: resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'VND',
        payloadCurrency: 'VND',
        hasConvertedForeign: false,
      }),
    });
    expect(vnd19m.tier).toBe('high');
    expect(vnd19m.reasons).not.toContain('high_value_amount');

    const vnd20m = evaluateProposalConfidence({
      ...baseInput,
      total: '20000000',
      bookCurrency: resolveProposalConfidenceCurrency({
        kind: 'finance.purchase',
        orgBookCurrency: 'VND',
        payloadCurrency: 'VND',
        hasConvertedForeign: false,
      }),
    });
    expect(vnd20m.tier).toBe('medium');
    expect(vnd20m.reasons).toContain('high_value_amount');
  });
});
