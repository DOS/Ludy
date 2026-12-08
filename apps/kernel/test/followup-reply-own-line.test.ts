// SPDX-License-Identifier: AGPL-3.0-only
// The line our follow-up mail writes for an action item, as the mail really renders it (vi and en), is never a customer's "confirmed" when a reply carries it unquoted (#7534): the render and the check are the
// two real functions, so a change of the mail's labels that the check does not know breaks this test.
import { MAIL_LABEL_WORDS, checkFollowupReply } from '@ludy/agent/member-vy';
import { describe, expect, it } from 'vitest';
import { FOLLOWUP_MAIL_LABELS, renderFollowupMail } from '../src/followup-mail.ts';

const MAIL = {
  org: 'Công ty Tiên Phong',
  batch: '00000000-0000-4000-8000-000000000001',
  closing: 'Hẹn gặp lại.',
};

function renderedText(lang: 'vi' | 'en', item: { title: string; who: string; when: string }): string {
  const mail = {
    ...MAIL,
    lang,
    greeting: lang === 'vi' ? 'Xin chào,' : 'Hello,',
    lead: lang === 'vi' ? 'Biên bản cuộc họp.' : 'The minutes.',
    facts: { summary: 'Chốt giá.', decisions: ['Giữ giá'], items: [item] },
  };
  return renderFollowupMail(mail, { replyTo: null, brand: 'Ludy' }).text;
}

function itemLineOf(lang: 'vi' | 'en', item: { title: string; who: string; when: string }): string {
  const text = renderedText(lang, item);
  const line = text.split('\n').find((l) => l.startsWith('- ') && l.includes(item.title));
  if (line === undefined) throw new Error('the mail has no line for the item');
  return line.slice(2);
}

describe('the item line of our own follow-up mail grounds no confirmation (#7534)', () => {
  it.each([
    ['vi', { title: 'Gửi hợp đồng bản cuối', who: 'Lan', when: 'thứ Sáu' }],
    ['en', { title: 'Send the final contract', who: 'Lan', when: 'Friday' }],
  ] as const)('refuses the real %s line, with its owner and due labels', (lang, item) => {
    const line = itemLineOf(lang, item);
    expect(line).toContain(lang === 'vi' ? 'Người phụ trách: Lan' : 'Owner: Lan');
    expect(line).toContain(lang === 'vi' ? 'Hạn: thứ Sáu' : 'Due: Friday');
    const replies = [{ address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: `${line}\nNot possible.` }];
    const raw = JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote: line }] });
    expect(checkFollowupReply(raw, [item], replies)).toEqual({ items: [{ n: 1, status: 'no_word', r: null, quote: null }], dropped: 1 });
  });

  it.each([
    ['vi', { title: 'Gửi hợp đồng bản cuối', who: 'Lan', when: 'thứ Sáu' }],
    ['en', { title: 'Send the final contract', who: 'Lan', when: 'Friday' }],
  ] as const)('refuses a quote that spans the real %s section heading and the line', (lang, item) => {
    const text = renderedText(lang, item);
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.startsWith('- ') && l.includes(item.title));
    const quote = lines.slice(at - 1, at + 1).join('\n');
    expect(quote.startsWith(FOLLOWUP_MAIL_LABELS[lang].items)).toBe(true);
    const replies = [{ address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text: `${quote}\nNot possible.` }];
    const raw = JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote }] });
    expect(checkFollowupReply(raw, [item], replies).items[0]).toEqual({ n: 1, status: 'no_word', r: null, quote: null });
  });

  it('knows every fixed word the mail prints around an item line, so a change of the labels cannot drift', () => {
    const wordsOf = (text: string): string[] => text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const lang of ['vi', 'en'] as const) {
      const labels = FOLLOWUP_MAIL_LABELS[lang];
      for (const word of [...wordsOf(labels.items), ...wordsOf(labels.owner), ...wordsOf(labels.due)]) expect(MAIL_LABEL_WORDS.has(word), `${lang}: ${word}`).toBe(true);
    }
  });
});
