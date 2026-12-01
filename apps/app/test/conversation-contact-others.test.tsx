// SPDX-License-Identifier: AGPL-3.0-only
// The rows of "Hội thoại khác của khách này" in the Inbox's contact panel (#3722, Engage audit IN-13), rendered on the server in both languages: two threads
// of the same customer on the same channel read differently (the first words of the last message, or an email thread's subject), an unread one carries a
// dot named for a screen reader, a thread with no text says so, an older answer without the new fields still renders, and the row keeps the phone tap target.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { CONVERSATION_OTHER_PREVIEW_CHARS, zConversationOther, type ConversationOther } from '@ludy/kernel-contract';
import { ContactOtherRow, otherThreadText } from '../src/components/conversation-contact-others.tsx';
import { catalog } from '../src/i18n/runtime.ts';

const other = (over: Partial<ConversationOther>): ConversationOther => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'direct',
  status: 'new',
  channel: { connectionId: '00000000-0000-4000-8000-0000000000aa', provider: 'facebook', displayName: 'Trang Bán Hàng' },
  lastMessageAt: null,
  ...over,
});

const render = (o: ConversationOther, locale: 'vi' | 'en') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <ul>
        <ContactOtherRow other={o} onOpen={() => undefined} />
      </ul>
    </IntlProvider>,
  );

describe('the other threads of a customer in the contact panel (#3722)', () => {
  it('tells two threads of the same customer on the same channel apart by the first words of their last message', () => {
    const a = render(other({ preview: 'Cho mình hỏi giá áo thun', unread: false }), 'vi');
    const b = render(other({ id: '00000000-0000-4000-8000-000000000002', preview: 'Đơn hàng hôm qua chưa tới', unread: false }), 'vi');
    expect(a).toContain('Cho mình hỏi giá áo thun');
    expect(a).not.toContain('Đơn hàng hôm qua chưa tới');
    expect(b).toContain('Đơn hàng hôm qua chưa tới');
  });

  it('shows an email thread by its subject, and a message preview for the other kinds even when a subject came along', () => {
    const mail = other({ kind: 'email', subject: 'Báo giá tháng 12', preview: 'Chào anh, em gửi lại', unread: false });
    expect(otherThreadText(mail)).toBe('Báo giá tháng 12');
    expect(render(mail, 'vi')).toContain('Báo giá tháng 12');
    expect(otherThreadText(other({ kind: 'direct', subject: 'không dùng', preview: 'Nhắn riêng' }))).toBe('Nhắn riêng');
    // An email with no subject falls back to the preview.
    expect(otherThreadText(other({ kind: 'email', subject: null, preview: 'Thư không tiêu đề' }))).toBe('Thư không tiêu đề');
  });

  it('marks an unread thread with a dot that has a label in both languages, not colour only, and no dot when read', () => {
    for (const [locale, label] of [
      ['vi', 'Chưa đọc'],
      ['en', 'Unread'],
    ] as const) {
      const html = render(other({ preview: 'Còn hàng không shop?', unread: true }), locale);
      expect(html).toContain('data-testid="contact-other-unread"');
      expect(html).toMatch(new RegExp(`role="img" aria-label="${label}"`));
      expect(html).toContain('font-semibold');
    }
    const read = render(other({ preview: 'Còn hàng không shop?', unread: false }), 'vi');
    expect(read).not.toContain('contact-other-unread');
    expect(read).not.toContain('Chưa đọc');
  });

  it('says a thread has no text in both languages, and an older answer without the new fields still renders the row', () => {
    expect(render(other({ preview: '', unread: false }), 'vi')).toContain('(không có nội dung)');
    expect(render(other({ preview: '', unread: false }), 'en')).toContain('(no text)');
    const old = render(other({}), 'vi');
    expect(old).toContain('Trang Bán Hàng');
    expect(old).not.toContain('contact-other-text');
    expect(old).not.toContain('contact-other-unread');
  });

  it('keeps the 44 px tap target on a phone and the contract caps the preview length', () => {
    expect(render(other({ preview: 'x' }), 'vi')).toContain('max-sm:min-h-11');
    expect(zConversationOther.safeParse(other({ preview: 'a'.repeat(CONVERSATION_OTHER_PREVIEW_CHARS) })).success).toBe(true);
    expect(zConversationOther.safeParse(other({ preview: 'a'.repeat(CONVERSATION_OTHER_PREVIEW_CHARS + 1) })).success).toBe(false);
  });
});
