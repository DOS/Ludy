// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox card of what an AI coworker asks to do (E4 #3863): the text exactly as sent, as plain text and not as markup, marked as not trusted, who asked, that nothing has happened yet, and the words of the kind
// in both languages.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EngageProposalView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: unknown }) => children }));
// engage-proposal-card imports CoworkerAttribution, which reads coworker names from the chart: no network here.
vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, errorMessage: (e: unknown) => String(e) }));
vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

const { EngageProposalCard, EngageProposalHiddenCard, engageApproveKey } = await import('../src/components/engage-proposal-card.tsx');

const engage: EngageProposalView = {
  command: 'kernel.conversation.reply_approved',
  about: [
    { label: 'channel', value: 'facebook_page: Tiệm Bánh B' },
    { label: 'contact', value: 'Trần Thị Khách' },
    { label: 'customerMessage', value: 'Giá bao nhiêu vậy shop?' },
  ],
  fields: [
    { key: 'conversationId', value: 'c-1', long: false },
    { key: 'body', value: 'Dạ 100k ạ <script>alert(1)</script>\nCảm ơn bạn', long: true },
    { key: 'unknownKey', value: 'x', long: false },
  ],
};
// useFormat() follows the app's active locale, not the IntlProvider: pin it and provide it through the app's own provider, so the money and times in the markup are in the rendered language on every runtime.
const render = (locale: 'vi' | 'en', status = 'pending', shown: EngageProposalView = engage, kind = 'kernel.conversation_reply') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <EngageProposalCard engage={shown} kind={kind} status={status} client={{ client: 'Dy', host: 'dy.example.org' }} slug="acme" />
      </IntlProvider>
    </I18nProvider>,
  );
};
const withAbout = (about: EngageProposalView['about']): EngageProposalView => ({ ...engage, about });

// The card shows a time in the reader's own clock: the test reads it as Vietnam does, whatever zone the runner has.
const RUNNER_TZ = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Ho_Chi_Minh';
});
afterAll(() => {
  if (RUNNER_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = RUNNER_TZ;
});

describe('the card of an AI coworker\'s ask', () => {
  it('shows the text as plain text, never as markup, with who asked and a plain statement that nothing happened yet', () => {
    const html = render('vi');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Gửi câu trả lời này cho khách');
    expect(html).toContain('Nội dung sẽ gửi');
    expect(html).toContain('Do một ứng dụng AI bên ngoài viết');
    expect(html).toContain('Dy');
    expect(html).toContain('dy.example.org');
    expect(html).toContain('Chưa có gì xảy ra');
    // Who and what it is about, read from the thread.
    expect(html).toContain('Trần Thị Khách');
    expect(html).toContain('Khách đã viết');
    expect(html).toContain('Giá bao nhiêu vậy shop?');
    // A key the card has no words for shows as it is.
    expect(html).toContain('unknownKey');
  });

  it('says the same in English', () => {
    const html = render('en');
    expect(html).toContain('Send this reply to the customer');
    expect(html).toContain('Text to send');
    expect(html).toContain('Written by an outside AI app');
    expect(html).toContain('Nothing has happened yet');
  });

  it('says what is true once it is decided: done, rejected or closed, never "nothing has happened yet"', () => {
    expect(render('en', 'executed')).toContain('Approved and done');
    expect(render('en', 'rejected')).toContain('Rejected: nothing was done');
    expect(render('en', 'expired')).toContain('This ask is closed');
    for (const status of ['executed', 'rejected', 'expired']) expect(render('en', status)).not.toContain('Nothing has happened yet');
    expect(render('vi', 'pending')).toContain('Ứng dụng AI bên ngoài: không đáng tin');
  });

  it('says what a booking, a quote, a post and a launch are about, in both languages', () => {
    const booking = withAbout([
      { label: 'guest', value: 'Nguyễn Văn Khách' },
      { label: 'guestEmail', value: 'khach@example.test' },
      { label: 'eventType', value: 'Tư vấn thuế' },
      { label: 'bookingTime', value: '2026-12-01T02:00:00Z' },
    ]);
    const quote = withAbout([
      { label: 'quote', value: 'BG-2026-0007' },
      { label: 'quoteStatus', value: 'sent' },
      { label: 'quoteTotal', value: '3300000.0000' },
      { label: 'party', value: 'Công ty Khách' },
      { label: 'partyEmail', value: 'khach@example.test' },
    ]);
    const post = withAbout([
      { label: 'post', value: 'Khuyến mãi tháng 12' },
      { label: 'channels', value: 'Kênh thử, Kênh hai' },
    ]);
    const launch = withAbout([
      { label: 'launch', value: 'Khuyến mãi Tết' },
      { label: 'adAccount', value: 'Tài khoản Tiệm Bánh' },
      { label: 'launchState', value: 'live' },
      { label: 'launchBudget', value: '100000 VND' },
      { label: 'launchEnds', value: '2026-12-10' },
    ]);
    const words = {
      vi: [
        ['Khách đặt lịch', 'Email của khách', 'Loại cuộc hẹn', 'Giờ đang đặt'],
        ['Báo giá', 'Trạng thái báo giá', 'Tổng báo giá', 'Khách hàng', 'Email khách hàng đã lưu', 'Đã gửi'],
        ['Bài đăng', 'Kênh'],
        ['Chiến dịch', 'Tài khoản quảng cáo', 'Trạng thái chiến dịch', 'Ngân sách ngày đang giữ', 'Hiện kết thúc vào', 'Đang chạy'],
      ],
      en: [
        ['Guest', 'Guest email', 'Meeting type', 'Booked time now'],
        ['Quote', 'Quote status', 'Quote total', 'Customer', 'Customer email on file', 'Sent'],
        ['Post', 'Channels'],
        ['Campaign', 'Ad account', 'Campaign state', 'Daily budget held', 'Ends now on', 'Running'],
      ],
    } as const;
    for (const locale of ['vi', 'en'] as const) {
      const shown = [booking, quote, post, launch].map((about, i) => render(locale, 'pending', about, ['crm.booking_move', 'crm.quote_send', 'social.post_submit', 'ads.budget_lower'][i]));
      shown.forEach((html, i) => {
        for (const word of words[locale][i] ?? []) expect(html, `${locale} ${word}`).toContain(word);
        // No message key shows through for a missing translation.
        expect(html, locale).not.toContain('engageAbout');
      });
      // The values, the booking time in the reader's own clock beside the instant, and an unknown state as it is.
      expect(shown[0]).toContain('Nguyễn Văn Khách');
      expect(shown[0]).toContain('2026-12-01T02:00:00Z');
      expect(shown[0]).toMatch(/09:00/);
      // Money is grouped as the locale writes it, never the database text (#8200).
      expect(shown[1]).toContain(locale === 'vi' ? '3.300.000' : '3,300,000');
      expect(shown[1]).not.toContain('3300000');
      expect(shown[3]).toContain(locale === 'vi' ? '100.000' : '100,000');
      expect(shown[3]).not.toContain('100000 VND');
    }
    expect(render('en', 'pending', withAbout([{ label: 'launchState', value: 'odd_state' }]))).toContain('odd_state');
  });

  it('quote accept: names the action, shows the cited customer message and the verdict of the citation check in both languages', () => {
    const about = (state: string) =>
      withAbout([
        { label: 'quote', value: 'BG-2026-0007' },
        { label: 'customerMessage', value: 'Đồng ý nhé, chốt giúp mình' },
        { label: 'citationState', value: state },
      ]);
    const words = {
      vi: { kind: 'Ghi nhận khách đã chấp nhận báo giá này', label: 'Tin nhắn của khách mà AI dẫn ra', ok: 'viết sau lần gửi báo giá', wrong: 'Không nằm trong cuộc trò chuyện của khách này' },
      en: { kind: 'Record that the customer accepted this quote', label: 'Customer message the AI cites', ok: 'written after the quote was sent', wrong: 'Not in this customer' },
    } as const;
    for (const locale of ['vi', 'en'] as const) {
      const ok = render(locale, 'pending', about('ok'), 'crm.quote_accept');
      expect(ok, locale).toContain(words[locale].kind);
      expect(ok, locale).toContain(words[locale].label);
      expect(ok, locale).toContain(words[locale].ok);
      expect(ok, locale).toContain('Đồng ý nhé, chốt giúp mình');
      expect(render(locale, 'pending', about('wrong_thread'), 'crm.quote_accept'), locale).toContain(words[locale].wrong);
      expect(ok, locale).not.toContain('engageAbout');
    }
  });

  it('says in words which waiting ad change a cancel is about: its kind, its state and what it would set, in both languages (#4181)', () => {
    const cancel = { command: 'ads.manage.cancel_approved', fields: [{ key: 'changeId', value: '7d1f', long: false }], about: [
      { label: 'launch', value: 'Khuyến mãi Tết' },
      { label: 'changeKind', value: 'budget_raise' },
      { label: 'changeState', value: 'queued' },
      { label: 'changeTo', value: '150000 VND' },
    ] } satisfies EngageProposalView;
    const vi = render('vi', 'pending', cancel, 'ads.manage_cancel');
    for (const word of ['Hủy một thay đổi đang chờ', 'Loại thay đổi', 'Thay đổi đang chờ (mã)', 'Tăng ngân sách ngày', 'Trạng thái của thay đổi', 'Đang chờ chạy', 'Điều nó sẽ đặt', '150.000']) expect(vi, word).toContain(word);
    const en = render('en', 'pending', cancel, 'ads.manage_cancel');
    for (const word of ['Cancel a waiting change', 'Kind of change', 'Waiting change (reference)', 'Raise the daily budget', 'State of the change', 'Waiting to start', 'What it would set', '150,000']) expect(en, word).toContain(word);
    for (const html of [vi, en]) expect(html).not.toContain('engageAbout');
    // A resume's part of the ad is in words, never the raw slot.
    const resume = { ...cancel, about: [{ label: 'changeKind', value: 'resume' }, { label: 'changeTo', value: 'ad_1' }] } satisfies EngageProposalView;
    expect(render('en', 'pending', resume, 'ads.manage_cancel')).toContain('Ad 1');
    expect(render('vi', 'pending', resume, 'ads.manage_cancel')).toContain('Quảng cáo 1');
    expect(render('en', 'pending', resume, 'ads.manage_cancel')).not.toContain('>ad_1<');
    // A kind the card has no words for shows as it is.
    expect(render('en', 'pending', withAbout([{ label: 'changeKind', value: 'odd_kind' }]), 'ads.manage_cancel')).toContain('odd_kind');
  });
});

describe('the follow-up task card (#4148)', () => {
  const task = {
    command: 'kernel.conversation.follow_up_approved',
    fields: [
      { key: 'conversationId', value: '7d1f', long: false },
      { key: 'title', value: 'Gửi báo giá 20 hộp cho chị Lan', long: false },
      { key: 'assigneePositionId', value: '9c2e', long: false },
      { key: 'due', value: '2030-01-15T16:59:00.000Z', long: false },
    ],
    about: [{ label: 'contact', value: 'Trần Thị Khách' }, { label: 'assignee', value: 'Lịch hẹn' }],
  } satisfies EngageProposalView;
  it('says in words that a task for the team is being asked, the seat that gets it and the due day in the reader\'s clock, in both languages', () => {
    const vi = render('vi', 'pending', task, 'kernel.conversation_follow_up');
    for (const word of ['Tạo công việc này cho nhóm', 'Tiêu đề công việc', 'Vị trí nhận công việc', 'Hạn', 'Gửi báo giá 20 hộp cho chị Lan', 'Lịch hẹn', '2030-01-15T16:59:00.000Z']) expect(vi, word).toContain(word);
    const en = render('en', 'pending', task, 'kernel.conversation_follow_up');
    for (const word of ['Create this task for the team', 'Task title', 'Seat that gets the task', 'Due', 'Gửi báo giá 20 hộp cho chị Lan']) expect(en, word).toContain(word);
    // No seat named: the card says who gets it in words, never a bare null.
    const root = { ...task, fields: task.fields.map((f) => (f.key === 'assigneePositionId' ? { ...f, value: 'null' } : f)) } satisfies EngageProposalView;
    expect(render('en', 'pending', root, 'kernel.conversation_follow_up')).toContain('the owner at the root of the chart');
    expect(render('vi', 'pending', root, 'kernel.conversation_follow_up')).toContain('chủ sở hữu ở gốc sơ đồ tổ chức');
    for (const html of [vi, en]) {
      expect(html).not.toContain('engageAbout');
      expect(html).not.toContain('engageKinds');
      expect(html).not.toContain('engageField');
    }
  });

  it('tells the approver that every member reads the task title, on this kind of card only (#4370)', () => {
    const en = render('en', 'pending', task, 'kernel.conversation_follow_up');
    expect(en).toContain('data-testid="engage-followup-visible"');
    expect(en).toContain('Every member of the company can read this task and its title');
    const vi = render('vi', 'pending', task, 'kernel.conversation_follow_up');
    expect(vi).toContain('Mọi thành viên trong công ty đều đọc được công việc này');
    expect(vi).not.toMatch(/trợ lý/i);
    // Another kind of ask has no such line, and the key shows as words, never as a key.
    const other = render('en', 'pending', { command: 'kernel.conversation.hide_approved', fields: [{ key: 'hidden', value: 'true', long: false }], about: [] } satisfies EngageProposalView, 'kernel.conversation_hide');
    expect(other).not.toContain('engage-followup-visible');
    for (const html of [en, vi]) expect(html).not.toContain('engageFollowUpVisible');
  });

  it('says in words that the seat is archived or paused, so the approver sees it before approving (#4370)', () => {
    const archived = { ...task, about: [...task.about, { label: 'assigneeState', value: 'archived' }] } satisfies EngageProposalView;
    const en = render('en', 'pending', archived, 'kernel.conversation_follow_up');
    expect(en).toContain('State of that seat');
    expect(en).toContain('approving will fail');
    const vi = render('vi', 'pending', archived, 'kernel.conversation_follow_up');
    expect(vi).toContain('Trạng thái của vị trí đó');
    expect(vi).toContain('Đã ngừng sử dụng');
    const paused = { ...task, about: [...task.about, { label: 'assigneeState', value: 'paused' }] } satisfies EngageProposalView;
    expect(render('en', 'pending', paused, 'kernel.conversation_follow_up')).toContain('Paused');
    for (const html of [vi, en]) expect(html).not.toContain('engageAbout');
  });
});

describe('the booking create card (#6576)', () => {
  const bookingCreate = {
    command: 'crm.booking.create_approved',
    fields: [
      { key: 'eventTypeId', value: 'et-1', long: false },
      { key: 'partyId', value: 'p-1', long: false },
      { key: 'startsAt', value: '2026-12-01T02:00:00Z', long: false },
      { key: 'note', value: 'Trao đổi hợp đồng', long: false },
    ],
    about: [
      { label: 'party', value: 'Công ty Khách' },
      { label: 'partyEmail', value: 'khach@example.test' },
      { label: 'eventType', value: 'Tư vấn thuế' },
    ],
  } satisfies EngageProposalView;

  it('says in words that a booking is being created for a contact, its time in the reader\'s clock, and links to bookings in both languages', () => {
    const vi = render('vi', 'pending', bookingCreate, 'crm.booking_create');
    for (const word of ['Đặt lịch hẹn này cho khách hàng', 'Loại cuộc hẹn', 'Khách hàng', 'Giờ bắt đầu', 'Ghi chú', 'Công ty Khách', 'khach@example.test', 'Tư vấn thuế', '2026-12-01T02:00:00Z', 'Mở lịch hẹn']) {
      expect(vi, word).toContain(word);
    }
    expect(vi).toMatch(/09:00/);
    const en = render('en', 'pending', bookingCreate, 'crm.booking_create');
    for (const word of ['Create a booking for this customer', 'Meeting type', 'Customer', 'Start time', 'Note', 'Công ty Khách', 'khach@example.test', 'Tư vấn thuế', '2026-12-01T02:00:00Z', 'Open the bookings']) {
      expect(en, word).toContain(word);
    }
    expect(en).toMatch(/09:00/);
    for (const html of [vi, en]) {
      expect(html).not.toContain('engageAbout');
      expect(html).not.toContain('engageKinds');
      expect(html).not.toContain('engageField');
    }
  });
});

describe('the Email campaign send card (#6441)', () => {
  const send = (withTime: boolean): EngageProposalView => ({
    command: 'email.campaign.schedule_approved',
    fields: [{ key: 'id', value: '7d1f', long: false }, ...(withTime ? [{ key: 'sendAt', value: '2030-01-15T02:00:00.000Z', long: false }] : [])],
    about: [
      { label: 'campaign', value: 'Khuyến mãi cuối năm' },
      { label: 'campaignSubject', value: 'Ưu đãi cuối năm cho bạn' },
      { label: 'campaignState', value: 'approved' },
      { label: 'campaignRevision', value: '3' },
      { label: 'campaignAudience', value: 'Tệp khách quen' },
      { label: 'campaignTopic', value: 'Bản tin tháng' },
      { label: 'campaignAi', value: 'yes' },
    ],
  });

  it('says in words what approving does, the campaign, its audience and topic, its state and that an AI wrote it, in both languages, with no bare key', () => {
    const vi = render('vi', 'pending', send(true), 'email.campaign_schedule');
    for (const word of ['Gửi chiến dịch email này', 'Chiến dịch', 'Khuyến mãi cuối năm', 'Gửi tới (tệp khách hàng)', 'Tệp khách quen', 'Bản tin tháng', 'Đã duyệt', 'Bản hiện tại của chiến dịch', 'Mã chiến dịch', 'Do AI soạn', 'Có', 'Gửi lúc', 'thư đã gửi đi thì không thu lại được', 'Mở màn hình Email']) expect(vi, word).toContain(word);
    const en = render('en', 'pending', send(true), 'email.campaign_schedule');
    for (const word of ['Send this Email campaign', 'Goes to (audience)', 'Tệp khách quen', 'Approved', 'Revision as it stands now', 'Campaign id', 'Written by AI', 'Send at', 'cannot be taken back', 'Open the Email screen']) expect(en, word).toContain(word);
    // The time the AI named is shown in the reader\'s clock beside what it wrote.
    expect(en).toContain('2030-01-15T02:00:00.000Z');
    for (const html of [vi, en]) {
      expect(html).not.toContain('engageAbout');
      expect(html).not.toContain('engageKinds');
      expect(html).not.toContain('engageField');
      expect(html).not.toContain('engageEmail');
    }
  });

  it('names the payload key `id` a campaign id on the Email send card only, and shows it as it is on any other card', () => {
    const other: EngageProposalView = { command: 'social.post.submit_approved', fields: [{ key: 'id', value: '7d1f', long: false }], about: [] };
    const html = render('en', 'pending', other, 'social.post_submit');
    expect(html).not.toContain('Campaign id');
    expect(html).toContain('>id<');
    expect(render('en', 'pending', send(true), 'email.campaign_schedule')).toContain('Campaign id');
  });

  it('says it goes out as soon as the approver approves when the AI named no time, and not when it named one', () => {
    const none = render('en', 'pending', send(false), 'email.campaign_schedule');
    expect(none).toContain('data-testid="engage-email-now"');
    expect(none).toContain('goes out as soon as you approve');
    expect(render('vi', 'pending', send(false), 'email.campaign_schedule')).toContain('được gửi ngay khi bạn duyệt');
    expect(render('en', 'pending', send(true), 'email.campaign_schedule')).not.toContain('engage-email-now');
    // Another kind of ask has neither line.
    expect(render('en')).not.toContain('engage-email-send');
  });
  it('renders localized server-owned labels for crm.order_shipment_create (#6823, #8195) in both languages even for a minimal { orderId, shipmentId } proposal', () => {
    const shipmentAsk: EngageProposalView = {
      command: 'crm.order.shipment_create_approved',
      about: [
        { label: 'order', value: 'DH-2026-0001' },
        { label: 'party', value: 'Khach A' },
        { label: 'carrier', value: 'GHN' },
        { label: 'quotedFee', value: '32500.00 VND (2026-12-12T03:00:00.000Z)' },
        { label: 'shipmentRecipient', value: 'Nguyen Van A' },
        { label: 'shipmentPhone', value: '0901234567' },
        { label: 'shipmentAddress', value: '123 Le Loi, Q1' },
        { label: 'shipmentCod', value: '250000.00 VND' },
        { label: 'shipmentWeight', value: '750 g' },
      ],
      fields: [
        { key: 'orderId', value: 'o-1', long: false },
        { key: 'shipmentId', value: 's-1', long: false },
      ],
    };
    const vi = render('vi', 'pending', shipmentAsk, 'crm.order_shipment_create');
    expect(vi).toContain('Tạo vận đơn từ đơn hàng đã xác nhận');
    expect(vi).toContain('DH-2026-0001');
    // Money is grouped, the quote's time stays beside it.
    expect(vi).toContain('32.500');
    expect(vi).toContain('(2026-12-12T03:00:00.000Z)');
    expect(vi).not.toContain('32500.00');
    expect(vi).toContain('Phí vận chuyển báo giá (từ hệ thống)');
    expect(vi).toContain('Người nhận (theo báo phí)');
    expect(vi).toContain('Nguyen Van A');
    expect(vi).toContain('0901234567');
    expect(vi).toContain('123 Le Loi, Q1');
    expect(vi).toContain('250.000');
    expect(vi).not.toContain('250000.00');
    expect(vi).toContain('750 g');
    const en = render('en', 'pending', shipmentAsk, 'crm.order_shipment_create');
    expect(en).toContain('Create a shipment from a confirmed sales order');
    expect(en).toContain('Quoted shipping fee (server quote)');
    expect(en).toContain('Recipient (from shipping quote)');
    expect(en).toContain('COD amount (from shipping quote)');
    expect(en).toContain('Delivery address (from shipping quote)');
    expect(en).toContain('Parcel weight (from shipping quote)');
    expect(en).toContain('250,000');
  });

  it('renders localized labels for crm.sales_order_deliver and crm.sales_order_cancel (#8176) in both languages', () => {
    const deliverAsk: EngageProposalView = {
      command: 'crm.sales_order.deliver_approved',
      about: [
        { label: 'order', value: 'DH-2026-0002' },
        { label: 'party', value: 'Khach B' },
      ],
      fields: [
        { key: 'orderId', value: 'o-2', long: false },
        { key: 'lineNo', value: '1', long: false },
        { key: 'quantity', value: '1.5', long: false },
        { key: 'deliveredOn', value: '2026-12-12', long: false },
      ],
    };
    const cancelAsk: EngageProposalView = {
      command: 'crm.sales_order.cancel_approved',
      about: [
        { label: 'order', value: 'DH-2026-0002' },
        { label: 'party', value: 'Khach B' },
      ],
      fields: [
        { key: 'orderId', value: 'o-2', long: false },
        { key: 'version', value: '1', long: false },
        { key: 'reason', value: 'GHN hoan hang', long: false },
      ],
    };
    const viDeliver = render('vi', 'pending', deliverAsk, 'crm.sales_order_deliver');
    expect(viDeliver).toContain('Đánh dấu dòng đơn hàng đã giao');
    expect(viDeliver).toContain('Dòng hàng số');
    expect(viDeliver).toContain('Số lượng');
    expect(viDeliver).toContain('Ngày giao hàng');
    const enDeliver = render('en', 'pending', deliverAsk, 'crm.sales_order_deliver');
    expect(enDeliver).toContain('Mark a sales order line delivered');
    expect(enDeliver).toContain('Order line number');
    expect(enDeliver).toContain('Quantity');
    expect(enDeliver).toContain('Delivery date');
    expect(enDeliver).not.toContain('engage-deliver-full-remaining');
    const deliverFullRemainingAsk: EngageProposalView = {
      ...deliverAsk,
      fields: deliverAsk.fields.filter((f) => f.key !== 'quantity'),
    };
    const enFullRemaining = render('en', 'pending', deliverFullRemainingAsk, 'crm.sales_order_deliver');
    expect(enFullRemaining).toContain('engage-deliver-full-remaining');
    expect(enFullRemaining).toContain('full remaining quantity');
    const viFullRemaining = render('vi', 'pending', deliverFullRemainingAsk, 'crm.sales_order_deliver');
    expect(viFullRemaining).toContain('engage-deliver-full-remaining');
    expect(viFullRemaining).toContain('toàn bộ số lượng còn lại');
    const viCancel = render('vi', 'pending', cancelAsk, 'crm.sales_order_cancel');
    expect(viCancel).toContain('Hủy đơn hàng đã xác nhận');
    expect(viCancel).toContain('Lý do hủy');
    const enCancel = render('en', 'pending', cancelAsk, 'crm.sales_order_cancel');
    expect(enCancel).toContain('Cancel a confirmed sales order');
    expect(enCancel).toContain('Cancellation reason');
  });

  it('renders server-owned order, notice type, consent state, and VND cost for crm.order_zns_notify (#8178)', () => {
    const znsAsk: EngageProposalView = {
      command: 'crm.order.zns_notify_approved',
      about: [
        { label: 'order', value: 'DH-2026-0009' },
        { label: 'party', value: 'Khach ZNS' },
        { label: 'noticeType', value: 'order_shipped' },
        { label: 'znsConsent', value: 'proven:...567' },
        { label: 'znsCost', value: '350.00 VND' },
      ],
      fields: [
        { key: 'orderId', value: 'o-9', long: false },
        { key: 'noticeType', value: 'order_shipped', long: false },
      ],
    };
    const viZns = render('vi', 'pending', znsAsk, 'crm.order_zns_notify');
    expect(viZns).toContain('Gửi một thông báo đơn hàng qua Zalo ZNS theo mẫu đã duyệt');
    expect(viZns).toContain('DH-2026-0009');
    expect(viZns).toContain('Đã gửi hàng');
    expect(viZns).toContain('Đã có xác minh đồng ý trên hệ thống (...567)');
    expect(viZns).toContain('350.00 VND');
    const enZns = render('en', 'pending', znsAsk, 'crm.order_zns_notify');
    expect(enZns).toContain('Send a one-off Zalo ZNS order notice from the approved template');
    expect(enZns).toContain('Order shipped');
    expect(enZns).toContain('Proven consent on file (...567)');
    expect(enZns).toContain('350.00 VND');
  });

  it('renders server-owned order, notice type, PDPL consent state, template preview, and VND cost for crm.whatsapp_template_send (#9795)', () => {
    const waAsk: EngageProposalView = {
      command: 'crm.whatsapp.template_send_approved',
      about: [
        { label: 'order', value: 'SO-2026-0042' },
        { label: 'party', value: 'Khach WA' },
        { label: 'whatsappNoticeType', value: 'payment_receipt' },
        { label: 'whatsappTemplate', value: 'Biên nhận thanh toán' },
        { label: 'whatsappTemplatePreview', value: 'Đã nhận {{3}} cho đơn {{4}}' },
        { label: 'whatsappConsent', value: 'proven:...543' },
        { label: 'whatsappCost', value: '350.00 VND' },
      ],
      fields: [
        { key: 'orderId', value: '00000000-0000-4000-8000-000000000042', long: false },
        { key: 'noticeType', value: 'payment_receipt', long: false },
      ],
    };
    const viWa = render('vi', 'pending', waAsk, 'crm.whatsapp_template_send');
    expect(viWa).toContain('Gửi một thông báo WhatsApp Business theo mẫu cố định trong hạn mức tháng');
    expect(viWa).toContain('SO-2026-0042');
    expect(viWa).toContain('Biên nhận thanh toán');
    expect(viWa).toContain('Đã có đồng ý PDPL trên hệ thống (...543)');
    const enWa = render('en', 'pending', waAsk, 'crm.whatsapp_template_send');
    expect(enWa).toContain('Send a fixed WhatsApp Business outbound template notice within the monthly VND cap');
    expect(enWa).toContain('Payment receipt');
    expect(enWa).toContain('Proven PDPL consent on file (...543)');
  });

  it('renders kernel.party_fill_contact details and AI-filled unverified email/phone warnings on send cards (#8311)', () => {
    const fillAsk: EngageProposalView = {
      command: 'kernel.party.fill_contact_approved',
      about: [
        { label: 'party', value: 'Chị Lan' },
        { label: 'channel', value: 'facebook_page: Trang Bán Hàng' },
        { label: 'contact', value: 'Lan Nguyễn' },
        { label: 'customerMessage', value: 'Email của chị là lan@example.test, sđt 0900000001' },
        { label: 'threadLinkState', value: 'unlinked' },
        { label: 'fillEvidence', value: 'matched' },
      ],
      fields: [
        { key: 'partyId', value: '6f1c0000-0000-4000-8000-000000000001', long: false },
        { key: 'conversationId', value: '6f1c0000-0000-4000-8000-000000000002', long: false },
        { key: 'email', value: 'lan@example.test', long: false },
        { key: 'phone', value: '0900000001', long: false },
      ],
    };
    const viFill = render('vi', 'pending', fillAsk, 'kernel.party_fill_contact');
    expect(viFill).toContain('Bổ sung email hoặc số điện thoại còn thiếu của liên hệ từ hội thoại này');
    expect(viFill).toContain('Chưa gắn với liên hệ nào');
    expect(viFill).toContain('Có xuất hiện trong người gửi đã xác minh hoặc tin nhắn của khách trong hội thoại');
    expect(viFill).toContain('Email sẽ điền');
    expect(viFill).toContain('Số điện thoại sẽ điền');
    const enFill = render('en', 'pending', fillAsk, 'kernel.party_fill_contact');
    expect(enFill).toContain('Fill missing contact email or phone from this conversation');
    expect(enFill).toContain('Not yet linked to a contact');
    expect(enFill).toContain('Appears in the conversation&#x27;s verified sender or customer messages');

    const quoteWithUnverifiedEmail: EngageProposalView = {
      command: 'crm.quote.send_approved',
      about: [
        { label: 'quote', value: 'BG-2026-0011' },
        { label: 'party', value: 'Chị Lan' },
        { label: 'partyEmail', value: 'lan@example.test' },
        { label: 'contactEmailTrust', value: 'unverified' },
      ],
      fields: [
        { key: 'quoteId', value: '6f1c0000-0000-4000-8000-000000000007', long: false },
        { key: 'version', value: '1', long: false },
        { key: 'via', value: 'email', long: false },
      ],
    };
    const viQuote = render('vi', 'pending', quoteWithUnverifiedEmail, 'crm.quote_send');
    expect(viQuote).toContain('data-testid="engage-contact-email-unverified"');
    expect(viQuote).toContain('Địa chỉ email này do ứng dụng AI tự điền và chưa có người xác nhận');
    const enQuote = render('en', 'pending', quoteWithUnverifiedEmail, 'crm.quote_send');
    expect(enQuote).toContain('data-testid="engage-contact-email-unverified"');
    expect(enQuote).toContain('This email address was filled by an AI app and has not been confirmed by a person yet');

    const znsWithUnverifiedPhone: EngageProposalView = {
      command: 'crm.order.zns_notify_approved',
      about: [
        { label: 'order', value: 'DH-2026-0011' },
        { label: 'party', value: 'Chị Lan' },
        { label: 'contactPhoneTrust', value: 'unverified' },
      ],
      fields: [
        { key: 'orderId', value: '6f1c0000-0000-4000-8000-000000000009', long: false },
        { key: 'noticeType', value: 'order_confirmed', long: false },
      ],
    };
    const viZnsWarn = render('vi', 'pending', znsWithUnverifiedPhone, 'crm.order_zns_notify');
    expect(viZnsWarn).toContain('data-testid="engage-contact-phone-unverified"');
    expect(viZnsWarn).toContain('Số điện thoại này do ứng dụng AI tự điền và chưa có người xác nhận');
    const enZnsWarn = render('en', 'pending', znsWithUnverifiedPhone, 'crm.order_zns_notify');
    expect(enZnsWarn).toContain('data-testid="engage-contact-phone-unverified"');
    expect(enZnsWarn).toContain('This phone number was filled by an AI app and has not been confirmed by a person yet');
  });
});

describe('the plain card a member or a viewer sees instead (L4 of #4160)', () => {
  const hidden = (locale: 'vi' | 'en', status = 'pending', client: { client: string; host: string } | null = { client: 'Dy', host: 'dy.example.org' }) =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <EngageProposalHiddenCard status={status} client={client} />
      </IntlProvider>,
    );

  it('says it is an AI coworker\'s ask that only owners and admins see and decide, with who asked and what is true now, and shows no field', () => {
    const vi = hidden('vi');
    expect(vi).toContain('data-testid="engage-change-hidden"');
    expect(vi).toContain('Chỉ chủ sở hữu hoặc quản trị viên xem được chi tiết');
    expect(vi).toContain('dy.example.org');
    expect(vi).toContain('Chưa có gì xảy ra');
    expect(vi).not.toContain('engage-fields');
    expect(vi).not.toMatch(/trợ lý/i);
    const en = hidden('en');
    expect(en).toContain('Only owners and admins see the details');
    expect(en).not.toMatch(/assistant/i);
    expect(hidden('en', 'executed')).toContain('An owner or an admin approved it');
    expect(hidden('en', 'rejected')).toContain('nothing was done');
    expect(hidden('en', 'expired')).toContain('closed');
    expect(hidden('en', 'pending', null)).not.toContain('Asked by');
  });
});

// #8200: the card shows what a person reads, never a UUID, `true`/`false` or ungrouped database money, on every kind of ask, and the button names the act.
describe('typed renderers on every kind of card (#8200)', () => {
  const U = (n: number) => `6f1c0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const f = (key: string, value: string, long = false) => ({ key, value, long });
  const about = (...pairs: [EngageProposalView['about'][number]['label'], string][]): EngageProposalView['about'] => pairs.map(([label, value]) => ({ label, value }));
  // One realistic ask per kind: the payload as the database stores it (ids are UUIDs, amounts decimal strings, flags booleans), and the about block the kernel builds.
  const KINDS: { kind: string; view: EngageProposalView }[] = [
    { kind: 'kernel.conversation_reply', view: { command: 'kernel.conversation.reply_approved', about: about(['contact', 'Trần Thị Khách']), fields: [f('conversationId', U(1)), f('body', 'Dạ 100k ạ'), f('lastSeenSeq', '3'), f('queue', 'false'), f('draftId', U(2))] } },
    { kind: 'kernel.conversation_reply_privately', view: { command: 'kernel.conversation.reply_privately_approved', about: about(['contact', 'Trần Thị Khách']), fields: [f('messageId', U(3)), f('body', 'Dạ em nhắn riêng ạ')] } },
    { kind: 'kernel.conversation_hide', view: { command: 'kernel.conversation.hide_approved', about: about(['customerMessage', 'Spam link']), fields: [f('messageId', U(4)), f('hidden', 'true')] } },
    { kind: 'kernel.conversation_follow_up', view: { command: 'kernel.conversation.follow_up_approved', about: about(['contact', 'Trần Thị Khách'], ['assignee', 'Bán hàng']), fields: [f('conversationId', U(5)), f('title', 'Gọi lại chị Lan'), f('assigneePositionId', U(6))] } },
    { kind: 'kernel.party_fill_contact', view: { command: 'kernel.party.fill_contact_approved', about: about(['party', 'Chị Lan'], ['contact', 'Trần Thị Khách'], ['threadLinkState', 'unlinked'], ['fillEvidence', 'matched']), fields: [f('partyId', U(33)), f('conversationId', U(34)), f('email', 'lan@example.test'), f('phone', '0900 000 001')] } },
    { kind: 'crm.quote_send', view: { command: 'crm.quote.send_approved', about: about(['quote', 'BG-2026-0007'], ['quoteTotal', '32832000.0000'], ['party', 'Công ty Khách']), fields: [f('quoteId', U(7)), f('version', '2'), f('via', 'email'), f('to', 'khach@example.test')] } },
    { kind: 'crm.quote_accept', view: { command: 'crm.quote.accept_approved', about: about(['quote', 'BG-2026-0007'], ['customerMessage', 'Đồng ý nhé, chốt giúp mình'], ['citationState', 'ok']), fields: [f('quoteId', U(8)), f('version', '2'), f('messageId', U(9))] } },
    { kind: 'crm.event_type_create', view: { command: 'crm.event_type.create_approved', about: about(['eventType', 'Lịch hẹn Tiệm Nail Hoa'], ['bookingLink', '/-/b/tiem-nail-hoa/tiem-nail-hoa']), fields: [f('title', 'Lịch hẹn Tiệm Nail Hoa'), f('durationMin', '30'), f('minNoticeMin', '120'), f('horizonDays', '30')] } },
    { kind: 'crm.booking_create', view: { command: 'crm.booking.create_approved', about: about(['party', 'Công ty Khách'], ['eventType', 'Tư vấn thuế']), fields: [f('eventTypeId', U(10)), f('partyId', U(11)), f('startsAt', '2026-12-20T02:00:00Z')] } },
    { kind: 'crm.booking_move', view: { command: 'crm.booking.move_approved', about: about(['guest', 'Nguyễn Văn Khách'], ['bookingTime', '2026-12-18T02:00:00Z']), fields: [f('bookingId', U(12)), f('startsAt', '2026-12-20T02:00:00Z')] } },
    { kind: 'crm.booking_cancel', view: { command: 'crm.booking.cancel_approved', about: about(['guest', 'Nguyễn Văn Khách'], ['eventType', 'Tư vấn thuế']), fields: [f('bookingId', U(13))] } },
    { kind: 'crm.booking_rebook_invite', view: { command: 'crm.booking.rebook_invite_approved', about: about(['guest', 'Nguyễn Văn Khách'], ['eventType', 'Tư vấn thuế']), fields: [f('bookingId', U(33)), f('note', 'Mời anh chọn lại giờ thuận tiện hơn')] } },
    { kind: 'crm.booking_deposit_reminder_send', view: { command: 'crm.booking.send_deposit_reminder_approved', about: about(['guest', 'Nguyễn Văn Khách'], ['eventType', 'Tư vấn thuế'], ['paymentCode', 'LDYDL12345678']), fields: [f('bookingId', U(42)), f('note', 'Mời anh hoàn tất đặt cọc để giữ giờ hẹn')] } },
    { kind: 'crm.service_pack_renewal_send', view: { command: 'crm.service_pack.send_renewal_approved', about: about(['servicePack', 'Gói 10 buổi Pilates'], ['servicePackRemaining', '2/10'], ['servicePackExpiresAt', '2027-01-15'], ['party', 'Nguyễn Thị Khách']), fields: [f('packId', U(43)), f('subject', 'Nhắc gia hạn gói 10 buổi Pilates'), f('body', 'Gói còn 2/10 buổi, hết hạn 2027-01-15.', true), f('createQuote', 'true')] } },
    { kind: 'crm.group_session_waitlist_offer_send', view: { command: 'crm.group_session.send_waitlist_offer_approved', about: about(['groupSession', 'Workshop Gốm Thủ Công'], ['groupSessionStartsAt', '2027-02-10T02:00:00Z'], ['groupSessionCapacity', '9/10 (còn 1)'], ['guest', 'Nguyễn Thị Học Viên']), fields: [f('registrationId', U(44)), f('subject', 'Còn chỗ trống cho Workshop Gốm Thủ Công'), f('body', 'Hiện còn 1/10 chỗ trống, mời bạn xác nhận giữ chỗ.', true)] } },
    { kind: 'crm.gift_card_expiry_reminder_send', view: { command: 'crm.gift_card.send_expiry_reminder_approved', about: about(['giftCard', 'GC-TET2027'], ['giftCardBalance', '500000.00 VND'], ['giftCardExpiresAt', '2027-01-31'], ['party', 'Nguyễn Thị Khách']), fields: [f('giftCardId', U(44)), f('subject', 'Nhắc sử dụng thẻ quà tặng GC-TET2027'), f('body', 'Thẻ quà tặng còn 500.000 đ, hết hạn 2027-01-31.', true)] } },
    { kind: 'crm.affiliate_settlement_notice_send', view: { command: 'crm.affiliate.send_settlement_notice_approved', about: about(['affiliatePartner', 'KOC_LAN (10%)'], ['statementMonth', '2027-06'], ['party', 'Nguyễn Thị Lan']), fields: [f('affiliatePartnerId', U(45)), f('statementMonth', '2027-06'), f('expectedNetPayableVnd', '1500000'), f('subject', 'Đối soát hoa hồng CTV tháng 2027-06'), f('body', 'Tổng hoa hồng ròng kỳ 2027-06 là 1.500.000 đ.', true)] } },
    { kind: 'crm.lifecycle_reminder_send', view: { command: 'crm.lifecycle.send_reminder_approved', about: about(['lifecycleKind', 'birthday'], ['dueOn', '2027-06-12'], ['promoCode', 'BDAY-202706'], ['checkoutPath', '/p/cham-soc-da'], ['party', 'Nguyễn Thị Khách']), fields: [f('partyId', U(46)), f('kind', 'birthday'), f('cycleKey', 'bday:2027'), f('dueOn', '2027-06-12'), f('subject', 'Chúc mừng sinh nhật Nguyễn Thị Khách'), f('body', 'Chúc mừng sinh nhật kèm mã ưu đãi BDAY-202706.', true)] } },
    { kind: 'crm.booking_zns_remind', view: { command: 'crm.booking.zns_remind_approved', about: about(['guest', 'Nguyễn Văn Khách']), fields: [f('bookingId', U(14))] } },
    { kind: 'crm.whatsapp_template_send', view: { command: 'crm.whatsapp.template_send_approved', about: about(['whatsappNoticeType', 'order_confirmation'], ['whatsappTemplate', 'Xác nhận đơn hàng'], ['whatsappCost', '400.00 VND'], ['whatsappConsent', 'proven:...003'], ['order', 'DH-2026-0001']), fields: [f('noticeType', 'order_confirmation'), f('orderId', U(15))] } },
    { kind: 'crm.order_shipment_create', view: { command: 'crm.order.shipment_create_approved', about: about(['order', 'DH-2026-0001'], ['quotedFee', '32832000.00 VND']), fields: [f('orderId', U(15)), f('shipmentId', U(16)), f('quotedFeeVnd', '32832000.00'), f('codAmountVnd', '1250000.00')] } },
    { kind: 'crm.sales_order_create_direct', view: { command: 'crm.sales_order.create_direct_approved', about: about(['contact', 'Chị Lan'], ['channel', 'Zalo OA'], ['customerMessage', 'Chốt 2 áo thun size M 250k nhé'], ['citationState', 'ok'], ['orderItems', '2 × Áo thun trắng size M [AT-M - Áo thun trắng size M (cái)]'], ['orderStockLinks', JSON.stringify([{ line: 1, status: 'ok', code: 'AT-M', name: 'Áo thun trắng size M', unit: 'cái' }])], ['orderTotal', '550000.00 VND']), fields: [f('conversationId', U(39)), f('messageId', U(40)), f('buyerName', 'Chị Lan'), f('buyerPhone', '0912 345 678'), f('lines', JSON.stringify([{ kind: 'item', description: 'Áo thun trắng size M', unit: 'cái', quantity: '2', unitPrice: '250000', stockItemId: U(41) }]), true)] } },
    { kind: 'crm.sales_order_deliver', view: { command: 'crm.sales_order.deliver_approved', about: about(['order', 'DH-2026-0002']), fields: [f('orderId', U(17)), f('lineNo', '1')] } },
    { kind: 'crm.sales_order_cancel', view: { command: 'crm.sales_order.cancel_approved', about: about(['order', 'DH-2026-0002']), fields: [f('orderId', U(18)), f('reason', 'Khách đổi ý')] } },
    { kind: 'social.post_submit', view: { command: 'social.post.submit_approved', about: about(['post', 'Khuyến mãi tháng 12'], ['channels', 'Kênh thử']), fields: [f('postId', U(19)), f('variantIds', JSON.stringify([U(20), U(21)]))] } },
    { kind: 'social.variant_schedule', view: { command: 'social.variant.schedule_approved', about: about(['post', 'Khuyến mãi tháng 12']), fields: [f('postId', U(22)), f('queue', 'true')] } },
    { kind: 'social.variant_schedule', view: { command: 'social.variant.schedule_approved', about: about(['post', 'Khuyến mãi tháng 12'], ['channels', 'Kênh thử, Kênh hai']), fields: [f('postId', U(30)), f('times', JSON.stringify([{ variantId: U(31), at: '2026-12-20T02:00:00Z' }, { variantId: U(32), at: '2026-12-21T03:30:00Z' }]), true)] } },
    { kind: 'social.occasion_pack_apply', view: { command: 'social.occasion.pack_apply_approved', about: about(['packPosts', '2\n• Khuyến mãi 8/3 [draft]\n• Quà tặng [scheduled]'], ['packNotes', '1\n• 2027-03-01: Bắt đầu khuyến mãi'], ['packIdeas', '1\n• Quà cho mẹ']), fields: [f('occasion', 'women_day'), f('on', '2027-03-08')] } },
    { kind: 'email.campaign_schedule', view: { command: 'email.campaign.schedule_approved', about: about(['campaign', 'Bản tin tháng 12']), fields: [f('id', U(23))] } },
    { kind: 'email.contact_invite', view: { command: 'email.contact.invite_approved', about: about(['party', 'Nguyễn Thị Lan'], ['partyEmail', 'lan@example.com'], ['campaignTopic', 'Bản tin tháng'], ['customerMessage', 'Gửi tôi bản tin hàng tháng nhé']), fields: [f('partyId', U(33)), f('topicId', U(34)), f('messageId', U(35))] } },
    { kind: 'email.sequence_create', view: { command: 'email.sequence.create_approved', about: about(['campaignTopic', 'Bản tin tháng'], ['sequenceStepCount', '2']), fields: [f('name', 'Chào mừng khách mới'), f('topicId', U(36)), f('triggerKind', 'topic_subscribed'), f('stopOnReply', 'true'), f('stopOnUnsubscribe', 'true'), f('utmEnabled', 'false'), f('steps', '[{"stepOrder":1,"subject":"Xin chào"}]', true)] } },
    { kind: 'email.sequence_pause', view: { command: 'email.sequence.pause_approved', about: about(['sequenceName', 'Chào mừng khách mới'], ['sequenceState', 'active'], ['campaignTopic', 'Bản tin tháng'], ['sequenceStepCount', '2']), fields: [f('id', U(37))] } },
    { kind: 'email.campaign_pause', view: { command: 'email.campaign.pause_approved', about: about(['campaign', 'Bản tin tháng 12'], ['campaignState', 'scheduled']), fields: [f('id', U(38))] } },
    { kind: 'ads.launch_stop', view: { command: 'ads.launch.stop_approved', about: about(['launch', 'Khuyến mãi Tết'], ['launchBudget', '200000.00 VND']), fields: [f('launchId', U(24))] } },
    { kind: 'ads.pause_all', view: { command: 'ads.pause_all_approved', about: [], fields: [] } },
    { kind: 'ads.object_pause', view: { command: 'ads.object.pause_approved', about: about(['launch', 'Khuyến mãi Tết']), fields: [f('launchId', U(25)), f('slot', 'ad_1')] } },
    { kind: 'ads.object_archive', view: { command: 'ads.object.archive_approved', about: about(['launch', 'Khuyến mãi Tết']), fields: [f('launchId', U(26)), f('slot', 'ad_1')] } },
    { kind: 'ads.budget_lower', view: { command: 'ads.budget.lower_approved', about: about(['launch', 'Khuyến mãi Tết'], ['launchBudget', '200000.00 VND']), fields: [f('launchId', U(27)), f('dailyBudget', '150000.00')] } },
    { kind: 'ads.schedule_shorten', view: { command: 'ads.schedule.shorten_approved', about: about(['launch', 'Khuyến mãi Tết'], ['launchEnds', '2026-12-30']), fields: [f('launchId', U(28)), f('endOn', '2026-12-25')] } },
    { kind: 'ads.manage_cancel', view: { command: 'ads.manage.cancel_approved', about: about(['launch', 'Khuyến mãi Tết'], ['changeKind', 'budget_raise'], ['changeTo', '300000.00 VND']), fields: [f('changeId', U(29))] } },
    { kind: 'finance.einvoice_draft_create', view: { command: 'finance.einvoice_draft.create_approved', about: about(['party', 'Công ty Khách'], ['partyEmail', 'khach@example.test']), fields: [f('legalEntityId', U(47)), f('date', '2026-12-20'), f('buyer', JSON.stringify({ kind: 'business', partyId: U(48), taxCode: '0101234567', name: 'Công ty Khách', email: 'khach@example.test' })), f('lines', JSON.stringify([{ description: 'Dịch vụ tư vấn', unit: 'Gói', quantity: '1', unitPrice: '2500000', vatRate: '8' }]), true)] } },
    { kind: 'finance.payment_reminder_send', view: { command: 'finance.payment_reminder.send_approved', about: about(['party', 'Công ty Khách'], ['partyEmail', 'khach@example.test']), fields: [f('partyId', U(49)), f('legalEntityId', U(50)), f('expectedRecipientEmail', 'khach@example.test'), f('subject', 'Nhắc thanh toán hóa đơn quá hạn'), f('lead', 'Kính gửi Quý khách, vui lòng kiểm tra các hóa đơn đã đến hạn.'), f('stage', 'overdue'), f('channel', 'email'), f('aiLead', 'false')] } },
  ];
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  it('shows no UUID, no true/false and no ungrouped money on any kind, in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      for (const { kind, view } of KINDS) {
        const html = render(locale, 'pending', view, kind);
        const body = html.replace(/data-testid="[^"]*"/g, '');
        expect(body, `${locale} ${kind} uuid`).not.toMatch(UUID);
        expect(body, `${locale} ${kind} boolean`).not.toMatch(/>(true|false)</);
        expect(body, `${locale} ${kind} money`).not.toMatch(/\d{5,}\.\d{2}/);
        expect(body, `${locale} ${kind} raw money`).not.toMatch(/>\d{6,}</);
      }
    }
  });

  it('writes money grouped as the locale does and flags in words', () => {
    const ship = KINDS.find((k) => k.kind === 'crm.order_shipment_create')!;
    expect(render('vi', 'pending', ship.view, ship.kind)).toContain('32.832.000');
    // The currency sign comes with it.
    expect(render('vi', 'pending', ship.view, ship.kind)).toContain('₫');
    expect(render('en', 'pending', ship.view, ship.kind)).toContain('₫');
    expect(render('en', 'pending', ship.view, ship.kind)).toContain('32,832,000');
    const hide = KINDS.find((k) => k.kind === 'kernel.conversation_hide')!;
    expect(render('vi', 'pending', hide.view, hide.kind)).toContain('Ẩn bình luận');
    expect(render('en', 'pending', hide.view, hide.kind)).toContain('Hide the comment');
    const reply = KINDS.find((k) => k.kind === 'kernel.conversation_reply')!;
    expect(render('vi', 'pending', reply.view, reply.kind)).toContain('Không');
    expect(render('en', 'pending', reply.view, reply.kind)).toContain('>No<');
    // The channels of a post are a count beside the names, never ids; an ask with nothing left to show has no empty list.
    const post = KINDS.find((k) => k.kind === 'social.post_submit')!;
    expect(render('en', 'pending', post.view, post.kind)).toContain('2 channels');
    expect(render('vi', 'pending', post.view, post.kind)).toContain('2 kênh');
    const stop = KINDS.find((k) => k.kind === 'ads.pause_all')!;
    expect(render('en', 'pending', stop.view, stop.kind)).not.toContain('engage-fields');
    // An ads budget is written in the launch's own currency.
    const usd: EngageProposalView = { command: 'ads.budget.lower_approved', about: about(['launchBudget', '20.00 USD']), fields: [f('dailyBudget', '15.00')] };
    expect(render('en', 'pending', usd, 'ads.budget_lower')).toContain('15.00');
  });

  it('keeps an id the about block does not name, and a value that is not an amount, as it is', () => {
    const odd: EngageProposalView = { command: 'crm.order.shipment_create_approved', about: [], fields: [f('orderId', U(40)), f('quotedFeeVnd', 'about 30k')] };
    const html = render('en', 'pending', odd, 'crm.order_shipment_create');
    expect(html).toContain(U(40));
    expect(html).toContain('about 30k');
    // A body that merely says "true" is text, never turned into a word.
    const text: EngageProposalView = { command: 'kernel.conversation.reply_approved', about: [], fields: [f('body', 'true')] };
    expect(render('en', 'pending', text, 'kernel.conversation_reply')).toContain('>true<');
  });

  it('flags an address that is not the customer\'s own, in both languages, and shows nothing when there is no mismatch', () => {
    const base = KINDS.find((k) => k.kind === 'crm.quote_send')!;
    const flagged: EngageProposalView = { ...base.view, about: [...base.view.about, { label: 'recipientMismatch', value: 'yes' }] };
    const vi = render('vi', 'pending', flagged, base.kind);
    expect(vi).toContain('data-testid="engage-recipient-mismatch"');
    expect(vi).toContain('không phải email đã lưu của khách');
    // A visible prefix, so the row does not rely on colour.
    expect(vi).toContain('Cảnh báo: ');
    expect(render('en', 'pending', flagged, base.kind)).toContain('Warning: ');
    expect(render('en', 'pending', flagged, base.kind)).toContain('not the customer');
    expect(render('en', 'pending', base.view, base.kind)).not.toContain('engage-recipient-mismatch');
    expect(vi).not.toContain('engageAbout');
  });

  it('says when a quote is discounted above the org\'s threshold (#11936), in both languages, and nothing otherwise', () => {
    const base = KINDS.find((k) => k.kind === 'crm.quote_send')!;
    const flagged: EngageProposalView = { ...base.view, about: [...base.view.about, { label: 'requiresDiscountApproval', value: '12.5% > 10%' }] };
    const vi = render('vi', 'pending', flagged, base.kind);
    expect(vi).toContain('data-testid="engage-discount-above"');
    expect(vi).toContain('Cảnh báo: ');
    expect(vi).toContain('vượt ngưỡng bạn đặt (12.5% &gt; 10%)');
    expect(render('en', 'pending', flagged, base.kind)).toContain('above your threshold (12.5% &gt; 10%)');
    expect(render('en', 'pending', base.view, base.kind)).not.toContain('engage-discount-above');
    expect(vi).not.toContain('engageAbout');
  });

  it('names the act on the approve button of every kind, in both languages, and the generic verb for an unknown kind', async () => {
    const { engageApproveKey } = await import('../src/components/engage-proposal-card.tsx');
    const verbs = new Set<string>();
    for (const locale of ['vi', 'en'] as const) {
      const messages = catalog(locale) as unknown as { inboxDetail: Record<string, unknown> & { engageApprove: Record<string, string> } };
      for (const { kind } of KINDS) {
        const key = engageApproveKey(kind);
        expect(key, kind).toMatch(/^engageApprove\./);
        const verb = messages.inboxDetail.engageApprove[key.slice('engageApprove.'.length)];
        expect(verb, `${locale} ${kind}`).toBeTruthy();
        if (locale === 'en') verbs.add(verb as string);
      }
    }
    expect(verbs.size).toBe(new Set(KINDS.map((k) => k.kind)).size);
    expect(engageApproveKey('crm.unheard_of')).toBe('approveEngage');
  });
});

describe('a reply on a thread that has moved on, and the comment of a private reply (#8200)', () => {
  const THREAD = '6f1c0000-0000-4000-8000-000000000777';
  const moved: EngageProposalView = {
    command: 'kernel.conversation.reply_approved',
    about: [{ label: 'contact', value: 'Trần Thị Khách' }, { label: 'customerMessage', value: 'Còn hàng không shop?' }, { label: 'conversationMoved', value: 'yes' }],
    fields: [{ key: 'conversationId', value: THREAD, long: false }, { key: 'body', value: 'Dạ còn ạ', long: false }, { key: 'lastSeenSeq', value: '3', long: false }],
  };
  it('says the thread has a newer message, links it and shows no id', () => {
    for (const [locale, words] of [['vi', ['Có tin mới sau tin AI đã đọc', 'Mở cuộc trò chuyện', 'Cảnh báo: ']], ['en', ['A newer message came after the one the AI read', 'Open the conversation', 'Warning: ']]] as const) {
      const html = render(locale, 'pending', moved, 'kernel.conversation_reply');
      for (const w of words) expect(html, `${locale} ${w}`).toContain(w);
      expect(html).toContain('data-testid="engage-conversation-moved"');
      expect(html).not.toContain(THREAD);
      expect(html).not.toContain('engageAbout');
    }
    // Once decided the note is gone: a sent reply is itself the newer message.
    for (const status of ['executed', 'rejected', 'expired']) expect(render('en', status, moved, 'kernel.conversation_reply'), status).not.toContain('engage-conversation-moved');
    // A thread that has not moved shows no such note.
    const fresh = { ...moved, about: moved.about.filter((a) => a.label !== 'conversationMoved') };
    expect(render('en', 'pending', fresh, 'kernel.conversation_reply')).not.toContain('engage-conversation-moved');
  });
  it('names the comment a private reply answers', () => {
    const priv: EngageProposalView = {
      command: 'kernel.conversation.reply_privately_approved',
      about: [{ label: 'channel', value: 'facebook_page: Tiệm Bánh B' }, { label: 'contact', value: 'Trần Thị Khách' }, { label: 'targetComment', value: 'Ship về Đà Nẵng được không?' }],
      fields: [{ key: 'messageId', value: THREAD, long: false }, { key: 'body', value: 'Dạ được ạ', long: false }],
    };
    const vi = render('vi', 'pending', priv, 'kernel.conversation_reply_privately');
    expect(vi).toContain('Bình luận được trả lời riêng');
    expect(vi).toContain('Ship về Đà Nẵng được không?');
    expect(render('en', 'pending', priv, 'kernel.conversation_reply_privately')).toContain('Comment answered privately');
  });

  it('shows verified item grounding and renders red flags for mismatched figures, missing source, or stock promises (#6821)', () => {
    const ITEM_ID = '00000000-0000-4000-8000-000000000901';
    const verified: EngageProposalView = {
      command: 'kernel.conversation.reply_approved',
      about: [
        { label: 'contact', value: 'Anh Minh' },
        { label: 'customerMessage', value: 'Cà phê còn không, giá bao nhiêu?' },
        { label: 'itemFiguresCheck', value: 'verified:2:CF-500 (Cà phê Arabica 500g)' },
      ],
      fields: [
        { key: 'conversationId', value: THREAD, long: false },
        { key: 'body', value: 'Dạ còn 12 túi, giá 250.000đ ạ', long: false },
        { key: 'citedItemIds', value: JSON.stringify([ITEM_ID]), long: false },
        { key: 'lastSeenSeq', value: '1', long: false },
      ],
    };
    for (const [locale, expected] of [['vi', 'Đã khớp 2 số liệu (CF-500 (Cà phê Arabica 500g))'], ['en', 'Matched 2 figure(s) (CF-500 (Cà phê Arabica 500g))']] as const) {
      const html = render(locale, 'pending', verified, 'kernel.conversation_reply');
      expect(html, locale).toContain(expected);
      expect(html, locale).not.toContain('engage-item-red-flag');
      expect(html, locale).not.toContain(ITEM_ID);
      expect(html, locale).not.toContain('engageAbout');
    }

    const noFigures: EngageProposalView = {
      ...verified,
      about: [
        { label: 'contact', value: 'Anh Minh' },
        { label: 'itemFiguresCheck', value: 'no_figures:CF-500 (Cà phê Arabica 500g)' },
      ],
    };
    for (const [locale, expected] of [
      ['vi', 'Không có số liệu giá hoặc tồn kho nào được đối chiếu cho hàng hóa trích dẫn (CF-500 (Cà phê Arabica 500g))'],
      ['en', 'No price or stock figures were checked for the cited items (CF-500 (Cà phê Arabica 500g))'],
    ] as const) {
      const html = render(locale, 'pending', noFigures, 'kernel.conversation_reply');
      expect(html, locale).toContain(expected);
      expect(html, locale).not.toContain('engage-item-red-flag');
      expect(html, locale).not.toContain('engageAbout');
    }

    const flagged: EngageProposalView = {
      command: 'kernel.conversation.reply_approved',
      about: [
        { label: 'contact', value: 'Anh Minh' },
        { label: 'itemFiguresCheck', value: 'mismatch:50, 199.000đ' },
        { label: 'stockPromiseFlag', value: 'dam bao con hang' },
      ],
      fields: [
        { key: 'conversationId', value: THREAD, long: false },
        { key: 'body', value: 'Dạ đảm bảo còn hàng 50 túi, giá 199.000đ ạ', long: false },
        { key: 'lastSeenSeq', value: '1', long: false },
      ],
    };
    for (const [locale, words] of [
      ['vi', ['Cờ đỏ kiểm tra', '50, 199.000đ', 'dam bao con hang', 'khóa duyệt một chạm']],
      ['en', ['Red flag', '50, 199.000đ', 'dam bao con hang', 'One-click approval is blocked']],
    ] as const) {
      const html = render(locale, 'pending', flagged, 'kernel.conversation_reply');
      expect(html, locale).toContain('data-testid="engage-item-red-flag"');
      expect(html, locale).toContain('data-testid="engage-item-mismatch-flag"');
      expect(html, locale).toContain('data-testid="engage-stock-promise-flag"');
      expect(html, locale).toContain('role="alert"');
      for (const w of words) expect(html, `${locale} ${w}`).toContain(w);
      expect(html, locale).not.toContain('engageAbout');
      // Historical non-pending proposals do not display the pending-only red-flag blocker.
      expect(render(locale, 'executed', flagged, 'kernel.conversation_reply'), `${locale} executed`).not.toContain('engage-item-red-flag');
    }
  });
});

describe('the occasion pack apply card (#8435)', () => {
  const packView = (packPosts: string): EngageProposalView => ({
    command: 'social.occasion.pack_apply_approved',
    about: [
      { label: 'packPosts', value: packPosts },
      { label: 'packNotes', value: '1\n• 2027-03-01: Bắt đầu khuyến mãi' },
      { label: 'packIdeas', value: '1\n• Quà cho mẹ' },
    ],
    fields: [
      { key: 'occasion', value: 'women_day', long: false },
      { key: 'on', value: '2027-03-08', long: false },
    ],
  });

  it('localizes all canonical post state keys in both Vietnamese and English without leaking message keys', () => {
    const view = packView(
      [
        '8',
        '• Bài 1 [draft]',
        '• Bài 2 [scheduled]',
        '• Bài 3 [publishing]',
        '• Bài 4 [published]',
        '• Bài 5 [partially_published]',
        '• Bài 6 [failed]',
        '• Bài 7 [cancelled]',
        '• Bài 8 [archived]',
      ].join('\n'),
    );
    const vi = render('vi', 'pending', view, 'social.occasion_pack_apply');
    for (const expected of [
      '• Bài 1 [nháp]',
      '• Bài 2 [đã lên lịch]',
      '• Bài 3 [đang đăng]',
      '• Bài 4 [đã đăng]',
      '• Bài 5 [đã đăng một phần]',
      '• Bài 6 [lỗi]',
      '• Bài 7 [đã hủy]',
      '• Bài 8 [đã lưu trữ]',
    ]) {
      expect(vi, `vi ${expected}`).toContain(expected);
    }
    expect(vi).not.toContain('[draft]');
    expect(vi).not.toContain('pack_post_');
    expect(vi).not.toContain('engageAbout');

    const en = render('en', 'pending', view, 'social.occasion_pack_apply');
    for (const expected of [
      '• Bài 1 [draft]',
      '• Bài 2 [scheduled]',
      '• Bài 3 [publishing]',
      '• Bài 4 [published]',
      '• Bài 5 [partially published]',
      '• Bài 6 [failed]',
      '• Bài 7 [cancelled]',
      '• Bài 8 [archived]',
    ]) {
      expect(en, `en ${expected}`).toContain(expected);
    }
    expect(en).not.toContain('nháp');
    expect(en).not.toContain('đã lưu trữ');
    expect(en).not.toContain('pack_post_');
    expect(en).not.toContain('engageAbout');
  });

  it('keeps backward compatibility for legacy Vietnamese state labels, preserves brackets in titles, and leaves unknown states intact', () => {
    const view = packView(
      [
        '5',
        '• Bài cũ [nháp]',
        '• Bài [ưu đãi] 8/3 [đã đăng một phần]',
        '• Bài lưu trữ [đã lưu trữ]',
        '• Bài lạ [future_state]',
        '• Bài prototype [toString]',
      ].join('\n'),
    );
    const en = render('en', 'pending', view, 'social.occasion_pack_apply');
    expect(en).toContain('• Bài cũ [draft]');
    expect(en).toContain('• Bài [ưu đãi] 8/3 [partially published]');
    expect(en).toContain('• Bài lưu trữ [archived]');
    expect(en).toContain('• Bài lạ [future_state]');
    expect(en).toContain('• Bài prototype [toString]');
    const vi = render('vi', 'pending', view, 'social.occasion_pack_apply');
    expect(vi).toContain('• Bài cũ [nháp]');
    expect(vi).toContain('• Bài [ưu đãi] 8/3 [đã đăng một phần]');
    expect(vi).toContain('• Bài lưu trữ [đã lưu trữ]');
    expect(vi).toContain('• Bài lạ [future_state]');
    expect(vi).toContain('• Bài prototype [toString]');
  });

  it('renders Uy campaign reply suppression proposals with human-readable detector labels and hides raw UUID fields (#9834)', () => {
    const convId = '11111111-1111-4111-8111-111111111111';
    const msgId = '22222222-2222-4222-8222-222222222222';
    const campId = '33333333-3333-4333-8333-333333333333';
    const suppressView = (detector: 'keyword' | 'ai'): EngageProposalView => ({
      command: 'email.reply.suppress_approved',
      about: [
        { label: 'contact', value: 'Chị Lan <lan@example.test>' },
        { label: 'campaign', value: 'Chiến dịch Tết 2027' },
        { label: 'customerMessage', value: 'Ngừng gửi email cho tôi' },
        { label: 'suppressionDetector', value: detector },
      ],
      fields: [
        { key: 'conversationId', value: convId, long: false },
        { key: 'messageId', value: msgId, long: false },
        { key: 'campaignId', value: campId, long: false },
        { key: 'detector', value: detector, long: false },
      ],
    });
    const renderSystem = (locale: 'vi' | 'en', detector: 'keyword' | 'ai') => {
      setActiveLocale(locale);
      return renderToStaticMarkup(
        <I18nProvider>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <EngageProposalCard engage={suppressView(detector)} kind="email.reply_suppress" status="pending" client={null} slug="acme" />
          </IntlProvider>
        </I18nProvider>,
      );
    };
    const viKw = renderSystem('vi', 'keyword');
    expect(viKw).toContain('Ngừng gửi email tiếp thị tới địa chỉ này');
    expect(viKw).toContain('Phát hiện từ khóa yêu cầu ngừng gửi trong phản hồi');
    expect(viKw).toContain('Chiến dịch Tết 2027');
    expect(viKw).not.toContain(convId);
    expect(viKw).not.toContain(msgId);
    expect(viKw).not.toContain(campId);

    const enAi = renderSystem('en', 'ai');
    expect(enAi).toContain('Suppress this address from future marketing emails');
    expect(enAi).toContain('Flagged by AI opt-out check');
    expect(enAi).not.toContain(convId);
  });

  it('renders Email sequence draft-proposal and safety-pause cards with escaped plain text, localized states, and zero coworker chat controls (#10763)', () => {
    const seqId = '44444444-4444-4444-8444-444444444444';
    const campId = '55555555-5555-4555-8555-555555555555';
    const topicId = '66666666-6666-4666-8666-666666666666';

    const draftView: EngageProposalView = {
      command: 'email.sequence.create_approved',
      about: [
        { label: 'campaignTopic', value: 'Bản tin tháng' },
        { label: 'sequenceStepCount', value: '2' },
      ],
      fields: [
        { key: 'name', value: 'Chào <script>alert(1)</script>', long: false },
        { key: 'topicId', value: topicId, long: false },
        { key: 'triggerKind', value: 'topic_subscribed', long: false },
        { key: 'stopOnReply', value: 'true', long: false },
        { key: 'steps', value: '[{"stepOrder":1,"subject":"<b>Hi</b>"}]', long: true },
      ],
    };
    const draftVi = render('vi', 'pending', draftView, 'email.sequence_create');
    expect(draftVi).toContain('Tạo bản nháp chuỗi email chăm sóc mới');
    expect(draftVi).toContain('Bản tin tháng');
    expect(draftVi).toContain('Số bước trong chuỗi');
    expect(draftVi).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(draftVi).toContain('&lt;b&gt;Hi&lt;/b&gt;');
    expect(draftVi).not.toContain('<script>');
    expect(draftVi).not.toContain(topicId);
    expect(draftVi).not.toContain('Hỏi Uy');

    // CRM-triggered sequence proposals render human-readable trigger labels in VI and EN (#11817).
    for (const [triggerValue, expectedVi, expectedEn] of [
      ['tag_added', 'Khi gắn thẻ CRM cho khách', 'When a CRM tag is added'],
      ['deal_won', 'Khi thắng cơ hội bán hàng', 'When a deal is won'],
      ['deal_lost', 'Khi thua cơ hội bán hàng', 'When a deal is lost'],
      ['manual_api', 'Đăng ký thủ công hoặc qua API', 'Manual or API enrollment'],
    ] as const) {
      const crmDraftView: EngageProposalView = {
        ...draftView,
        fields: [
          { key: 'name', value: `Seq ${triggerValue}`, long: false },
          { key: 'topicId', value: topicId, long: false },
          { key: 'triggerKind', value: triggerValue, long: false },
          ...(triggerValue === 'tag_added' ? [{ key: 'triggerConfig', value: '{"tag":"VIP"}', long: false }] : []),
          { key: 'steps', value: '[{"stepOrder":1,"subject":"Hi"}]', long: true },
        ],
      };
      expect(render('vi', 'pending', crmDraftView, 'email.sequence_create')).toContain(expectedVi);
      expect(render('en', 'pending', crmDraftView, 'email.sequence_create')).toContain(expectedEn);
    }

    const pauseSeqMissingAbout: EngageProposalView = {
      command: 'email.sequence.pause_approved',
      about: [],
      fields: [{ key: 'id', value: seqId, long: false }],
    };
    expect(render('vi', 'pending', pauseSeqMissingAbout, 'email.sequence_pause')).toContain('Mã chuỗi email');
    expect(render('en', 'pending', pauseSeqMissingAbout, 'email.sequence_pause')).toContain('Sequence id');

    const pauseSeqLive: EngageProposalView = {
      command: 'email.sequence.pause_approved',
      about: [
        { label: 'sequenceName', value: 'Chuỗi chào mừng' },
        { label: 'sequenceState', value: 'active' },
        { label: 'sequenceStepCount', value: '3' },
      ],
      fields: [{ key: 'id', value: seqId, long: false }],
    };
    const pauseSeqVi = render('vi', 'pending', pauseSeqLive, 'email.sequence_pause');
    expect(pauseSeqVi).toContain('Chuỗi chào mừng');
    expect(pauseSeqVi).toContain('Đang chạy');
    expect(pauseSeqVi).not.toContain(seqId);
    expect(render('en', 'pending', pauseSeqLive, 'email.sequence_pause')).toContain('Active');

    const pauseCampMissingAbout: EngageProposalView = {
      command: 'email.campaign.pause_approved',
      about: [],
      fields: [{ key: 'id', value: campId, long: false }],
    };
    expect(render('vi', 'pending', pauseCampMissingAbout, 'email.campaign_pause')).toContain('Mã chiến dịch');
    expect(render('en', 'pending', pauseCampMissingAbout, 'email.campaign_pause')).toContain('Campaign id');
    expect(engageApproveKey('email.sequence_create')).toBe('engageApprove.email_sequence_create');
    expect(engageApproveKey('email.sequence_pause')).toBe('engageApprove.email_sequence_pause');
    expect(engageApproveKey('email.campaign_pause')).toBe('engageApprove.email_campaign_pause');
  });

  it('renders CRM custom field fill proposal cards in VI and EN with [PII] + field type visibility, zero raw UUIDs, and raw fallback when about is absent (#12122)', () => {
    const fieldId = '77777777-7777-4777-8777-777777777777';
    const entityId = '88888888-8888-4888-8888-888888888888';
    const fillView: EngageProposalView = {
      command: 'crm.custom_field.fill_approved',
      about: [
        { label: 'party', value: 'Công ty TNHH Minh Khang' },
        { label: 'customFieldTarget', value: 'contact' },
        {
          label: 'customFieldUpdates',
          value: 'Số CCCD [text] [PII]: 079091001234 ("CCCD: 079091001234")\nNgành hàng [text]: F&B <script>alert(1)</script>',
        },
        { label: 'fillEvidence', value: 'Trích dẫn từ hội thoại khách hàng' },
      ],
      fields: [
        { key: 'entityType', value: 'contact', long: false },
        { key: 'entityId', value: entityId, long: false },
        { key: 'values', value: JSON.stringify([{ fieldId, value: 'F&B' }]), long: true },
      ],
    };

    const viHtml = render('vi', 'pending', fillView, 'crm.custom_field_fill');
    expect(viHtml).toContain('Điền các trường tùy chỉnh còn trống cho bản ghi CRM từ nguồn trích dẫn');
    expect(viHtml).toContain('Công ty TNHH Minh Khang');
    expect(viHtml).toContain('Bản ghi CRM mục tiêu');
    expect(viHtml).toContain('Giá trị trường tùy chỉnh sẽ điền');
    expect(viHtml).toContain('[text] [PII]');
    expect(viHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(viHtml).not.toContain('<script>');
    expect(viHtml).not.toContain('Hỏi Dy');
    // Raw UUIDs (entityId and fieldId inside raw JSON values) are suppressed once server-resolved about labels are present.
    expect(viHtml).not.toContain(entityId);
    expect(viHtml).not.toContain(fieldId);

    const enHtml = render('en', 'pending', fillView, 'crm.custom_field_fill');
    expect(enHtml).toContain('Fill empty CRM custom fields from cited sources');
    expect(enHtml).toContain('Target CRM record');
    expect(enHtml).toContain('Custom field values to fill');
    expect(enHtml).toContain('[text] [PII]');
    expect(enHtml).not.toContain(entityId);
    expect(enHtml).not.toContain(fieldId);
    expect(engageApproveKey('crm.custom_field_fill')).toBe('engageApprove.crm_custom_field_fill');

    // Fallback: when customFieldUpdates/target about are absent, raw values and entityId stay visible so no write is ever hidden.
    const fallbackView: EngageProposalView = {
      command: 'crm.custom_field.fill_approved',
      about: [],
      fields: fillView.fields,
    };
    const fallbackHtml = render('en', 'pending', fallbackView, 'crm.custom_field_fill');
    expect(fallbackHtml).toContain(entityId);
    expect(fallbackHtml).toContain(fieldId);
  });

  it('shows server-resolved SKU/name/unit for direct order stock links and warns on invalid or unit-mismatched links (#12121)', () => {
    const stockId = '6f1c0000-0000-4000-8000-000000000099';
    const baseFields = [
      { key: 'conversationId', value: '6f1c0000-0000-4000-8000-000000000091', long: false },
      { key: 'messageId', value: '6f1c0000-0000-4000-8000-000000000092', long: false },
      {
        key: 'lines',
        value: JSON.stringify([
          { kind: 'item', description: 'Áo thun cơ bản', unit: 'cái', quantity: '2', unitPrice: '100000', stockItemId: stockId },
        ]),
        long: true,
      },
    ];
    const baseAbout: EngageProposalView['about'] = [
      { label: 'party', value: 'Chị Lan' },
      { label: 'channel', value: 'zalo_oa: Zalo OA' },
      { label: 'customerMessage', value: 'Chốt 2 áo thun nhé' },
      { label: 'citationState', value: 'ok' },
      { label: 'orderTotal', value: '220000 VND' },
    ];

    // Resolved link renders exact server-owned SKU, name, and unit (never a generic "Linked to stock" badge or raw UUID).
    const okView: EngageProposalView = {
      command: 'crm.sales_order.create_direct_approved',
      about: [
        ...baseAbout,
        { label: 'orderStockLinks', value: JSON.stringify([{ line: 1, status: 'ok', code: 'SKU-EXP-99', name: 'Áo khoác da cao cấp', unit: 'cái' }]) },
      ],
      fields: baseFields,
    };
    const okVi = render('vi', 'pending', okView, 'crm.sales_order_create_direct');
    expect(okVi).toContain('Kho: SKU-EXP-99 - Áo khoác da cao cấp (cái)');
    expect(okVi).not.toContain('Liên kết kho');
    expect(okVi).not.toContain(stockId);
    expect(okVi).not.toContain('data-testid="engage-stock-link-warning"');
    const okEn = render('en', 'pending', okView, 'crm.sales_order_create_direct');
    expect(okEn).toContain('Stock: SKU-EXP-99 - Áo khoác da cao cấp (cái)');
    expect(okEn).not.toContain('Linked to stock');
    expect(okEn).not.toContain(stockId);
    expect(okEn).not.toContain('data-testid="engage-stock-link-warning"');

    // Unit mismatch renders SKU, name, both units, and an explicit pending alert banner.
    const mismatchView: EngageProposalView = {
      command: 'crm.sales_order.create_direct_approved',
      about: [
        ...baseAbout,
        { label: 'orderStockLinks', value: JSON.stringify([{ line: 1, status: 'unit_mismatch', code: 'CF-500', name: 'Cà phê 500g', unit: 'gói', lineUnit: 'hộp' }]) },
      ],
      fields: baseFields,
    };
    const mismatchVi = render('vi', 'pending', mismatchView, 'crm.sales_order_create_direct');
    expect(mismatchVi).toContain('Lệch đơn vị kho: CF-500 - Cà phê 500g (kho: gói, dòng: hộp)');
    expect(mismatchVi).toContain('data-testid="engage-stock-link-warning"');
    const mismatchEn = render('en', 'pending', mismatchView, 'crm.sales_order_create_direct');
    expect(mismatchEn).toContain('Stock unit mismatch: CF-500 - Cà phê 500g (stock: gói, line: hộp)');
    expect(mismatchEn).toContain('data-testid="engage-stock-link-warning"');

    // Missing or invalid orderStockLinks fails closed with an explicit warning (never hides a bad stockItemId).
    const invalidView: EngageProposalView = {
      command: 'crm.sales_order.create_direct_approved',
      about: [...baseAbout, { label: 'orderStockLinks', value: JSON.stringify([{ line: 1, status: 'invalid' }]) }],
      fields: baseFields,
    };
    expect(render('vi', 'pending', invalidView, 'crm.sales_order_create_direct')).toContain('Cảnh báo: mặt hàng kho liên kết không hợp lệ');
    expect(render('vi', 'pending', invalidView, 'crm.sales_order_create_direct')).toContain('data-testid="engage-stock-link-warning"');
    expect(render('en', 'pending', invalidView, 'crm.sales_order_create_direct')).toContain('Warning: linked stock item not found or invalid');
    expect(render('en', 'pending', invalidView, 'crm.sales_order_create_direct')).toContain('data-testid="engage-stock-link-warning"');

    const missingAboutView: EngageProposalView = {
      command: 'crm.sales_order.create_direct_approved',
      about: baseAbout,
      fields: baseFields,
    };
    expect(render('en', 'pending', missingAboutView, 'crm.sales_order_create_direct')).toContain('Warning: linked stock item not found or invalid');
    expect(render('en', 'pending', missingAboutView, 'crm.sales_order_create_direct')).toContain('data-testid="engage-stock-link-warning"');
  });

  it('renders crm.sales_order_confirm in both locales without auto-invoicing claims (#12504)', () => {
    const confirmView: EngageProposalView = {
      command: 'crm.sales_order.confirm_approved',
      about: [
        { label: 'order', value: 'DH-2027-0012' },
        { label: 'orderTotal', value: '500000 VND' },
        { label: 'party', value: 'Chị Hương' },
      ],
      fields: [
        { key: 'orderId', value: '6f1c0000-0000-4000-8000-000000000101', long: false },
        { key: 'version', value: '1', long: false },
      ],
    };
    const viHtml = render('vi', 'pending', confirmView, 'crm.sales_order_confirm');
    expect(viHtml).toContain('Xác nhận đơn hàng tự đặt đang chờ xác nhận');
    expect(viHtml).toContain('DH-2027-0012');
    const enHtml = render('en', 'pending', confirmView, 'crm.sales_order_confirm');
    expect(enHtml).toContain('Confirm a pending self-service sales order');
    expect(enHtml).toContain('DH-2027-0012');
    expect(engageApproveKey('crm.sales_order_confirm')).toBe('engageApprove.crm_sales_order_confirm');
  });

  it('renders crm.restock_waitlist_notice_send with item, page, and waitlist status in both locales (#12849)', () => {
    const noticeView: EngageProposalView = {
      command: 'crm.restock_waitlist.send_notice_approved',
      about: [
        { label: 'party', value: 'Chị Lan' },
        { label: 'partyEmail', value: 'lan@example.test' },
        { label: 'restockItem', value: 'Combo Cà Phê Phin' },
        { label: 'restockPage', value: 'Flash Sale Tháng 6 (/p/flash-t6)' },
        { label: 'restockWaitlistStatus', value: 'waiting' },
      ],
      fields: [
        { key: 'waitlistId', value: '6f1c0000-0000-4000-8000-000000000501', long: false },
        { key: 'subject', value: 'Hàng đã về: Combo Cà Phê Phin', long: false },
        { key: 'bodyText', value: 'Sản phẩm đã có hàng lại rồi ạ.', long: true },
      ],
    };
    const viHtml = render('vi', 'pending', noticeView, 'crm.restock_waitlist_notice_send');
    expect(viHtml).toContain('Combo Cà Phê Phin');
    expect(viHtml).toContain('Đang chờ báo có hàng');
    expect(viHtml).not.toContain('engageAbout');
    const enHtml = render('en', 'pending', noticeView, 'crm.restock_waitlist_notice_send');
    expect(enHtml).toContain('Combo Cà Phê Phin');
    expect(enHtml).toContain('Waiting for restock');
    expect(enHtml).not.toContain('engageAbout');
    expect(engageApproveKey('crm.restock_waitlist_notice_send')).toBe('engageApprove.crm_restock_waitlist_notice_send');
  });

  it('renders ads.conversion_action with destination, platform, status, and action fields in both locales (#13108)', () => {
    const view: EngageProposalView = {
      command: 'ads.conversion.destination_action_approved',
      about: [
        { label: 'conversionDestination', value: 'Main Meta Pixel' },
        { label: 'conversionPlatform', value: 'meta_capi' },
        { label: 'conversionStatus', value: 'enabled_live' },
        { label: 'conversionFailures', value: '4' },
      ],
      fields: [
        { key: 'destinationId', value: '6f1c0000-0000-4000-8000-000000000108', long: false },
        { key: 'action', value: 'pause', long: false },
        { key: 'reason', value: 'Pause destination after 4 consecutive vendor errors.', long: false },
      ],
    };
    const viHtml = render('vi', 'pending', view, 'ads.conversion_action');
    expect(viHtml).toContain('Main Meta Pixel');
    expect(viHtml).not.toContain('6f1c0000-0000-4000-8000-000000000108');
    expect(viHtml).not.toContain('engageAbout');
    const enHtml = render('en', 'pending', view, 'ads.conversion_action');
    expect(enHtml).toContain('Main Meta Pixel');
    expect(enHtml).not.toContain('engageAbout');
    expect(engageApproveKey('ads.conversion_action')).toBe('engageApprove.ads_conversion_action');
  });
});
