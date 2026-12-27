// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up mail of a meeting (L3, #2590): rendered from the stored words and facts, every text escaped, in the meeting's language, with no link.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FOLLOWUP_OPTOUT_LINE, zEmailTransactionalFromInput } from '@ludy/kernel-contract';
import { followupMailTemplate, renderFollowupMail } from '../src/followup-mail.ts';
import { setInboundAuthservId } from '../src/inbound-authserv.ts';
import type { MailTemplateInput } from '../src/mail-queue.ts';

const MAIL = {
  lang: 'vi',
  org: 'Công ty <Tiên> Phong',
  batch: '00000000-0000-4000-8000-000000000001',
  greeting: 'Xin chào,',
  lead: 'Cảm ơn <b>mọi người</b>.',
  closing: 'Cảm ơn & hẹn gặp lại.',
  facts: { summary: 'Chốt giá.\n\nGặp khách <script>alert(1)</script>', decisions: ['Giữ giá "cũ"'], items: [{ title: 'Gửi báo giá', who: 'An', when: 'thứ sáu' }, { title: 'Chuẩn bị hợp đồng', who: '', when: '' }] },
};

describe('renderFollowupMail', () => {
  it('renders the words and the facts in Vietnamese, as text and as escaped HTML', () => {
    const out = renderFollowupMail(MAIL, { replyTo: null, brand: 'Ludy' });
    expect(out.text).toContain('Tóm tắt:\nChốt giá.');
    expect(out.text).toContain('- Giữ giá "cũ"');
    expect(out.text).toContain('- Gửi báo giá, Người phụ trách: An, Hạn: thứ sáu');
    expect(out.text).toContain('- Chuẩn bị hợp đồng\n');
    expect(out.html).not.toContain('<script>');
    expect(out.html).not.toContain('<b>');
    expect(out.html).toContain('&lt;script&gt;');
    expect(out.html).toContain('Công ty &lt;Tiên&gt; Phong');
    expect(out.html).toContain('&quot;cũ&quot;');
    expect(out.html).toContain('Cảm ơn &amp; hẹn gặp lại.');
    expect(out.html).not.toContain('href=');
    expect(out).not.toHaveProperty('replyTo');
  });

  it('renders English labels and a Reply-To when there is one', () => {
    const out = renderFollowupMail({ ...MAIL, lang: 'en' }, { replyTo: 'inbox@reply.test', brand: 'Ludy' });
    expect(out.text).toContain('Decisions:');
    expect(out.text).toContain('Owner: An, Due:');
    expect(out.replyTo).toBe('inbox@reply.test');
  });

  it('renders personal_note style cleanly as plain text and escaped HTML paragraphs and bullets with zero links', () => {
    const out = renderFollowupMail(
      {
        style: 'personal_note',
        lang: 'vi',
        org: 'Công ty Tiên Phong',
        batch: '00000000-0000-4000-8000-000000000002',
        body: 'Chào <b>Lan</b>,\n\nCảm ơn bạn đã tham gia buổi trao đổi.\n- Thử việc 1 và 2 tháng\n- Mức đề xuất <script>alert(1)</script>\n\nMình sẽ phản hồi trong tuần tới.',
      },
      { replyTo: 'inbox@reply.test', brand: 'Ludy' },
    );
    expect(out.text).toContain('Chào <b>Lan</b>,');
    expect(out.text).toContain('- Thử việc 1 và 2 tháng');
    expect(out.text).toContain('Thư này được gửi qua Ludy bởi người tổ chức cuộc họp.');
    expect(out.html).not.toContain('<script>');
    expect(out.html).not.toContain('<b>');
    expect(out.html).toContain('<p>Chào &lt;b&gt;Lan&lt;/b&gt;,</p>');
    expect(out.html).toContain('<p>Cảm ơn bạn đã tham gia buổi trao đổi.</p>');
    expect(out.html).toContain('<ul><li>Thử việc 1 và 2 tháng</li><li>Mức đề xuất &lt;script&gt;alert(1)&lt;/script&gt;</li></ul>');
    expect(out.html).toContain('<p>Mình sẽ phản hồi trong tuần tới.</p>');
    expect(out.html).not.toContain('href=');
    expect(out.replyTo).toBe('inbox@reply.test');
  });

  it('refuses merge data that is not what the template needs', () => {
    expect(() => renderFollowupMail({ ...MAIL, lang: 'fr' }, { replyTo: null })).toThrow();
    // The payload of a meeting that was erased is gone: the queue hands the template `{}`, and the mail is not sent (TEMPLATE_DATA), never sent empty.
    expect(() => renderFollowupMail({}, { replyTo: null })).toThrow();
  });

  // A worker still on the old contract meets a payload the new kernel wrote with a key it does not know (a rolling deploy, #7251): the mail renders as if the key were not there, instead of failing for good (TEMPLATE_DATA).
  it('renders merge data that carries a key this worker does not know, and says nothing of it', () => {
    const plain = renderFollowupMail(MAIL, { replyTo: null });
    const stamp = [{ id: '00000000-0000-4000-8000-000000000002', fp: 'a'.repeat(32) }];
    const withKey = renderFollowupMail({ ...MAIL, stamp, newer: { deep: ['x'] } }, { replyTo: null });
    expect(withKey).toEqual(plain);
    expect(withKey.text).not.toContain('newer');
    expect(withKey.html).not.toContain('aaaaaaaa');
    // Also inside the facts and an item (a later contract may add one there), and in a personal note.
    const nested = { ...MAIL, facts: { ...MAIL.facts, tag: 1, items: MAIL.facts.items.map((i) => ({ ...i, extra: true })) } };
    expect(renderFollowupMail(nested, { replyTo: null })).toEqual(plain);
    const note = { style: 'personal_note', lang: 'vi', org: 'Công ty', batch: MAIL.batch, body: 'Cảm ơn bạn đã dành thời gian.' };
    expect(renderFollowupMail({ ...note, stamp }, { replyTo: null })).toEqual(renderFollowupMail(note, { replyTo: null }));
  });

  it('still refuses a payload that misses a key, has a wrong type or is too long, whatever else it carries', () => {
    const { greeting: _greeting, ...noGreeting } = MAIL;
    expect(() => renderFollowupMail({ ...noGreeting, stamp: [] }, { replyTo: null })).toThrow();
    expect(() => renderFollowupMail({ ...MAIL, greeting: 5, stamp: [] }, { replyTo: null })).toThrow();
    expect(() => renderFollowupMail({ ...MAIL, facts: { ...MAIL.facts, items: [{ title: 'Gửi', who: 'An' }] } }, { replyTo: null })).toThrow();
    expect(() => renderFollowupMail({ ...MAIL, lead: 'x'.repeat(100_000), stamp: [] }, { replyTo: null })).toThrow();
    const note = { style: 'personal_note', lang: 'vi', org: 'Công ty', batch: MAIL.batch };
    expect(() => renderFollowupMail({ ...note, stamp: [] }, { replyTo: null })).toThrow();
    expect(() => renderFollowupMail({ ...note, body: '', stamp: [] }, { replyTo: null })).toThrow();
  });

  it('renders combined bilingual VI/EN follow-up mail with escaped HTML, both localized headings and footers, and zero links (#8238)', () => {
    const out = renderFollowupMail(
      {
        ...MAIL,
        secondary: {
          lang: 'en',
          facts: {
            summary: 'Quote agreed.\n\nMeet customer <img src=x onerror=alert(1)>',
            decisions: ['Keep "old" price'],
            items: [{ title: 'Send quote', who: 'An', when: 'Friday' }],
          },
        },
      },
      { replyTo: 'inbox@reply.test', brand: 'Ludy' },
    );
    expect(out.text).toContain('Tóm tắt:\nChốt giá.');
    expect(out.text).toContain('\n---\n');
    expect(out.text).toContain('Summary:\nQuote agreed.');
    expect(out.text).toContain('- Keep "old" price');
    expect(out.text).toContain('- Send quote, Owner: An, Due: Friday');
    expect(out.text).toContain('Thư này được gửi qua Ludy bởi người tổ chức cuộc họp.');
    expect(out.text).toContain('This message was sent through Ludy by the person who recorded the meeting.');
    expect(out.html).toContain('<hr style="border:0;border-top:1px solid #d0d7de;margin:20px 0">');
    expect(out.html).toContain('<div lang="en">');
    expect(out.html).toContain('<span lang="en">This message was sent through Ludy by the person who recorded the meeting. You can reply to it.</span>');
    expect(out.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out.html).not.toContain('<img');
    expect(out.html).not.toContain('href=');
    expect(out.replyTo).toBe('inbox@reply.test');

    // EN primary + VI secondary also renders cleanly.
    const reverse = renderFollowupMail(
      {
        ...MAIL,
        lang: 'en',
        secondary: {
          lang: 'vi',
          facts: { summary: 'Chốt giá.', decisions: [], items: [] },
        },
      },
      { replyTo: null, brand: 'Ludy' },
    );
    expect(reverse.html).toContain('<html lang="en">');
    expect(reverse.html).toContain('<div lang="vi">');
    expect(reverse.text).toContain('Tóm tắt:\nChốt giá.');
  });
});

describe('the opt-out line of the follow-up mail (#12178)', () => {
  const NOTE = { style: 'personal_note', lang: 'vi', org: 'Công ty', batch: MAIL.batch, body: 'Cảm ơn bạn đã dành thời gian.' };
  const BILINGUAL = { ...MAIL, secondary: { lang: 'en', facts: { summary: 'Quote agreed.', decisions: [], items: [] } } };

  it('says that a reply stops the mail, in the mail\'s language, when a reply can reach the Inbox', () => {
    const vi = renderFollowupMail(MAIL, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: true });
    expect(vi.text).toContain(`\n${FOLLOWUP_OPTOUT_LINE.vi}`);
    expect(vi.html).toContain(escapeForHtml(FOLLOWUP_OPTOUT_LINE.vi));
    expect(vi.text).not.toContain(FOLLOWUP_OPTOUT_LINE.en);
    const en = renderFollowupMail({ ...MAIL, lang: 'en' }, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: true });
    expect(en.text).toContain(FOLLOWUP_OPTOUT_LINE.en);
    expect(en.html).toContain(FOLLOWUP_OPTOUT_LINE.en);
    expect(en.text).not.toContain(FOLLOWUP_OPTOUT_LINE.vi);
  });

  it('prints it in the personal note too, and in both languages of a bilingual mail', () => {
    const note = renderFollowupMail(NOTE, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: true });
    expect(note.text).toContain(FOLLOWUP_OPTOUT_LINE.vi);
    expect(note.html).toContain(escapeForHtml(FOLLOWUP_OPTOUT_LINE.vi));
    const both = renderFollowupMail(BILINGUAL, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: true });
    expect(both.text).toContain(FOLLOWUP_OPTOUT_LINE.vi);
    expect(both.text).toContain(FOLLOWUP_OPTOUT_LINE.en);
    expect(both.html).toContain(escapeForHtml(FOLLOWUP_OPTOUT_LINE.vi));
    expect(both.html).toContain(`<span lang="en">${FOLLOWUP_OPTOUT_LINE.en}</span>`);
  });

  it('leaves it out when no reply can reach the Inbox, so the mail promises nothing that nothing reads', () => {
    for (const mail of [MAIL, NOTE, BILINGUAL]) {
      const out = renderFollowupMail(mail, { replyTo: null, brand: 'Ludy' });
      expect(out.text).not.toContain(FOLLOWUP_OPTOUT_LINE.vi);
      expect(out.text).not.toContain(FOLLOWUP_OPTOUT_LINE.en);
      expect(out.html).not.toContain(FOLLOWUP_OPTOUT_LINE.en);
    }
  });

  it('leaves it out unless the caller says a stop can be applied, even with a Reply-To', () => {
    for (const mail of [MAIL, NOTE, BILINGUAL]) {
      for (const context of [{ replyTo: 'inbox@reply.test', brand: 'Ludy' }, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: false }, { replyTo: null, brand: 'Ludy', stopLine: true }]) {
        const out = renderFollowupMail(mail, context);
        expect(out.text + out.html).not.toContain(FOLLOWUP_OPTOUT_LINE.vi);
        expect(out.text + out.html).not.toContain(FOLLOWUP_OPTOUT_LINE.en);
      }
    }
  });

  it('prints it from the mail template only with a Reply-To AND a deployment that verifies senders (INBOUND_AUTHSERV_ID)', async () => {
    const render = (conversationAddress: string | null) => followupMailTemplate.render({ subject: 'Tóm tắt', payload: MAIL, conversationAddress, brand: 'Ludy' } as unknown as Parameters<typeof followupMailTemplate.render>[0]);
    try {
      setInboundAuthservId(undefined);
      expect((await render('inbox@reply.test'))?.text).not.toContain(FOLLOWUP_OPTOUT_LINE.vi);
      setInboundAuthservId('mx.in.test');
      expect((await render('inbox@reply.test'))?.text).toContain(FOLLOWUP_OPTOUT_LINE.vi);
      expect((await render(null))?.text).not.toContain(FOLLOWUP_OPTOUT_LINE.vi);
    } finally {
      setInboundAuthservId(undefined);
    }
  });

  it('adds no link, no mailto, no token and no address: the line is words only', () => {
    for (const mail of [MAIL, { ...MAIL, lang: 'en' }, NOTE, BILINGUAL]) {
      const out = renderFollowupMail(mail, { replyTo: 'inbox@reply.test', brand: 'Ludy', stopLine: true });
      expect(out.html).not.toContain('href=');
      expect(out.html + out.text).not.toContain('mailto:');
      expect(out.html + out.text).not.toMatch(/unsubscribe|https?:\/\//i);
      // The Reply-To address is a header, never printed in the body.
      expect(out.html + out.text).not.toContain('inbox@reply.test');
    }
  });
});

const escapeForHtml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// (#12170) The From of the follow-up: the org's own verified sender domain when it has one, else nothing (the deployment's sender, as before).
describe('followupMailTemplate: the org sender', () => {
  const SENDER = { address: 'no-reply@example.com', name: 'Công ty A', domain: 'example.com', senderDomainId: '00000000-0000-4000-8000-0000000000d1', dkimSelector: 'ludy1' };
  const input = (query?: MailTemplateInput['query']): MailTemplateInput => ({
    orgId: '00000000-0000-4000-8000-0000000000a1',
    messageId: '00000000-0000-4000-8000-0000000000b1',
    subject: 'Cảm ơn buổi họp',
    payload: MAIL,
    publicUrl: 'https://ludy.test',
    inboundAddress: null,
    conversationAddress: 'inbox@reply.test',
    brand: 'Ludy',
    execute: async () => ({}) as never,
    ...(query ? { query } : {}),
  });
  const FROM_KEYS = ['fromName', 'fromAddress', 'senderDomainId', 'dkimSelector'] as const;

  it('sends from the verified domain with its DKIM selector, and changes nothing else of the mail', async () => {
    const calls: Array<[string, unknown]> = [];
    const out = await followupMailTemplate.render(input((async (name: string, args: unknown) => (calls.push([name, args]), { sender: SENDER })) as MailTemplateInput['query']));
    const plain = await followupMailTemplate.render(input());
    expect(calls).toEqual([['email.sender.transactional_from', {}]]);
    expect(out).toMatchObject({ fromName: 'Công ty A', fromAddress: 'no-reply@example.com', senderDomainId: SENDER.senderDomainId, dkimSelector: 'ludy1', replyTo: 'inbox@reply.test' });
    // The subject, the text, the html and the Reply-To are the same with and without the org's domain.
    expect({ subject: out?.subject, text: out?.text, html: out?.html, replyTo: out?.replyTo }).toEqual({ subject: plain?.subject, text: plain?.text, html: plain?.html, replyTo: plain?.replyTo });
  });

  it('carries no From when the org has no verified domain, the module is not there, the read fails or the answer is not the shape', async () => {
    const cases: Array<[string, MailTemplateInput['query'] | undefined]> = [
      ['no verified domain', (async () => ({ sender: null })) as MailTemplateInput['query']],
      ['no query function', undefined],
      ['the read throws (the Email app is not installed)', (async () => { throw new Error('UNKNOWN_QUERY'); }) as MailTemplateInput['query']],
      ['an answer that is not the shape', (async () => ({ sender: { address: 'x@example.com' } })) as MailTemplateInput['query']],
      ['a null answer', (async () => null) as MailTemplateInput['query']],
    ];
    for (const [why, query] of cases) {
      const out = await followupMailTemplate.render(input(query));
      expect(out, why).not.toBeNull();
      for (const key of FROM_KEYS) expect(out, `${why}: ${key}`).not.toHaveProperty(key);
    }
  });

  it('is the only code of the kernel that reads it: no other mail source changes', () => {
    const dir = fileURLToPath(new URL('../src/', import.meta.url));
    const readers = (readdirSync(dir, { recursive: true, encoding: 'utf8' }) as string[])
      .filter((f) => f.endsWith('.ts') && readFileSync(`${dir}${f}`, 'utf8').includes('email.sender.transactional_from'))
      .map((f) => f.split('\\').join('/'));
    expect(readers).toEqual(['followup-mail.ts']);
  });

  it('takes no input: the local part is not the caller to choose (the query reads nothing but the org)', () => {
    expect(zEmailTransactionalFromInput.safeParse({}).success).toBe(true);
    expect(zEmailTransactionalFromInput.safeParse({ localPart: 'ceo' }).success).toBe(false);
    expect(zEmailTransactionalFromInput.safeParse({ domain: 'example.com' }).success).toBe(false);
  });
});
