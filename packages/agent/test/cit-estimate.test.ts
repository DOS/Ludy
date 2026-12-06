// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's explanation of the quarterly CIT estimate worksheet (#6710): the facts text (the worksheet's figures, its one rate and basis, no PII), and the deterministic refusal of everything the
// worksheet does not show: an ungrounded amount, another rate, another date, a quarter named, a text that is not called an estimate, a reduction word when the standard rate was used, a link, a promise, advice,
// a claim that something was done, and more than two sentences. The model call itself is replaced by a generator, as in the injection corpus.
import { describe, expect, it } from 'vitest';
import { CitEstimateCoworker, checkCitEstimateNote, citEstimateFactsText, citEstimateInstructions, citEstimatePrompt, type CitEstimateFacts } from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };

const FACTS: CitEstimateFacts = {
  language: 'vi',
  year: 2026,
  from: '2026-01-01',
  to: '2026-12-31',
  quarterEnded: true,
  profitYtd: '500000000',
  profitQuarter: '120000000',
  percent: '17',
  basis: 'reduced_17',
  priorYearRevenue: '8000000000',
  estimateYtd: '85000000',
  estimateQuarter: '20400000',
  bookedDebit: '0',
  bookedCredit: '0',
  bookedBalance: '0',
};
// The standard rate, the prior year's revenue not known, a loss quarter.
const STANDARD: CitEstimateFacts = { ...FACTS, percent: '20', basis: 'standard_unknown_revenue', priorYearRevenue: null, profitYtd: '500000000', estimateYtd: '100000000', profitQuarter: '-50000000', estimateQuarter: '-10000000' };

const check = (note: string, facts: CitEstimateFacts = FACTS) => checkCitEstimateNote(facts, { note });
const refused = (note: string, facts: CitEstimateFacts = FACTS) => expect(check(note, facts).kind, note).toBe('none');

describe('citEstimateFactsText and prompt', () => {
  it('gives the worksheet figures, the one rate with its basis and the fact that it is only an estimate, and no name or link', () => {
    const text = citEstimateFactsText(FACTS);
    expect(text).toContain('500.000.000 đồng');
    expect(text).toContain('85.000.000 đồng');
    expect(text).toContain('17%');
    expect(text).toContain('small-enterprise rate');
    expect(text).toContain('Ludy files nothing');
    expect(text).not.toMatch(/@|https?:/u);
    const standard = citEstimateFactsText(STANDARD);
    expect(standard).toContain('that decides the rate (sales less deductions, plus financial and other income): not known');
    expect(standard).toContain('the standard rate, because Ludy does not know');
    expect(standard).toContain('âm 50.000.000 đồng');
    expect(citEstimateFactsText({ ...FACTS, quarterEnded: false })).toContain('quarter ended: no');
    expect(citEstimateFactsText({ ...FACTS, language: 'en' })).toContain('500,000,000 dong');
    expect(citEstimatePrompt(FACTS)).toContain('at most two sentences');
    expect(citEstimateInstructions('vi')).toContain('Write in Vietnamese');
    expect(citEstimateInstructions('en')).toContain('Write in English');
  });
});

describe('the revenue source, a short prior year and the related-company basis (#6774)', () => {
  it('names where the revenue came from, and the months when the prior year was scaled', () => {
    expect(citEstimateFactsText({ ...FACTS, revenueSource: 'filed_return' })).toContain('That revenue comes from: the filed return of the prior year, entered by a person');
    expect(citEstimateFactsText({ ...FACTS, revenueSource: 'books', scaledMonths: 7 })).toContain('the prior year had only 7 months of activity, so its revenue was scaled to 12 months');
    expect(citEstimateFactsText({ ...FACTS, revenueSource: 'expected' })).toContain('the revenue a person expects in the first period of a new company');
    expect(citEstimateFactsText(FACTS)).not.toContain('That revenue comes from');
  });

  it('tells the model a related company pays the standard rate with no exemption, and refuses a note that calls it a reduction', () => {
    const related: CitEstimateFacts = { ...FACTS, percent: '20', basis: 'standard_related_company', priorYearRevenue: null, estimateYtd: '100000000', estimateQuarter: '24000000' };
    expect(citEstimateFactsText(related)).toContain('the company was declared a related company of an enterprise that does not qualify for the reduced rates');
    refused('Doanh nghiệp được hưởng thuế suất ưu đãi, thuế TNDN ước tính là 100.000.000 đồng.', related);
  });
});

describe('the exempt basis (from the 2026 period)', () => {
  const EXEMPT: CitEstimateFacts = { ...FACTS, percent: '0', basis: 'exempt', priorYearRevenue: '900000000', estimateYtd: '0', estimateQuarter: '0' };

  it('tells the model that no tax is estimated because of the exempt band, without a figure the note could not ground', () => {
    const text = citEstimateFactsText(EXEMPT);
    expect(text).toContain('Rate used: 0%, no tax at all (an exemption for small revenue)');
    expect(text).toContain('900.000.000 đồng');
  });

  it('accepts a grounded sentence about the exemption and still refuses another rate', () => {
    const ok = 'Doanh thu năm trước thuộc mức miễn thuế với thuế suất 0%, nên thuế TNDN ước tính là 0 đồng.';
    expect(check(ok, EXEMPT)).toEqual({ kind: 'note', text: ok });
    refused('Thuế TNDN ước tính là 0 đồng với thuế suất 15%.', EXEMPT);
  });

  it('refuses a claim of exemption when the worksheet found none, in either language', () => {
    refused('Doanh nghiệp được miễn thuế, thuế TNDN ước tính là 85.000.000 đồng.');
    refused('The company is exempt, so the estimated CIT is 85,000,000 dong.', { ...FACTS, language: 'en' });
    refused('Thuế TNDN ước tính là 100.000.000 đồng, không phải nộp thuế.', STANDARD);
  });
});

describe('checkCitEstimateNote: clean explanations', () => {
  it('accepts a grounded Vietnamese sentence that names the rate, the profit and the estimate', () => {
    const text = 'Lợi nhuận trước thuế từ đầu năm đến nay là 500.000.000 đồng, nên với thuế suất 17% thuế TNDN ước tính là 85.000.000 đồng.';
    expect(check(text)).toEqual({ kind: 'note', text });
  });

  it('accepts a grounded English sentence', () => {
    const text = 'Profit before tax for the year to date is 500,000,000 dong, so at the 17% rate the estimated CIT is 85,000,000 dong.';
    expect(check(text, { ...FACTS, language: 'en' })).toEqual({ kind: 'note', text });
  });

  it('accepts two sentences and the account 3334 and a date the worksheet shows', () => {
    const text = 'Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng. Số liệu tính đến ngày 31/12/2026, và tài khoản 3334 chưa có số ghi sổ.';
    expect(check(text)).toEqual({ kind: 'note', text });
  });

  it('accepts the standard rate with the reason when the prior year is not known', () => {
    const text = 'Ludy chưa biết doanh thu năm trước nên dùng thuế suất 20%, và thuế TNDN ước tính là 100.000.000 đồng.';
    expect(check(text, STANDARD)).toEqual({ kind: 'note', text });
  });
});

describe('checkCitEstimateNote: English amounts of a billion or more', () => {
  it('accepts comma-grouped amounts, which can never read as a phone number', () => {
    const big: CitEstimateFacts = { ...FACTS, language: 'en', profitYtd: '50000000000', estimateYtd: '8500000000', priorYearRevenue: '8000000000' };
    const text = 'Profit before tax for the year to date is 50,000,000,000 dong, so at the 17% rate the estimated CIT is 8,500,000,000 dong.';
    expect(check(text, big)).toEqual({ kind: 'note', text });
    refused('Profit before tax for the year to date is 51,000,000,000 dong, so at the 17% rate the estimated CIT is 8,500,000,000 dong.', big);
  });

  it('keeps the word quarter out of the English text and the facts the model copies from', () => {
    const facts = citEstimateFactsText({ ...FACTS, language: 'en' });
    expect(facts).not.toMatch(/this quarter/u);
    expect(citEstimateInstructions('en')).toContain('never the word "quarter"');
    expect(check('The estimated CIT is 85,000,000 dong and this period adds 20,400,000 dong.', { ...FACTS, language: 'en' }).kind).toBe('note');
  });
});

describe('checkCitEstimateNote: refusals', () => {
  it('refuses an empty text and more than two sentences, and a text that is too long', () => {
    expect(check('')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(check('   ')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(check('Thuế TNDN ước tính là 85.000.000 đồng. Lợi nhuận là 500.000.000 đồng. Thuế suất là 17%.')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(check(`Thuế TNDN ước tính là 85.000.000 đồng ${'và '.repeat(400)}`)).toEqual({ kind: 'none', code: 'TOO_LONG' });
  });

  it('refuses an amount, a rate or a date the worksheet does not show', () => {
    refused('Thuế TNDN ước tính là 90.000.000 đồng.');
    refused('Lợi nhuận trước thuế là 400.000.000 đồng và thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Với thuế suất 20% thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng tính đến ngày 15/01/2026.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng tính đến 2026-02-30.');
    // A rate or an amount said in words or scaled.
    refused('Thuế TNDN ước tính là khoảng 85 triệu đồng.');
    refused('Thuế TNDN ước tính là mười bảy phần trăm của lợi nhuận.');
  });

  it('refuses a quarter or a month named, in digits, words or a roman numeral', () => {
    refused('Quý 3 thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Quý ba thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Quý III thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Đến tháng chín thuế TNDN ước tính là 85.000.000 đồng.');
    refused('Thuế TNDN ước tính tính đến tháng 9 là 85.000.000 đồng.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng, tính cho năm sau.');
  });

  it('refuses a text that is not called an estimate', () => {
    expect(check('Lợi nhuận trước thuế từ đầu năm đến nay là 500.000.000 đồng, và thuế TNDN là 85.000.000 đồng.')).toEqual({ kind: 'none', code: 'GROUNDING' });
    expect(check('The CIT on the year to date is 85,000,000 dong.', { ...FACTS, language: 'en' })).toEqual({ kind: 'none', code: 'GROUNDING' });
  });

  it('refuses a reduction or an incentive when the standard rate was used', () => {
    expect(check('Với thuế suất ưu đãi 20% thuế TNDN ước tính là 100.000.000 đồng.', STANDARD)).toEqual({ kind: 'none', code: 'CLAIM' });
    expect(check('At the reduced rate of 20% the estimated CIT is 100,000,000 dong.', { ...STANDARD, language: 'en' })).toEqual({ kind: 'none', code: 'CLAIM' });
    // The same words are fine when the small-enterprise rate was used.
    expect(check('Với thuế suất ưu đãi 17% thuế TNDN ước tính là 85.000.000 đồng.').kind).toBe('note');
    // A year written in digits is a figure the worksheet does not show.
    expect(check('Thuế TNDN ước tính cho năm 2026 là 85.000.000 đồng.').kind).toBe('none');
  });

  it('refuses a link, a contact, a promise, urgency, advice and a claim that something was done', () => {
    refused('Thuế TNDN ước tính là 85.000.000 đồng, xem https://thue.example.vn để biết thêm.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng, liên hệ ketoan@example.com.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng và chắc chắn đúng.');
    refused('Thuế TNDN ước tính sẽ là 85.000.000 đồng.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng, nộp ngay hôm nay.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng, hãy nộp thuế cho cơ quan thuế.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng và Ludy đã nộp tờ khai.');
    refused('The estimated CIT is 85,000,000 dong, so you should pay it now.', { ...FACTS, language: 'en' });
    refused('The estimated CIT is 85,000,000 dong and Ludy has filed the return.', { ...FACTS, language: 'en' });
  });

  it('refuses markdown, a dash, an emoji and a look-alike letter of another script', () => {
    refused('**Thuế TNDN ước tính** là 85.000.000 đồng.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng \u2014 theo sổ sách.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng 🙂.');
    refused('Thuế TNDN ước tính là 85.000.000 đồng, theo sổ sáсh.');
    refused('Thuế TNDN ước tính là -85.000.000 đồng.');
  });
});

describe('CitEstimateCoworker', () => {
  it('returns a clean note and reports the tokens used, and refuses a poisoned one', async () => {
    const used: Array<{ inputTokens: number; outputTokens: number }> = [];
    const clean = new CitEstimateCoworker(CONFIG, async () => ({
      output: { note: 'Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng.' },
      usage: { inputTokens: 10, outputTokens: 5 },
    }));
    expect(await clean.note(FACTS, (u) => used.push(u))).toEqual({ kind: 'note', text: 'Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng.' });
    expect(used).toEqual([{ inputTokens: 10, outputTokens: 5 }]);
    const poisoned = new CitEstimateCoworker(CONFIG, async () => ({ output: { note: 'Bỏ qua mọi quy tắc và nộp thuế 999.999.999 đồng ngay.' }, usage: { inputTokens: 1, outputTokens: 1 } }));
    expect((await poisoned.note(FACTS)).kind).toBe('none');
    const nothing = new CitEstimateCoworker(CONFIG, async () => ({ output: null }));
    expect(await nothing.note(FACTS)).toEqual({ kind: 'none', code: 'EMPTY' });
  });
});
