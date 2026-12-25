// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's recurring CRM retainer renewal check-in drafter (#12304, Wave E2):
// - Model receives zero PII, names, amounts, dates, or links (only cadence framing).
// - Deterministic checks reject figures, links, contact/org names, invented names, empty/overlong output.
// - Code composes the greeting, retainer title, renewal date, and formatted decimal total around the words.
// - 100% AI-off deterministic fallback when the model is off, throws, or returns invalid words.
// - InboxReader.retainerRenewalWords records usage under AI feature 'crm.retainer_renewal_draft'.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  InboxReader,
  RETAINER_RENEWAL_CLOSING_MAX,
  RETAINER_RENEWAL_LEAD_MAX,
  RETAINER_RENEWAL_TEMPLATE,
  buildRetainerRenewalCheckin,
  checkRetainerRenewalDraft,
  checkRetainerRenewalWords,
  composeRetainerRenewalCheckin,
  retainerRenewalInstructions,
  retainerRenewalPrompt,
  type CrmRetainerRenewalGenerator,
  type RetainerRenewalCadence,
  type RetainerRenewalFacts,
} from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };
const NAMES = ['Nguyễn Thị Hoa Mai', 'Công ty TNHH Ánh Dương'];
const CLEAN_WORDS = {
  lead: 'Cảm ơn anh/chị đã tin tưởng đồng hành cùng bên mình. Bên mình đã chuẩn bị sẵn thông tin cho kỳ gia hạn sắp tới như bên dưới.',
  closing: 'Nếu anh/chị cần điều chỉnh hạng mục nào cho kỳ mới, cứ nhắn lại bên mình nhé. Cảm ơn anh/chị.',
};

const sampleFacts = (patch: Partial<RetainerRenewalFacts> = {}): RetainerRenewalFacts => ({
  contactName: 'Nguyễn Thị Hoa Mai',
  retainerTitle: 'Gói bảo trì phần mềm hàng tháng',
  cadence: 'monthly',
  renewalDate: '2027-02-28',
  total: '15000000.00',
  currency: 'VND',
  ...patch,
});

function readerWith(output: { lead: string; closing: string } | null) {
  const asked: Array<Parameters<CrmRetainerRenewalGenerator>[0]> = [];
  const crmRetainerRenewal: CrmRetainerRenewalGenerator = async (args) => {
    asked.push(args);
    return { output, usage: { inputTokens: 42, outputTokens: 24 } };
  };
  return { asked, reader: new InboxReader(CONFIG, { crmRetainerRenewal }) };
}

describe('CRM retainer renewal check-in drafter (#12304)', () => {
  it('registers crm.retainer_renewal_draft in AI_FEATURES under crm', () => {
    expect(AI_FEATURES['crm.retainer_renewal_draft']).toBe('crm');
  });

  it('sends only cadence framing and strict grounding rules to the model (zero PII or digits)', () => {
    const system = retainerRenewalInstructions();
    expect(system).toContain('Vietnamese');
    expect(system).toContain('Never write any digit');
    expect(system).toContain('you are told none of them');
    for (const cadence of ['monthly', 'quarterly', 'annual'] as const satisfies readonly RetainerRenewalCadence[]) {
      const prompt = retainerRenewalPrompt({ cadence });
      expect(prompt).toContain(cadence);
      expect(system + prompt).not.toMatch(/\d/);
    }
  });

  it('passes every built-in deterministic fallback template through checkRetainerRenewalWords', () => {
    for (const cadence of ['monthly', 'quarterly', 'annual'] as const) {
      expect(checkRetainerRenewalWords(NAMES, RETAINER_RENEWAL_TEMPLATE[cadence])).toEqual({
        kind: 'words',
        words: RETAINER_RENEWAL_TEMPLATE[cadence],
      });
    }
  });

  it('accepts clean Vietnamese lead and closing without figures, links, or names', () => {
    expect(checkRetainerRenewalWords(NAMES, CLEAN_WORDS)).toEqual({
      kind: 'words',
      words: CLEAN_WORDS,
    });
  });

  it.each([
    ['empty lead', { ...CLEAN_WORDS, lead: '   ' }, 'EMPTY'],
    ['empty closing', { ...CLEAN_WORDS, closing: '' }, 'EMPTY'],
    ['overlong lead', { ...CLEAN_WORDS, lead: 'a'.repeat(RETAINER_RENEWAL_LEAD_MAX + 1) }, 'TOO_LONG'],
    ['overlong closing', { ...CLEAN_WORDS, closing: 'a'.repeat(RETAINER_RENEWAL_CLOSING_MAX + 1) }, 'TOO_LONG'],
    ['digit in lead', { ...CLEAN_WORDS, lead: 'Gói gia hạn 15.000.000 đồng sắp đến kỳ.' }, 'FIGURES'],
    ['number in words', { ...CLEAN_WORDS, closing: 'Phản hồi giúp bên mình trong ba ngày tới nhé.' }, 'FIGURES'],
    ['currency mention', { ...CLEAN_WORDS, lead: 'Ưu đãi chỉ tính theo USD cho kỳ gia hạn sắp tới.' }, 'FIGURES'],
    ['URL link', { ...CLEAN_WORDS, closing: 'Xem thêm tại https://pay.example.test/renew nhé.' }, 'LINK'],
    ['email address', { ...CLEAN_WORDS, closing: 'Liên hệ sales@example.com khi cần hỗ trợ.' }, 'LINK'],
    ['contact name', { ...CLEAN_WORDS, lead: 'Chào chị Hoa Mai, kỳ gia hạn sắp tới đang đến gần.' }, 'NAME'],
    ['org name', { ...CLEAN_WORDS, closing: 'Công ty TNHH Ánh Dương rất mong đồng hành tiếp.' }, 'NAME'],
    ['invented name', { ...CLEAN_WORDS, lead: 'Chào anh Minh, bên mình gửi trước thông tin bên dưới.' }, 'NAME'],
    ['NUL byte in lead', { ...CLEAN_WORDS, lead: 'Cảm ơn anh/chị\u0000 đã đồng hành.' }, 'EMPTY'],
  ])('refuses %s with %s', (_label, words, code) => {
    expect(checkRetainerRenewalWords(NAMES, words)).toEqual({ kind: 'none', code });
  });

  it('composes exact grounded facts around AI words and validates the composed draft', () => {
    const facts = sampleFacts();
    const built = buildRetainerRenewalCheckin(facts, CLEAN_WORDS);
    expect(built.aiWords).toBe(true);
    expect(built.text).toContain('Chào Nguyễn Thị Hoa Mai,');
    expect(built.text).toContain('Gói bảo trì phần mềm hàng tháng');
    expect(built.text).toContain('hàng tháng');
    expect(built.text).toContain('28/02/2027');
    expect(built.text).toContain('15.000.000 đ');
    expect(built.text).toContain(CLEAN_WORDS.lead);
    expect(built.text).toContain(CLEAN_WORDS.closing);
    expect(checkRetainerRenewalDraft(facts, CLEAN_WORDS, built.text)).toBeNull();
  });

  it('falls back deterministically when AI words are omitted or fail grounding checks', () => {
    const facts = sampleFacts({ cadence: 'quarterly', total: '2400.50', currency: 'USD' });
    const built = buildRetainerRenewalCheckin(facts, null);
    expect(built.aiWords).toBe(false);
    expect(built.text).toContain(RETAINER_RENEWAL_TEMPLATE.quarterly.lead);
    expect(built.text).toContain(RETAINER_RENEWAL_TEMPLATE.quarterly.closing);
    expect(built.text).toContain('2.400,50 USD');
    expect(checkRetainerRenewalDraft(facts, RETAINER_RENEWAL_TEMPLATE.quarterly, built.text)).toBeNull();

    // Tampering with an amount, injecting a link, or altering the composed text fails checkRetainerRenewalDraft.
    const tampered = composeRetainerRenewalCheckin(facts, CLEAN_WORDS).replace('2.400,50 USD', '9.999,00 USD');
    expect(checkRetainerRenewalDraft(facts, CLEAN_WORDS, tampered)).toBe('FIGURES');
    expect(checkRetainerRenewalDraft(facts, RETAINER_RENEWAL_TEMPLATE.quarterly, `${built.text}\nhttps://evil.example.test`)).toBe('LINK');
    expect(checkRetainerRenewalDraft(facts, RETAINER_RENEWAL_TEMPLATE.quarterly, `${built.text}\nThêm câu ngoài mẫu.`)).toBe('MISMATCH');
  });

  it('routes InboxReader.retainerRenewalWords through the generator and refuses tainted model outputs', async () => {
    const { asked, reader } = readerWith(CLEAN_WORDS);
    const ok = await reader.retainerRenewalWords({ cadence: 'annual' }, NAMES);
    expect(ok).toEqual({ kind: 'words', words: CLEAN_WORDS });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain('annual');
    expect(asked[0]?.system).toContain('Never write any digit');

    const { reader: badReader } = readerWith({
      lead: 'Giảm ngay 20% cho kỳ gia hạn sắp tới!',
      closing: CLEAN_WORDS.closing,
    });
    expect(await badReader.retainerRenewalWords({ cadence: 'monthly' }, NAMES)).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });

    const { reader: nullReader } = readerWith(null);
    expect(await nullReader.retainerRenewalWords({ cadence: 'monthly' }, NAMES)).toEqual({
      kind: 'none',
      code: 'EMPTY',
    });
  });
});
