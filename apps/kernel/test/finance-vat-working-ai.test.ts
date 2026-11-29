// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words note beside the VAT worksheet on the API side (#5422), with a stand-in reader: only closed facts (booleans and enums derived by code) reach the model and never a name, tax
// code, invoice number or amount of the working, every AI state without usable text returns null text (the worksheet works identically), notes and refusals are kept by org, entity, language and facts, and a
// failure never quotes the working or the model's text in the log.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, VAT_WORKING_RATES, VAT_WORKING_WARNINGS, vatWorkingFactsText, type VatWorkingFacts, type VatWorkingNoteResult } from '@ludy/agent';
import { VAT_RATES, VAT_WARNINGS, type VatWorkingSource } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { VAT_WORKING_KEEP_MS, VAT_WORKING_REFUSED_KEEP_MS, explainVatWorking, vatWorkingAi, vatWorkingFacts, type VatWorkingAi } from '../src/finance-vat-working-ai.ts';

const ORG = 'org-1';
const USER = 'user-1';
const ENTITY = 'entity-1';

// A working full of what must never reach the model: names, tax codes, invoice numbers and amounts.
const PLANTED = {
  period: { period: '2026-Q3', kind: 'quarter' as const, from: '2026-07-01', to: '2026-09-30' },
  input: {
    available: true,
    documents: [
      { id: 'doc-in-1', number: 'HD-777', series: 'C26TAA', partyName: 'Công ty Bí Mật', partyTaxCode: '0109998887', vatAmount: '1234567', total: '13580237', warnings: ['rate_split', 'check_payment'] },
      { id: 'doc-in-2', number: 'HD-778', series: 'C26TAA', partyName: 'Nhà cung cấp Kín', partyTaxCode: '0108887776', vatAmount: '7654321', total: '84197531', warnings: [] },
    ],
    totals: { byRate: [{ rate: '10', taxable: '12345670', vat: '1234567' }, { rate: 'KCT', taxable: '500000', vat: '0' }], taxable: '12845670', vat: '1234567', documents: 2 },
  },
  output: {
    available: true,
    documents: [{ id: 'doc-out-1', number: 'HD-901', series: 'C26TAB', partyName: 'Khách Hàng Riêng', partyTaxCode: '0107776665', vatAmount: '990000', total: '10890000', warnings: [] }],
    totals: { byRate: [{ rate: '5', taxable: '9000000', vat: '450000' }, { rate: '10', taxable: '9900000', vat: '990000' }], taxable: '18900000', vat: '1440000', documents: 1 },
  },
  supplementary: {
    documents: [{ id: 'doc-sup-1', number: 'HD-555', series: 'C26TAB', partyName: 'Khách Muộn', partyTaxCode: '0106665554', vatAmount: '55555', total: '611105', warnings: ['late_sale'] }],
    totals: { byRate: [{ rate: '10', taxable: '555550', vat: '55555' }], taxable: '555550', vat: '55555', documents: 1 },
  },
  lateSales: [{ documentId: 'doc-late-1', series: 'C26TAB', number: 'HD-444', partyName: 'Khách Cũ', originalPeriod: '2026-Q2', total: '4444', vatAmount: '404', supplementary: true }],
  paymentChecks: { items: [{ documentId: 'doc-in-1', total: '13580237', vatAmount: '1234567', mark: { outcome: 'not_deductible', note: 'Ghi chú bí mật' } }, { documentId: 'doc-in-2', total: '84197531', vatAmount: '7654321', mark: null }], unchecked: 1, vatAtRisk: '8888888', suggested25: '777' },
  carryForward: { amount: '3141592', previous: { period: '2026-Q2', source: 'computed' as const, carriedOut: '3141592', markedAt: '2026-07-20T10:00:00Z' }, lookedFor: ['2026-Q2'] },
  filed: null,
};
// Assigned through a variable so the planted fields beyond the part the facts read are no excess property of the source type.
const SOURCE: VatWorkingSource = PLANTED;
const EMPTY_SIDE = { available: true, documents: [], totals: { byRate: [] } };
const EMPTY: VatWorkingSource = {
  period: { kind: 'month' },
  input: EMPTY_SIDE,
  output: EMPTY_SIDE,
  supplementary: { documents: [], totals: { byRate: [] } },
  lateSales: [],
  paymentChecks: { items: [], unchecked: 0 },
  carryForward: { previous: null },
  filed: null,
};
const CHOICE = { deduct: 'suggested' as const, carryEdited: false };

function setup(answer: ((facts: VatWorkingFacts) => Promise<VatWorkingNoteResult>) | null, budget = new DraftBudget()) {
  const asked: VatWorkingFacts[] = [];
  const ai: VatWorkingAi = vatWorkingAi(
    answer
      ? {
          vatWorkingNote: async (facts) => {
            asked.push(facts);
            return answer(facts);
          },
        }
      : null,
    budget,
  );
  return { ai, asked };
}

const SAID: VatWorkingNoteResult = { kind: 'note', text: 'Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước đã được đánh dấu.' };

afterEach(() => vi.restoreAllMocks());

describe('vatWorkingFacts', () => {
  it('keeps every rate and invoice warning of the working (the facts name these lists, so a new one must be added there)', () => {
    expect([...VAT_WORKING_RATES]).toEqual([...VAT_RATES]);
    expect([...VAT_WORKING_WARNINGS]).toEqual([...VAT_WARNINGS]);
  });

  it('takes the rates from the sales and the flags from every invoice', () => {
    const purchasesOnly: VatWorkingSource = { ...SOURCE, output: EMPTY_SIDE, supplementary: { documents: [], totals: { byRate: [] } } };
    expect(vatWorkingFacts(purchasesOnly, CHOICE, 'vi')).toMatchObject({ rates: [], hasOutput: false, warnings: ['rate_split', 'check_payment'] });
  });

  it('derives closed facts from the working and carries no name, tax code, invoice number or amount', () => {
    const facts = vatWorkingFacts(SOURCE, CHOICE, 'vi');
    expect(facts).toEqual({
      language: 'vi',
      kind: 'quarter',
      hasInput: true,
      hasOutput: true,
      outputAvailable: true,
      rates: ['5', '10'],
      warnings: ['rate_split', 'check_payment', 'late_sale'],
      carry: 'computed',
      carryEdited: false,
      filed: 'none',
      supplementary: true,
      lateSalesHere: true,
      unchecked: true,
      setAside: true,
      deduct: 'suggested',
    });
    const serialized = JSON.stringify(facts) + vatWorkingFactsText(facts);
    for (const secret of ['Bí Mật', 'Nhà cung cấp Kín', 'Khách', '0109998887', '0107776665', 'HD-777', 'HD-901', 'C26TAA', '1234567', '12345670', '3141592', '8888888', 'bí mật', 'doc-in-1', '2026-Q2', '2026-07']) {
      expect(serialized, secret).not.toContain(secret);
    }
    // No digit at all but the form line codes and the form name.
    expect(vatWorkingFactsText(facts).replace(/\[\d{2}a?\]/gu, '').replace('01/GTGT', '')).not.toMatch(/\d/u);
  });

  it('reads the carry-forward, the filed mark, the choices and a quiet working', () => {
    expect(vatWorkingFacts({ ...SOURCE, carryForward: { previous: null }, filed: { source: 'entered' } }, { deduct: 'all', carryEdited: true }, 'en')).toMatchObject({ language: 'en', carry: 'missing', filed: 'entered', deduct: 'all', carryEdited: true });
    expect(vatWorkingFacts({ ...SOURCE, carryForward: { previous: { source: 'entered' } }, filed: { source: 'computed' } }, {}, 'vi')).toMatchObject({ carry: 'entered', filed: 'computed', deduct: 'none', carryEdited: false });
    expect(vatWorkingFacts({ ...SOURCE, paymentChecks: { items: [{ mark: { outcome: 'paid_by_bank' } }, { mark: null }], unchecked: 0 } }, CHOICE, 'vi')).toMatchObject({ unchecked: false, setAside: false });
    expect(vatWorkingFacts({ ...SOURCE, output: { available: false, documents: [], totals: { byRate: [] } } }, CHOICE, 'vi')).toMatchObject({ hasOutput: false, outputAvailable: false });
    const quiet = vatWorkingFacts(EMPTY, {}, 'vi');
    expect(quiet).toMatchObject({ kind: 'month', hasInput: false, hasOutput: false, rates: [], warnings: [], supplementary: false, lateSalesHere: false, unchecked: false, setAside: false });
  });
});

describe('explainVatWorking', () => {
  it('asks the model once with the closed facts and returns the used note', async () => {
    const { ai, asked } = setup(async () => SAID);
    expect(await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi')).toEqual({ ai: 'used', text: SAID.text });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toEqual(vatWorkingFacts(SOURCE, CHOICE, 'vi'));
  });

  it('answers off with no text and no call when there is no model, and quiet when there is nothing to say', async () => {
    const off = setup(null);
    expect(await explainVatWorking(off.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi')).toEqual({ ai: 'off', text: null });
    const quiet = setup(async () => SAID);
    expect(await explainVatWorking(quiet.ai, ORG, USER, ENTITY, EMPTY, CHOICE, 'vi')).toEqual({ ai: 'quiet', text: null });
    expect(quiet.asked).toEqual([]);
  });

  it('keeps a note by org, entity, language and facts for a while, and asks again when any of them changes', async () => {
    let at = 1_000;
    // A budget wide enough for every ask below (the default lets a member start six a minute).
    const { ai, asked } = setup(async () => SAID, new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }));
    await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at);
    at += VAT_WORKING_KEEP_MS - 1;
    expect((await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at)).ai).toBe('used');
    expect(asked).toHaveLength(1);
    at += 2;
    await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at);
    expect(asked).toHaveLength(2);
    await explainVatWorking(ai, 'org-2', USER, ENTITY, SOURCE, CHOICE, 'vi', () => at);
    await explainVatWorking(ai, ORG, USER, 'entity-2', SOURCE, CHOICE, 'vi', () => at);
    await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'en', () => at);
    await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, { ...CHOICE, deduct: 'all' }, 'vi', () => at);
    await explainVatWorking(ai, ORG, USER, ENTITY, SOURCE, { ...CHOICE, carryEdited: true }, 'vi', () => at);
    await explainVatWorking(ai, ORG, USER, ENTITY, { ...SOURCE, filed: { source: 'entered' } }, CHOICE, 'vi', () => at);
    expect(asked).toHaveLength(8);
    // Only the closed facts make the key: a different amount, name or invoice number in the working asks nothing more.
    await explainVatWorking(ai, ORG, USER, ENTITY, { ...SOURCE, carryForward: { previous: { source: 'computed' }, amount: '1' } } as VatWorkingSource, CHOICE, 'vi', () => at);
    expect(asked).toHaveLength(8);
  });

  it('answers busy when the member asks too often and budget when the org AI budget is spent', async () => {
    const tight = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const first = setup(async () => SAID, tight);
    expect((await explainVatWorking(first.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi')).ai).toBe('used');
    expect(await explainVatWorking(first.ai, ORG, USER, ENTITY, SOURCE, { ...CHOICE, deduct: 'all' }, 'vi')).toEqual({ ai: 'busy', text: null });
    const spent = setup(async () => {
      throw new AiBudgetExhaustedError('org', null);
    });
    expect(await explainVatWorking(spent.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi')).toEqual({ ai: 'budget', text: null });
  });

  it('answers failed without text on a refusal or an error, keeps a refusal shorter, and logs only a code or an error name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let at = 1_000;
    const refused = setup(async () => ({ kind: 'none', code: 'VERDICT' }));
    expect(await explainVatWorking(refused.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at)).toEqual({ ai: 'failed', text: null });
    // The same refused facts do not pay for the model again on a refetch, until the shorter keep runs out.
    at += VAT_WORKING_REFUSED_KEEP_MS - 1;
    expect(await explainVatWorking(refused.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at)).toEqual({ ai: 'failed', text: null });
    expect(refused.asked).toHaveLength(1);
    at += 2;
    await explainVatWorking(refused.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi', () => at);
    expect(refused.asked).toHaveLength(2);
    const broken = setup(async () => {
      throw new Error('boom: Công ty Bí Mật 1234567');
    });
    expect(await explainVatWorking(broken.ai, ORG, USER, ENTITY, SOURCE, CHOICE, 'vi')).toEqual({ ai: 'failed', text: null });
    const logged = log.mock.calls.flat().join(' ');
    expect(logged).toContain('VERDICT');
    expect(logged).not.toContain('Bí Mật');
    expect(logged).not.toContain('1234567');
  });
});
