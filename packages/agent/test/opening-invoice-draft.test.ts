// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for AI-drafted opening invoice breakdown (#6907, Refs #6898):
// tainted JSON parsing, deterministic decimal.js + opening-invoice validation, and graceful AI-off / budget-exceeded / malformed responses.
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  draftOpeningInvoicesFromStatement,
  normalizeBookCurrencyAmount,
  normalizeLocalDate,
  normalizeWholeVndAmount,
  openingInvoiceDraftInstructions,
  openingInvoiceDraftPrompt,
  parseOpeningInvoiceDraftJson,
  validateOpeningInvoiceDraftCandidates,
} from '../src/index.ts';

describe('opening-invoice-draft tainted JSON parsing', () => {
  it('parses strict JSON object with rows and strips markdown fences', () => {
    const raw = '```json\n{"rows":[{"invoiceNumber":"HD001","issueDate":"2022-11-15","dueDate":"2022-12-15","amount":"500000"}]}\n```';
    const parsed = parseOpeningInvoiceDraftJson(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.candidates).toEqual([
      { invoiceNumber: 'HD001', issueDate: '2022-11-15', dueDate: '2022-12-15', amount: '500000' },
    ]);
  });

  it('accepts a top-level array and snake_case field aliases', () => {
    const raw = JSON.stringify([
      { invoice_number: 'INV-02', issue_date: '01/12/2022', due_date: null, amount: 250000 },
    ]);
    const parsed = parseOpeningInvoiceDraftJson(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.candidates).toEqual([
      { invoiceNumber: 'INV-02', issueDate: '01/12/2022', dueDate: null, amount: '250000' },
    ]);
  });

  it('returns ok:false on malformed JSON or non-array payloads without throwing', () => {
    expect(parseOpeningInvoiceDraftJson('not json at all')).toEqual({ ok: false, candidates: [] });
    expect(parseOpeningInvoiceDraftJson('{"rows":"not-an-array"}')).toEqual({ ok: false, candidates: [] });
    expect(parseOpeningInvoiceDraftJson('')).toEqual({ ok: false, candidates: [] });
  });
});

describe('opening-invoice-draft normalization and deterministic validation', () => {
  it('normalizes Vietnamese dates and grouped VND amounts cleanly', () => {
    expect(normalizeLocalDate('15/11/2022')).toBe('2022-11-15');
    expect(normalizeLocalDate('5-1-2022')).toBe('2022-01-05');
    expect(normalizeLocalDate('2022-02-30')).toBeNull();
    expect(normalizeWholeVndAmount('1,500,000')).toBe('1500000');
    expect(normalizeWholeVndAmount('1.500.000 VNĐ')).toBe('1500000');
    expect(normalizeWholeVndAmount('500000.00')).toBe('500000');
    expect(normalizeWholeVndAmount('500000.50')).toBeNull();
    expect(normalizeWholeVndAmount('-1000')).toBeNull();
    expect(normalizeWholeVndAmount('0')).toBeNull();
  });

  it('drops invalid rows, dates after openingDate, and duplicate invoice numbers while flagging sum_exceeds_line', () => {
    const result = validateOpeningInvoiceDraftCandidates(
      [
        // Valid row 1 (Vietnamese date + grouped amount)
        { invoiceNumber: 'HD001', issueDate: '15/11/2022', dueDate: '15/12/2022', amount: '600,000' },
        // Duplicate invoice number (case-insensitive)
        { invoiceNumber: 'hd001', issueDate: '2022-11-20', dueDate: null, amount: '100000' },
        // Issue date after openingDate (2022-12-31)
        { invoiceNumber: 'HD002', issueDate: '2023-01-05', dueDate: '2023-02-05', amount: '200000' },
        // Invalid dueDate before issueDate
        { invoiceNumber: 'HD003', issueDate: '2022-12-10', dueDate: '2022-12-01', amount: '150000' },
        // Invalid amount (fractional VND)
        { invoiceNumber: 'HD004', issueDate: '2022-12-01', dueDate: null, amount: '100000.25' },
        // Valid row 2 pushing sum over opening line (600,000 + 500,000 = 1,100,000 > 1,000,000)
        { invoiceNumber: 'HD005', issueDate: '2022-12-20', dueDate: null, amount: '500.000' },
      ],
      '2022-12-31',
      '1000000',
    );

    expect(result.draftRows).toEqual([
      { invoiceNumber: 'HD001', issueDate: '2022-11-15', dueDate: '2022-12-15', amount: '600000' },
      { invoiceNumber: 'HD005', issueDate: '2022-12-20', dueDate: null, amount: '500000' },
    ]);
    expect(result.draftTotal).toBe('1100000');
    expect(result.warnings.map((w) => w.code)).toEqual([
      'duplicate_invoice_number',
      'issue_date_after_opening',
      'invalid_row',
      'invalid_row',
      'sum_exceeds_line',
    ]);
  });

  it('supports decimal USD and 3-decimal KWD amounts and Global 2000 payable prompts (#12512)', () => {
    expect(normalizeBookCurrencyAmount('$1,250.50', 'USD')).toBe('1250.5');
    expect(normalizeBookCurrencyAmount('749.55 USD', 'USD')).toBe('749.55');
    expect(normalizeBookCurrencyAmount('1250.555', 'USD')).toBeNull();
    // Ambiguous lone dot+3-digits on 2-decimal currencies ("1.250" EUR / "5.000" USD) must be rejected, never divided by 1000.
    expect(normalizeBookCurrencyAmount('1.250', 'EUR')).toBeNull();
    expect(normalizeBookCurrencyAmount('5.000', 'USD')).toBeNull();
    // Mismatched currency labels must be rejected rather than silently stripped.
    expect(normalizeBookCurrencyAmount('100 USD', 'VND')).toBeNull();
    expect(normalizeBookCurrencyAmount('100 EUR', 'USD')).toBeNull();
    expect(normalizeBookCurrencyAmount('$100', 'EUR')).toBeNull();
    expect(normalizeBookCurrencyAmount('0,50', 'USD')).toBe('0.5');
    // For 3-decimal KWD, "1.250" is 1.250 KWD (never multiplied by 1000 into 1250), and ambiguous "1,250" is rejected.
    expect(normalizeBookCurrencyAmount('1.250', 'KWD')).toBe('1.25');
    expect(normalizeBookCurrencyAmount('1.255 KWD', 'KWD')).toBe('1.255');
    expect(normalizeBookCurrencyAmount('1,250', 'KWD')).toBeNull();
    expect(normalizeBookCurrencyAmount('1,250.125', 'KWD')).toBe('1250.125');

    const usdResult = validateOpeningInvoiceDraftCandidates(
      [
        { invoiceNumber: 'INV-US-1', issueDate: '2025-11-15', dueDate: '2025-12-15', amount: '$1,250.50' },
        { invoiceNumber: 'INV-US-2', issueDate: '2025-12-01', dueDate: null, amount: '750.25' },
        { invoiceNumber: 'INV-US-BAD', issueDate: '2025-12-02', dueDate: null, amount: '10.125' },
      ],
      '2025-12-31',
      '1500.50',
      'USD',
    );
    expect(usdResult.draftRows).toEqual([
      { invoiceNumber: 'INV-US-1', issueDate: '2025-11-15', dueDate: '2025-12-15', amount: '1250.5' },
      { invoiceNumber: 'INV-US-2', issueDate: '2025-12-01', dueDate: null, amount: '750.25' },
    ]);
    expect(usdResult.draftTotal).toBe('2000.75');
    expect(usdResult.warnings).toEqual([
      { code: 'invalid_row', rowIndex: 2, invoiceNumber: 'INV-US-BAD', detail: 'invalid_amount' },
      { code: 'sum_exceeds_line', detail: '2000.75/1500.5' },
    ]);

    const prompt2000 = openingInvoiceDraftPrompt({
      statementText: 'BILL-01 2025-12-01 2025-12-31 450.25',
      accountCode: '2000',
      partyName: 'Acme Supplier',
      openingDate: '2025-12-31',
      lineAmount: '450.25',
      bookCurrency: 'USD',
      side: 'payable',
    });
    expect(prompt2000).toContain('Account: 2000 (payable, supplier)');
    expect(prompt2000).toContain('Opening line amount (USD): 450.25');
    expect(prompt2000).not.toContain('131');
    expect(openingInvoiceDraftInstructions('USD')).toContain('decimal USD string');
  });
});

describe('draftOpeningInvoicesFromStatement', () => {
  const sampleRequest = {
    statementText: 'HD001 15/11/2022 15/12/2022 600000',
    accountCode: '131',
    partyName: 'Cong ty A',
    openingDate: '2022-12-31',
    lineAmount: '1000000',
  };

  it('returns aiStatus off cleanly when AI config is null', async () => {
    const out = await draftOpeningInvoicesFromStatement(sampleRequest, { config: null });
    expect(out).toEqual({ aiStatus: 'off', candidates: [] });
  });

  it('returns aiStatus budget_exceeded cleanly when meter throws AiBudgetExhaustedError', async () => {
    const out = await draftOpeningInvoicesFromStatement(sampleRequest, {
      generator: async () => {
        throw new AiBudgetExhaustedError('org', '2023-01-01T00:00:00Z');
      },
    });
    expect(out).toEqual({ aiStatus: 'budget_exceeded', candidates: [] });
  });

  it('returns aiStatus failed with parseError on malformed AI response', async () => {
    const out = await draftOpeningInvoicesFromStatement(sampleRequest, {
      generator: async () => ({ text: 'Sorry, I cannot parse this.' }),
    });
    expect(out).toEqual({ aiStatus: 'failed', candidates: [], parseError: true });
  });

  it('returns aiStatus ok with parsed candidates and reports token usage', async () => {
    let seenTokens = 0;
    const out = await draftOpeningInvoicesFromStatement(sampleRequest, {
      generator: async () => ({
        text: JSON.stringify({
          rows: [{ invoiceNumber: 'HD001', issueDate: '2022-11-15', dueDate: '2022-12-15', amount: '600000' }],
        }),
        usage: { inputTokens: 120, outputTokens: 45 },
      }),
      onUsage: (u) => {
        seenTokens = u.inputTokens + u.outputTokens;
      },
    });
    expect(out.aiStatus).toBe('ok');
    expect(out.candidates).toHaveLength(1);
    expect(seenTokens).toBe(165);
  });
});
