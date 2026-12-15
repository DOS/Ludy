// The English copy holds no Vietnamese (DESIGN.md §8, #1629): every string of content/en.ts and of each app page's
// English file, once the allowed example names are taken out, has no Vietnamese letter. The rendered English pages get
// the same check in a11y.spec.ts.
import { describe, expect, it } from 'vitest';
import { accountingEn } from '../src/content/accounting-en';
import { crmEn } from '../src/content/crm-en';
import { en } from '../src/content/en';
import { esignEn } from '../src/content/esign-en';
import { hrmEn } from '../src/content/hrm-en';
import { marketingEn } from '../src/content/marketing-en';
import { privacyEn } from '../src/content/privacy-en';
import { supportEn } from '../src/content/support-en';
import { teamworkEn } from '../src/content/teamwork-en';
import { termsEn } from '../src/content/terms-en';
import { allowedPhrases, vietnameseLeft } from './vietnamese';

function strings(value: unknown, path: string): Array<[path: string, text: string]> {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((item, i) => strings(item, `${path}[${i}]`));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => strings(item, `${path}.${key}`));
  return [];
}

const copy = [...strings(en, 'en'), ...strings(accountingEn, 'accountingEn'), ...strings(crmEn, 'crmEn'), ...strings(marketingEn, 'marketingEn'), ...strings(esignEn, 'esignEn'), ...strings(hrmEn, 'hrmEn'), ...strings(teamworkEn, 'teamworkEn'), ...strings(privacyEn, 'privacyEn'), ...strings(termsEn, 'termsEn'), ...strings(supportEn, 'supportEn')].map(([path, text]) => [path, text.normalize('NFC')] as const);

describe('the English copy (content/en.ts)', () => {
  it('has no Vietnamese but the allowed example names', () => {
    const found = copy.flatMap(([path, text]) => vietnameseLeft(text).map((context) => `${path}: ${context}`));
    expect(found).toEqual([]);
  });

  it('uses every allowed example name, so the list does not outlive the copy', () => {
    const unused = allowedPhrases.filter(([phrase]) => !copy.some(([, text]) => text.includes(phrase))).map(([phrase]) => phrase);
    expect(unused).toEqual([]);
  });

  it('sees a Vietnamese word, also next to an allowed name and in decomposed form', () => {
    expect(vietnameseLeft('Tân Hồng approved')).toEqual([]);
    expect(vietnameseLeft('Tân Hồng đã duyệt')).toHaveLength(3);
    expect(vietnameseLeft('Hoá đơn'.normalize('NFD'))).toHaveLength(3);
    expect(vietnameseLeft('Invoice')).toEqual([]);
  });
});
