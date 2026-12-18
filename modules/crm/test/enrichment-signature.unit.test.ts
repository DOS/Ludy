// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for deterministic VN/EN email signature, quote, and booking contact extractor (#9547).
// Synthetic tax codes and phone numbers below intentionally fail real VN checksums.
import { describe, expect, it } from 'vitest';
import {
  coreCompanyKey,
  extractDeterministicSignatureCandidates,
  matchOrgCompanyRef,
  stripEmailQuotedTail,
  stripSignatureHtml,
  type SignaturePartyInput,
} from '../src/enrichment-signature.ts';

function emptyPerson(overrides: Partial<SignaturePartyInput> = {}): SignaturePartyInput {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'person',
    name: 'Nguyễn Văn An',
    email: null,
    phone: null,
    taxCode: null,
    jobTitle: null,
    address: null,
    website: null,
    companyId: null,
    ...overrides,
  };
}

describe('enrichment-signature deterministic extractor (#9547)', () => {
  it('extracts VN email signature fields, strips HTML/quoted reply tails, ignores fax, and links matched org company', () => {
    const html = `
      <div><p>Chào bạn, gửi báo giá nhé.</p></div>
      <div style="display:none"><script>alert(1)</script></div>
      <p>Trân trọng,<br>
      Nguyễn Văn An | Trưởng phòng Kinh doanh - Công ty TNHH Hoa Mai<br>
      MST: 0312345670 | Hotline: 0912 345 678 / Fax: 028 3822 9999<br>
      Email: an.nguyen@hoamai.test | Website: https://hoamai.test<br>
      Địa chỉ: 12 Lê Lợi, Quận 1, TP.HCM</p>
      <blockquote>
        <p>On Tue, Oct 1 2026 at 09:00, Our Team wrote:</p>
        <p>Chức danh: Giám đốc Khác | SĐT: 0900000009 | Công ty Đối thủ</p>
      </blockquote>
      <p>Vào Thứ Hai đã viết:<br>SĐT: 0999888777</p>
    `;

    const existingOrg = {
      id: '00000000-0000-4000-8000-000000000099',
      name: 'Cty TNHH Hoa Mai',
      email: 'sales@hoamai.test',
      website: 'https://hoamai.test',
      taxCode: '0312345670',
    };

    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson(),
      messages: [
        {
          id: 'm1',
          conversationId: 'c1',
          conversationKind: 'email',
          senderUnverified: false,
          externalUserId: 'an.nguyen@hoamai.test',
          body: html,
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [existingOrg],
      takenTaxCodes: new Set(['0312345670']),
      excludedEmails: ['our@ourorg.test'],
      excludedDomains: ['ourorg.test'],
      excludedLocalTokens: ['inbound-1'],
    });

    const byField = Object.fromEntries(drafts.map((d) => [d.field, d]));
    expect(byField.email).toMatchObject({ source: 'email_signature', proposedValue: 'an.nguyen@hoamai.test' });
    expect(byField.phone).toMatchObject({ source: 'email_signature', proposedValue: '0912345678' });
    expect(byField.job_title).toMatchObject({ source: 'email_signature', proposedValue: 'Trưởng phòng Kinh doanh' });
    expect(byField.website).toMatchObject({ source: 'email_signature', proposedValue: 'https://hoamai.test' });
    expect(byField.address).toMatchObject({ source: 'email_signature', proposedValue: '12 Lê Lợi, Quận 1, TP.HCM' });
    expect(byField.company).toMatchObject({
      source: 'email_signature',
      proposedValue: existingOrg.id,
      proposedLabel: existingOrg.name,
    });
    expect(byField.company?.createCompany).toBeUndefined();
    // Existing org MST is already in takenTaxCodes, so it does not duplicate onto person.
    expect(byField.tax_code).toBeUndefined();
  });

  it('extracts English email signatures and proposes createCompany when no org company matches', () => {
    const body = [
      'Hi team, please find our details below.',
      'Best regards,',
      'Tran Thi Binh',
      'Head of Procurement',
      'Company: Pacific Tech Co., Ltd.',
      'Tel: +84 900 000 001',
      'Address: Floor 8, 255 Nguyen Van Troi, Phu Nhuan District, HCMC',
      'Web: www.pacific-tech.test',
    ].join('\n');

    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p2', name: 'Tran Thi Binh' }),
      messages: [
        {
          id: 'm2',
          conversationId: 'c2',
          conversationKind: 'email',
          senderUnverified: false,
          externalUserId: 'binh@pacific-tech.test',
          body,
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: [],
      excludedDomains: ['ourorg.test'],
      excludedLocalTokens: [],
    });

    const byField = Object.fromEntries(drafts.map((d) => [d.field, d]));
    expect(byField.job_title?.proposedValue).toBe('Head of Procurement');
    expect(byField.phone?.proposedValue).toBe('0900000001');
    expect(byField.website?.proposedValue).toBe('https://www.pacific-tech.test');
    expect(byField.address?.proposedValue).toContain('255 Nguyen Van Troi');
    expect(byField.company).toMatchObject({
      source: 'email_signature',
      proposedValue: 'Pacific Tech Co., Ltd.',
      proposedLabel: 'Pacific Tech Co., Ltd.',
      createCompany: true,
    });
  });

  it('prioritizes confirmed quotes and bookings with clear provenance and skips fax / CCCD / taken MST / excluded hosts', () => {
    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p3', kind: 'organization', name: 'Cong ty Sao Mai' }),
      messages: [],
      quotes: [
        {
          id: 'q1',
          number: 'BG-2026-0001',
          status: 'accepted',
          buyerName: 'Cong ty Sao Mai',
          buyerTaxCode: '0123456780',
          buyerAddress: '45 Tran Hung Dao, Hoan Kiem, Ha Noi',
          buyerEmail: 'ap@saomai.test',
          remarks: 'Website: https://meet.google.com/ignored-room | Web: https://saomai.test',
        },
      ],
      bookings: [
        {
          id: 'b1',
          title: 'Demo san pham',
          visitorName: 'Le Minh',
          email: ['ignored', 'gmail.com'].join('@'),
          phone: null,
          note: 'Fax: 028 3822 0000 | CCCD: 079099001234 | Hotline: 0912 345 678',
        },
      ],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: [['ignored', 'gmail.com'].join('@')],
      excludedDomains: ['ourorg.test'],
      excludedLocalTokens: [],
    });

    const byField = Object.fromEntries(drafts.map((d) => [d.field, d]));
    expect(byField.email).toMatchObject({ source: 'quote', proposedValue: 'ap@saomai.test' });
    expect(byField.tax_code).toMatchObject({ source: 'quote', proposedValue: '0123456780' });
    expect(byField.address).toMatchObject({
      source: 'quote',
      proposedValue: '45 Tran Hung Dao, Hoan Kiem, Ha Noi',
    });
    expect(byField.website).toMatchObject({ source: 'quote', proposedValue: 'https://saomai.test' });
    expect(byField.phone).toMatchObject({ source: 'booking', proposedValue: '0912345678' });
  });

  it('does not invent email_signature website from stored party.email when party has only WhatsApp DM without signature', () => {
    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ email: 'an@minhanh.test' }),
      messages: [
        {
          id: 'm-wa',
          conversationId: 'c-wa',
          conversationKind: 'direct',
          senderUnverified: true,
          externalUserId: '84912345678',
          body: 'Chào bạn, liên hệ tôi qua số này nhé.',
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: [],
      excludedDomains: [],
      excludedLocalTokens: [],
    });

    expect(drafts).toEqual([]);
  });

  it('handles stripSignatureHtml, stripEmailQuotedTail, coreCompanyKey, and matchOrgCompanyRef cleanly', () => {
    const stripped = stripSignatureHtml('<div>Hi</div><blockquote>Old quote</blockquote><div>Footer</div>');
    expect(stripped).toBe('Hi\nFooter');

    const cleanedTail = stripEmailQuotedTail('Main signature line\nFrom: sales@example.com\nSent: Monday\nTel: 0900000009');
    expect(cleanedTail).toBe('Main signature line');

    // Quoted or forwarded body starting on line 0 strips cleanly without leaking third-party signature lines.
    expect(
      stripEmailQuotedTail('--- Forwarded message ---\nFrom: other@other.test\nTel: 0900000008\nCEO Other'),
    ).toBe('');
    expect(stripEmailQuotedTail('From: other@other.test\nSent: Monday\nTel: 0900000008')).toBe('');

    expect(coreCompanyKey('Công ty TNHH Thương mại Hoa Mai')).toBe('hoa mai');
    expect(
      matchOrgCompanyRef(
        { companyName: 'Cty CP Hoa Mai', excludedDomains: new Set() },
        [{ id: 'co-1', name: 'Công ty TNHH Hoa Mai', email: null, website: null, taxCode: null }],
      )?.id,
    ).toBe('co-1');
  });

  it('does not propose createCompany from a renamed personal buyer_name on quotes without corporate cue', () => {
    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-renamed', name: 'Anh An (Khach VIP)' }),
      messages: [],
      quotes: [
        {
          id: 'q-renamed',
          number: 'BG-2026-0099',
          status: 'sent',
          buyerName: 'Nguyen Van An',
          buyerTaxCode: null,
          buyerAddress: null,
          buyerEmail: null,
          remarks: null,
        },
      ],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: [],
      excludedDomains: [],
      excludedLocalTokens: [],
    });

    expect(drafts.some((d) => d.field === 'company')).toBe(false);

    const corpDrafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-corp', name: 'Anh An (Khach VIP)' }),
      messages: [],
      quotes: [
        {
          id: 'q-corp',
          number: 'BG-2026-0100',
          status: 'sent',
          buyerName: 'Cong ty Co phan Hoa Mai',
          buyerTaxCode: null,
          buyerAddress: null,
          buyerEmail: null,
          remarks: null,
        },
      ],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: [],
      excludedDomains: [],
      excludedLocalTokens: [],
    });

    expect(corpDrafts.find((d) => d.field === 'company')).toMatchObject({
      source: 'quote',
      proposedValue: 'Cong ty Co phan Hoa Mai',
      createCompany: true,
    });
  });

  it('uses an already-taken company MST as a matching hint in bookings/signatures without duplicating the company, and decodes named, semicolonless, and quote-attributed HTML', () => {
    expect(
      stripSignatureHtml(
        '<p>Email: erased&commat;cluster&period;test | Bare: erased&#64cluster.test | UpperHex: erased&#X40privacy.test | Padded: erased&#00000064;cluster&#X000002E;test | Zwj: erased&zwj;@cluster.test | Inline: <span>erased</span><span>@</span><b>cluster</b>.test | Comment: erased<!-- s -->@cluster.test | ShortComment: erased<!-->@cluster.test | DblAttr: erased<span title=">">@</span>cluster.test | SglAttr: erased<b data-q=\'>\'>@</b>cluster.test | CommentAttr: erased<span title="<!--" data-end="</blockquote>">@</span>cluster.test</p><blockquote data-x=">"><p>Quoted secret: skip@bad.test</p></blockquote><script>var q="</notscript><div title=\'>\'>";</script>',
      ),
    ).toBe(
      'Email: erased@cluster.test | Bare: erased@cluster.test | UpperHex: erased@privacy.test | Padded: erased@cluster.test | Zwj: erased@cluster.test | Inline: erased@cluster.test | Comment: erased@cluster.test | ShortComment: erased@cluster.test | DblAttr: erased@cluster.test | SglAttr: erased@cluster.test | CommentAttr: erased@cluster.test',
    );

    const attrSuppressedDrafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-attr-sup', name: 'Vo Thi Thu' }),
      messages: [
        {
          id: 'm-attr-sup',
          conversationId: 'c-attr-sup',
          conversationKind: 'email',
          senderUnverified: false,
          externalUserId: 'public@cluster.test',
          body: '<p>Tran trong,<br>Email: erased<span title=">">@</span><b data-q=\'>\'>cluster</b>.test<br>Hotline: 0900000006</p>',
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: ['erased@cluster.test', 'public@cluster.test'],
      excludedDomains: [],
      excludedLocalTokens: [],
    });
    expect(attrSuppressedDrafts.some((d) => d.field === 'email')).toBe(false);
    expect(attrSuppressedDrafts.find((d) => d.field === 'phone')?.proposedValue).toBe('0900000006');

    const existingOrg = {
      id: 'co-acme',
      name: 'Cong ty TNHH Acme Viet Nam',
      email: null,
      website: null,
      taxCode: '0312345670',
    };
    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-mst-match', name: 'Le Quoc Minh' }),
      messages: [],
      quotes: [],
      bookings: [
        {
          id: 'b-mst-match',
          title: 'Tu van giai phap',
          visitorName: 'Le Quoc Minh',
          email: null,
          phone: null,
          note: 'Company: ACME VN\nMST: 0312345670',
        },
      ],
      orgCompanies: [existingOrg],
      takenTaxCodes: new Set(['0312345670']),
      excludedEmails: [],
      excludedDomains: [],
      excludedLocalTokens: [],
    });

    const byField = Object.fromEntries(drafts.map((d) => [d.field, d]));
    expect(byField.tax_code).toBeUndefined();
    expect(byField.company).toMatchObject({
      source: 'booking',
      proposedValue: 'co-acme',
      proposedLabel: 'Cong ty TNHH Acme Viet Nam',
    });
    expect(byField.company?.createCompany).toBeUndefined();
  });

  it('ignores parenthesized fax area codes and never matches different companies via freemail domains', () => {
    const gmailAlpha = {
      id: 'co-alpha',
      name: 'Cong ty TNHH Alpha',
      email: ['alpha', 'gmail.com'].join('@'),
      website: 'https://gmail.com',
      taxCode: null,
    };
    const drafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-fax-gmail', name: 'Tran Thi Lan' }),
      messages: [
        {
          id: 'm-fax-paren',
          conversationId: 'c-fax',
          conversationKind: 'email',
          senderUnverified: true,
          externalUserId: ['buyer', 'gmail.com'].join('@'),
          body: [
            'Tran trong,',
            'Company: Beta Co., Ltd.',
            'Fax: (028) 3822 1111',
            'Tel: (028) 3822 2222',
          ].join('\n'),
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [gmailAlpha],
      takenTaxCodes: new Set(),
      excludedEmails: [],
      excludedDomains: [],
      excludedLocalTokens: [],
    });

    const byField = Object.fromEntries(drafts.map((d) => [d.field, d]));
    expect(byField.phone?.proposedValue).toBe('02838222222');
    expect(byField.company).toMatchObject({
      proposedValue: 'Beta Co., Ltd.',
      createCompany: true,
    });
  });

  it('collapses phrasing, <output>, and custom inline elements while preserving block and table-cell boundaries (#9604)', () => {
    expect(
      stripSignatureHtml(
        '<p>Output: erased<output>@</output>privacy.test | Custom: erased<x-custom-el data-x=">">@</x-custom-el>privacy.test</p><table><tr><td>Email:</td><td>erased<output>@</output>privacy.test</td></tr><tr><td>Hotline:</td><td>0900000007</td></tr></table>',
      ),
    ).toBe(
      'Output: erased@privacy.test | Custom: erased@privacy.test\nEmail: erased@privacy.test\nHotline: 0900000007',
    );

    const suppressedDrafts = extractDeterministicSignatureCandidates({
      party: emptyPerson({ id: 'p-output-sup', name: 'Pham Minh Duc' }),
      messages: [
        {
          id: 'm-output-sup',
          conversationId: 'c-output-sup',
          conversationKind: 'email',
          senderUnverified: false,
          externalUserId: 'public@privacy.test',
          body: '<p>Tran trong,<br>Email: erased<output>@</output>privacy.test | Alt: custom<x-inline>@</x-inline>privacy.test<br>Hotline: 0900000007</p>',
        },
      ],
      quotes: [],
      bookings: [],
      orgCompanies: [],
      takenTaxCodes: new Set(),
      excludedEmails: ['erased@privacy.test', 'custom@privacy.test', 'public@privacy.test'],
      excludedDomains: [],
      excludedLocalTokens: [],
    });
    expect(suppressedDrafts.some((d) => d.field === 'email')).toBe(false);
    expect(suppressedDrafts.find((d) => d.field === 'phone')?.proposedValue).toBe('0900000007');
  });
});
