// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for extractDeterministicProfileCandidates (#6494, Phase 1a of #6362).
// Synthetic tax codes and phone numbers below intentionally fail the VN MST check digit.
import { describe, expect, it } from 'vitest';
import { extractDeterministicProfileCandidates, type ProfileSuggestParty } from '../src/index.ts';

function baseParty(overrides: Partial<ProfileSuggestParty> = {}): ProfileSuggestParty {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'person',
    name: 'Nguyễn Văn An',
    address: null,
    email: null,
    phone: null,
    taxCode: null,
    jobTitle: null,
    website: null,
    version: 1,
    ...overrides,
  };
}

describe('extractDeterministicProfileCandidates (#6494)', () => {
  it('extracts email, Vietnamese mobile / +84 phone, and never proposes taxCode for a person', () => {
    const result = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'person' }),
      messages: [
        {
          id: 'm1',
          conversationId: 'c1',
          head: 'Chào shop, email của tôi là An.Nguyen@CongTy.TEST, số điện thoại +84 912 345 678. Công ty tôi có MST 0123456780.',
          tail: '',
        },
      ],
    });

    expect(result.ai).toBe('off');
    expect(result.fields).toEqual([
      {
        field: 'email',
        value: 'an.nguyen@congty.test',
        sourceKind: 'conversation_message',
        sourceId: 'm1',
        excerpt: expect.stringContaining('An.Nguyen@CongTy.TEST'),
        tainted: true,
      },
      {
        field: 'phone',
        value: '0912345678',
        sourceKind: 'conversation_message',
        sourceId: 'm1',
        excerpt: expect.stringContaining('+84 912 345 678'),
        tainted: true,
      },
    ]);
  });

  it('extracts 10-digit and branch 10-3 tax codes for an organization and rejects 12-digit CCCD and mobile numbers', () => {
    const cccdOnly = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'organization', name: 'Công ty Anh Dương' }),
      messages: [
        {
          id: 'm1',
          conversationId: 'c1',
          head: 'CCCD đại diện là 079099001234, gọi số 0912345678 hoặc 0380000001 giúp nhé.',
          tail: '',
        },
      ],
    });
    expect(cccdOnly.fields.find((f) => f.field === 'taxCode')).toBeUndefined();
    expect(cccdOnly.fields.find((f) => f.field === 'phone')?.value).toBe('0912345678');

    const withMst = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'organization', name: 'Công ty Anh Dương' }),
      messages: [
        {
          id: 'm2',
          conversationId: 'c1',
          head: 'Xuất hóa đơn cho công ty theo MST 0312345670-001 và SĐT 0987.654.321.',
          tail: '',
        },
      ],
    });
    expect(withMst.fields).toEqual([
      {
        field: 'phone',
        value: '0987654321',
        sourceKind: 'conversation_message',
        sourceId: 'm2',
        excerpt: expect.stringContaining('0987.654.321'),
        tainted: true,
      },
      {
        field: 'taxCode',
        value: '0312345670-001',
        sourceKind: 'conversation_message',
        sourceId: 'm2',
        excerpt: expect.stringContaining('0312345670-001'),
        tainted: true,
      },
    ]);

    const bareMst03 = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'organization', name: 'Công ty MST 03' }),
      messages: [
        {
          id: 'm3',
          conversationId: 'c1',
          head: 'Mã số thuế công ty: 0301234560',
          tail: '',
        },
      ],
    });
    expect(bareMst03.fields.find((f) => f.field === 'phone')).toBeUndefined();
    expect(bareMst03.fields.find((f) => f.field === 'taxCode')?.value).toBe('0301234560');
  });

  it('reads signature tail past 2,000 characters and strips control chars and truncates excerpt to 160 chars', () => {
    const padding = 'Nội dung trao đổi bình thường. '.repeat(90);
    const result = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'organization', name: 'Công ty Hoa Mai' }),
      messages: [
        {
          id: 'm-long',
          conversationId: 'c1',
          head: padding.slice(0, 2000),
          tail: `\n\u0007--\nTrân trọng,\nPhòng Kế toán\nEmail: ke.toan@hoamai.test\nTel: 0901 234 567\nMST: 0101234564\n${'Ghi chú dài '.repeat(20)}`,
        },
      ],
    });

    expect(result.fields.map((f) => [f.field, f.value])).toEqual([
      ['email', 'ke.toan@hoamai.test'],
      ['phone', '0901234567'],
      ['taxCode', '0101234564'],
    ]);
    for (const field of result.fields) {
      expect(field.excerpt.length).toBeLessThanOrEqual(160);
      expect(field.excerpt).not.toMatch(/\p{Cc}/u);
    }
  });

  it('never proposes already populated fields', () => {
    const result = extractDeterministicProfileCandidates({
      party: baseParty({
        kind: 'organization',
        name: 'Công ty Đủ Thông Tin',
        email: 'existing@congty.test',
        phone: '0900000001',
        taxCode: '0123456780',
        website: 'https://congty.test',
      }),
      channelIdentities: [
        { conversationId: 'c1', sourceKind: 'email_sender', value: 'other@congty.test' },
        { conversationId: 'c2', sourceKind: 'whatsapp_sender', value: '84900000004' },
      ],
      bookings: [{ id: 'b1', title: 'Tư vấn', email: 'book@congty.test', phone: '0987654321', note: 'MST 0312345670' }],
      messages: [{ id: 'm1', conversationId: 'c1', head: 'Email new@congty.test MST 0101234564', tail: '' }],
    });

    expect(result.fields).toEqual([]);
  });

  it('applies priority: verified channel identity > confirmed booking > newest inbound message, and prioritizes preferredConversationId', () => {
    const result = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'organization', name: 'Công ty Ưu Tiên', website: 'https://existing-priority.test' }),
      preferredConversationId: 'c-selected',
      channelIdentities: [
        { conversationId: 'c-other', sourceKind: 'email_sender', value: 'other-thread@acme.test' },
        { conversationId: 'c-selected', sourceKind: 'email_sender', value: 'selected-thread@acme.test' },
        { conversationId: 'c-wa', sourceKind: 'whatsapp_sender', value: '84912345678' },
      ],
      bookings: [
        { id: 'b1', title: 'Hẹn demo', email: 'booking@acme.test', phone: '0987654321', note: 'MST 0123456780' },
      ],
      messages: [
        { id: 'm-new', conversationId: 'c-other', head: 'Email msg@acme.test MST 0312345670', tail: '' },
        { id: 'm-selected', conversationId: 'c-selected', head: 'MST 0101234564', tail: '' },
      ],
    });

    expect(result.fields).toEqual([
      {
        field: 'email',
        value: 'selected-thread@acme.test',
        sourceKind: 'email_sender',
        sourceId: 'c-selected',
        excerpt: 'selected-thread@acme.test',
        tainted: true,
      },
      {
        field: 'phone',
        value: '0912345678',
        sourceKind: 'whatsapp_sender',
        sourceId: 'c-wa',
        excerpt: '84912345678',
        tainted: true,
      },
      {
        field: 'taxCode',
        value: '0123456780',
        sourceKind: 'booking',
        sourceId: 'b1',
        excerpt: expect.stringContaining('0123456780'),
        tainted: true,
      },
    ]);
  });

  it('extracts deterministic website from verified email_sender domain, booking note, or inbound message URL without overwriting existing website or suggesting jobTitle', () => {
    const freeEmail = ['khach', 'gmail.com'].join('@');
    // 1. Verified non-free-mail email_sender derives https://<domain>, skipping org excludedDomains.
    const fromVerifiedSender = extractDeterministicProfileCandidates({
      party: baseParty({ email: 'kept@partner.test' }),
      excludedDomains: ['ourshop.test'],
      channelIdentities: [
        { conversationId: 'c-own', sourceKind: 'email_sender', value: 'support@ourshop.test' },
        { conversationId: 'c-free', sourceKind: 'email_sender', value: freeEmail },
        { conversationId: 'c-partner', sourceKind: 'email_sender', value: 'sales@partner.test' },
      ],
      messages: [
        {
          id: 'm1',
          conversationId: 'c-partner',
          head: 'Giám đốc Kinh doanh - xem thêm https://secondary.test',
          tail: '',
        },
      ],
    });
    expect(fromVerifiedSender.fields).toEqual([
      {
        field: 'website',
        value: 'https://partner.test',
        sourceKind: 'email_sender',
        sourceId: 'c-partner',
        excerpt: 'sales@partner.test',
        tainted: true,
      },
    ]);
    expect(fromVerifiedSender.fields.find((f) => f.field === 'jobTitle')).toBeUndefined();

    // 2. Confirmed booking note URL when no verified corporate email_sender exists, ignoring private/localhost URLs.
    const fromBooking = extractDeterministicProfileCandidates({
      party: baseParty(),
      excludedDomains: ['ourshop.test'],
      bookings: [
        {
          id: 'b1',
          title: 'Tư vấn',
          email: null,
          phone: null,
          note: 'Đặt từ http://localhost:3000 hoặc https://ourshop.test/home - web chính: https://booking-client.test/gioi-thieu.',
        },
      ],
    });
    expect(fromBooking.fields).toEqual([
      {
        field: 'website',
        value: 'https://booking-client.test/gioi-thieu',
        sourceKind: 'booking',
        sourceId: 'b1',
        excerpt: expect.stringContaining('https://booking-client.test/gioi-thieu'),
        tainted: true,
      },
    ]);

    // 3. Explicit URL in inbound message tail, and never overwrite existing website.
    const fromMsg = extractDeterministicProfileCandidates({
      party: baseParty(),
      messages: [
        {
          id: 'm2',
          conversationId: 'c1',
          head: 'Chào bạn,',
          tail: 'Xem bảng giá tại https://hoamai.test/bang-gia.',
        },
      ],
    });
    expect(fromMsg.fields).toEqual([
      {
        field: 'website',
        value: 'https://hoamai.test/bang-gia',
        sourceKind: 'conversation_message',
        sourceId: 'm2',
        excerpt: expect.stringContaining('https://hoamai.test/bang-gia'),
        tainted: true,
      },
    ]);

    const alreadyPopulated = extractDeterministicProfileCandidates({
      party: baseParty({ email: 'kept@partner.test', website: 'https://existing.test' }),
      channelIdentities: [{ conversationId: 'c1', sourceKind: 'email_sender', value: 'sales@partner.test' }],
      messages: [{ id: 'm3', conversationId: 'c1', head: 'https://other.test', tail: '' }],
    });
    expect(alreadyPopulated.fields).toEqual([]);
  });

  it('excludes org own contact domain and inbound tokens from email suggestions', () => {
    const result = extractDeterministicProfileCandidates({
      party: baseParty({ kind: 'person' }),
      excludedEmails: ['support@ourshop.test'],
      excludedDomains: ['ourshop.test'],
      excludedLocalTokens: ['convtoken123'],
      messages: [
        {
          id: 'm1',
          conversationId: 'c1',
          head: 'Trả lời tới support@ourshop.test hoặc convtoken123+reply@in.ludy.test. Email của tôi là khach@client.test.',
          tail: '',
        },
      ],
    });

    expect(result.fields.find((f) => f.field === 'email')?.value).toBe('khach@client.test');
  });
});
