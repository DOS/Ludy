// SPDX-License-Identifier: AGPL-3.0-only
// The contact-name placeholder of a saved reply (#3102): `{tên}` is filled with the contact's name, and with no usable name it is dropped cleanly, so no
// brace ever stays in a text that goes to a customer.
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_BULK_MAX,
  contactNameOf,
  fillNamePlaceholder,
  fillSavedReplyPlaceholders,
  hasNamePlaceholder,
  SAVED_REPLY_BOOKING_PLACEHOLDER,
  SAVED_REPLY_COMPANY_PLACEHOLDER,
  SAVED_REPLY_DEAL_PLACEHOLDER,
  SAVED_REPLY_NAME_PLACEHOLDER,
  SAVED_REPLY_PLACEHOLDERS,
  SAVED_REPLY_PORTAL_URL_PLACEHOLDER,
  zConversationBulkAssign,
  zConversationBulkResolve,
} from '../src/index.ts';

describe('hasNamePlaceholder', () => {
  it('sees the placeholder in its spellings and nothing else', () => {
    expect(SAVED_REPLY_NAME_PLACEHOLDER).toBe('{tên}');
    expect(hasNamePlaceholder('Chào {tên}!')).toBe(true);
    expect(hasNamePlaceholder('Chào {Tên}!')).toBe(true);
    expect(hasNamePlaceholder('Chào {TÊN}!')).toBe(true);
    expect(hasNamePlaceholder('Chào {ten}!')).toBe(true);
    expect(hasNamePlaceholder('Chào { tên }!')).toBe(true);
    // A name typed with combining marks (NFD) is the same name.
    expect(hasNamePlaceholder('Chào {tên}!')).toBe(true);
    // Called twice on the same text, it answers the same (no state kept between calls).
    expect(hasNamePlaceholder('{tên}')).toBe(true);
    expect(hasNamePlaceholder('{tên}')).toBe(true);
    expect(hasNamePlaceholder('Chào anh!')).toBe(false);
    expect(hasNamePlaceholder('Giá [giá] ạ')).toBe(false);
    expect(hasNamePlaceholder('{tên khách}')).toBe(false);
    expect(hasNamePlaceholder('{giá}')).toBe(false);
    expect(hasNamePlaceholder('{name}')).toBe(false);
    expect(hasNamePlaceholder('{customer}')).toBe(false);
    expect(hasNamePlaceholder('{{foo}}')).toBe(false);
    expect(hasNamePlaceholder('')).toBe(false);
  });
});

describe('contactNameOf', () => {
  it('picks the linked contact name first, then displayName, and trims whitespace', () => {
    expect(contactNameOf({ partyName: 'Chị Mai Hương', displayName: 'mai.huong.99' })).toBe('Chị Mai Hương');
    expect(contactNameOf({ partyName: '   ', displayName: ' Lan ' })).toBe('Lan');
    expect(contactNameOf({ partyName: null, displayName: '  ' })).toBeNull();
  });
});

describe('fillNamePlaceholder', () => {
  it('puts the name in every place the placeholder stands', () => {
    expect(fillNamePlaceholder('Chào {tên}, cảm ơn {tên} đã nhắn shop ạ.', 'Mai Hương')).toBe('Chào Mai Hương, cảm ơn Mai Hương đã nhắn shop ạ.');
    expect(fillNamePlaceholder('Dạ {Tên} ơi', '  Linh  ')).toBe('Dạ Linh ơi');
  });

  it('leaves a text with no placeholder exactly as it is', () => {
    const body = 'Dạ  shop còn hàng ạ ,  mời bạn ghé shop .';
    expect(fillNamePlaceholder(body, 'Lan')).toBe(body);
    expect(fillNamePlaceholder(body, null)).toBe(body);
  });

  it('never lets a name write a placeholder or a special replacement pattern', () => {
    expect(fillNamePlaceholder('Chào {tên}!', '{tên}')).toBe('Chào tên!');
    expect(hasNamePlaceholder(fillNamePlaceholder('Chào {tên}!', '{ten} {Tên}'))).toBe(false);
    // "$&" and "$1" are plain text in a name, not a replacement pattern.
    expect(fillNamePlaceholder('Chào {tên}!', "$& $1 $'")).toBe("Chào $& $1 $'!");
  });

  it('cleans a name: one line, no control or invisible characters, at most 100 characters', () => {
    expect(fillNamePlaceholder('Chào {tên}!', 'Lan\nAnh\t​Nguyễn')).toBe('Chào Lan Anh Nguyễn!');
    const long = 'a'.repeat(300);
    expect(fillNamePlaceholder('{tên}', long)).toBe('a'.repeat(100));
    // A name that is nothing once cleaned is no name.
    expect(fillNamePlaceholder('Chào {tên}!', '​ \n')).toBe('Chào!');
    expect(fillNamePlaceholder('Chào {tên}!', '{}')).toBe('Chào!');
  });

  it('drops the placeholder cleanly when there is no name: no braces, no double space, no stray mark', () => {
    for (const name of [null, undefined, '', '   ']) {
      expect(fillNamePlaceholder('Chào {tên}, shop còn hàng ạ.', name)).toBe('Chào, shop còn hàng ạ.');
    }
    expect(fillNamePlaceholder('Chào anh {tên}!', null)).toBe('Chào anh!');
    expect(fillNamePlaceholder('Cảm ơn {tên} nhiều nhé', null)).toBe('Cảm ơn nhiều nhé');
    expect(fillNamePlaceholder('Cảm ơn bạn {tên}.', null)).toBe('Cảm ơn bạn.');
    expect(fillNamePlaceholder('{tên}, shop còn hàng ạ', null)).toBe('shop còn hàng ạ');
    expect(fillNamePlaceholder('Chào,\n{tên}: shop còn hàng ạ', null)).toBe('Chào,\nshop còn hàng ạ');
    expect(fillNamePlaceholder('Dạ {tên} {tên} ơi', null)).toBe('Dạ ơi');
    expect(fillNamePlaceholder('Dạ chào bạn, {tên}!', null)).toBe('Dạ chào bạn!');
    expect(fillNamePlaceholder('{tên}', null)).toBe('');
  });

  it('keeps line breaks and the words around a dropped placeholder', () => {
    expect(fillNamePlaceholder('Chào {tên}\nShop mở cửa 8h đến 21h.\n\nCảm ơn {tên}', null)).toBe('Chào\nShop mở cửa 8h đến 21h.\n\nCảm ơn');
  });

  it('tidies only around the dropped placeholder and leaves the rest of the text as written', () => {
    expect(fillNamePlaceholder('Chào {tên}. Gồm: áo ...và nhiều hơn', null)).toBe('Chào. Gồm: áo ...và nhiều hơn');
    expect(fillNamePlaceholder('Cảm ơn {tên} :) hẹn gặp', null)).toBe('Cảm ơn :) hẹn gặp');
    expect(fillNamePlaceholder('{tên}\n:) vui\n  - mục 1  x', null)).toBe(':) vui\n  - mục 1  x');
    expect(fillNamePlaceholder('Mở 8 : 30 cho {tên}', null)).toBe('Mở 8 : 30 cho');
    expect(fillNamePlaceholder('(Chị {tên}) ơi', null)).toBe('(Chị) ơi');
    expect(fillNamePlaceholder('({tên} ơi)', null)).toBe('(ơi)');
    expect(fillNamePlaceholder('Chào, {tên}, shop có ạ', null)).toBe('Chào, shop có ạ');
  });

  it('fills a placeholder written with doubled braces, leaving no brace', () => {
    expect(fillNamePlaceholder('Chào {{tên}}!', 'Mai')).toBe('Chào Mai!');
    expect(fillNamePlaceholder('Chào {{tên}}!', null)).toBe('Chào!');
  });

  it('stays fast on a long run of braces and spaces, and still finds a placeholder at its end', () => {
    const started = Date.now();
    const braces = '{'.repeat(8000);
    expect(hasNamePlaceholder(braces)).toBe(false);
    expect(fillNamePlaceholder(`${braces}{tên}`, 'Lan').endsWith('Lan')).toBe(true);
    expect(hasNamePlaceholder(`{${' '.repeat(8000)}`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('never leaves a placeholder behind, whichever name or none is given', () => {
    const bodies = ['{tên}', '{{tên}}', 'x {tên}} y', 'a {tên}{tên} b', '{ten}, {Tên}; { TÊN }!', 'Xin chào {tên}'];
    for (const body of bodies) {
      for (const name of [null, '', 'Lan', '{tên}', '{{tên}}']) {
        const out = fillNamePlaceholder(body, name);
        expect(hasNamePlaceholder(out)).toBe(false);
        expect(out).not.toMatch(/[{}]/u);
      }
    }
  });
});

describe('fillSavedReplyPlaceholders (#9086)', () => {
  it('substitutes contact name, company name, next booking time, and open deal title as plain text', () => {
    expect(SAVED_REPLY_COMPANY_PLACEHOLDER).toBe('{công_ty}');
    expect(SAVED_REPLY_BOOKING_PLACEHOLDER).toBe('{lịch_hẹn}');
    expect(SAVED_REPLY_DEAL_PLACEHOLDER).toBe('{cơ_hội}');
    expect(SAVED_REPLY_PORTAL_URL_PLACEHOLDER).toBe('{{party.portal_url}}');
    expect(SAVED_REPLY_PLACEHOLDERS).toEqual(['{tên}', '{công_ty}', '{lịch_hẹn}', '{cơ_hội}', '{{party.portal_url}}']);
    const template = 'Chào {tên} ({công_ty}), hẹn {lịch_hẹn} trao đổi về {cơ_hội}.';
    const out = fillSavedReplyPlaceholders(template, {
      contactName: 'Chị Hương',
      companyName: 'Công ty An Khang',
      nextBookingTime: '09:30 20/12/2026',
      openDealTitle: 'Gói phần mềm Q1',
    });
    expect(out).toBe('Chào Chị Hương (Công ty An Khang), hẹn 09:30 20/12/2026 trao đổi về Gói phần mềm Q1.');
  });

  it('drops missing or unlinked fields cleanly without braces, null literals, or re-injection', () => {
    expect(
      fillSavedReplyPlaceholders('Chào {tên} ({công_ty}), lịch {lịch_hẹn} cho {cơ_hội}.', {
        contactName: 'Lan\n\u200B{cơ_hội}',
        companyName: null,
        nextBookingTime: undefined,
        openDealTitle: '  ',
      }),
    ).toBe('Chào Lan cơ_hội, lịch cho.');
    expect(
      fillSavedReplyPlaceholders('Hi {tên}, {company} / {booking} / {deal}!', {
        contactName: null,
        companyName: 'Minh Tâm Co',
        nextBookingTime: null,
        openDealTitle: null,
      }),
    ).toBe('Hi, Minh Tâm Co / /!');
  });

  it('leaves literal {name} and plain text without supported placeholders unchanged', () => {
    const raw = 'Chào anh, giá {name} 100k ạ';
    expect(fillSavedReplyPlaceholders(raw, { contactName: 'Lan', companyName: 'X' })).toBe(raw);
    const nfd = 'Cha\u0300o ba\u0323n \uE000';
    expect(fillSavedReplyPlaceholders(nfd, { contactName: 'Lan' })).toBe(nfd);
    expect(hasNamePlaceholder(raw)).toBe(false);
  });

  it('substitutes {{party.portal_url}} only for valid fragment customer portal URLs and drops it cleanly otherwise (#12389)', () => {
    const validUrl = `https://app.ludy.vn/-/customer#${'A'.repeat(43)}`;
    expect(
      fillSavedReplyPlaceholders('Chào {tên}, anh/chị xem hồ sơ tại {{party.portal_url}} ạ.', {
        contactName: 'Lan',
        portalUrl: validUrl,
      }),
    ).toBe(`Chào Lan, anh/chị xem hồ sơ tại ${validUrl} ạ.`);

    // Missing, null, or malformed URLs drop the placeholder cleanly with zero raw braces left behind.
    for (const bad of [null, undefined, '', '   ', 'javascript:alert(1)', 'https://app.ludy.vn/-/customer?token=abc', 'https://app.ludy.vn/-/customer#short']) {
      const out = fillSavedReplyPlaceholders('Mời anh/chị xem: {{party.portal_url}}', { portalUrl: bad });
      expect(out).not.toContain('{{');
      expect(out).not.toContain('}}');
      expect(out).not.toContain('party.portal_url');
      expect(out).toBe('Mời anh/chị xem:');
    }
  });
});

describe('bulk triage schemas (#9086)', () => {
  const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;

  it('enforces strict objects, unique IDs, and the 50-thread limit', () => {
    expect(CONVERSATION_BULK_MAX).toBe(50);
    expect(zConversationBulkResolve.safeParse({ conversationIds: Array.from({ length: 50 }, (_, i) => id(i + 1)), action: 'resolve' }).success).toBe(true);
    expect(zConversationBulkResolve.safeParse({ conversationIds: Array.from({ length: 51 }, (_, i) => id(i + 1)), action: 'resolve' }).success).toBe(false);
    expect(zConversationBulkResolve.safeParse({ conversationIds: [], action: 'resolve' }).success).toBe(false);
    expect(zConversationBulkResolve.safeParse({ conversationIds: [id(1), id(1)], action: 'reopen' }).success).toBe(false);
    expect(zConversationBulkResolve.safeParse({ conversationIds: [id(1)], action: 'resolve', extra: 1 }).success).toBe(false);

    expect(zConversationBulkAssign.safeParse({ conversationIds: [id(1)], assigneeUserId: id(2) }).success).toBe(true);
    expect(zConversationBulkAssign.safeParse({ conversationIds: [id(1)], assigneeUserId: null }).success).toBe(true);
    expect(zConversationBulkAssign.safeParse({ conversationIds: [id(1), id(1)], assigneeUserId: null }).success).toBe(false);

    // Uppercase UUIDs normalize to lowercase before deduplication and handler lookup.
    const upperHex = '01900000-0000-7000-8000-0000000000AB';
    const parsedResolve = zConversationBulkResolve.safeParse({ conversationIds: [upperHex], action: 'resolve' });
    expect(parsedResolve.success).toBe(true);
    if (parsedResolve.success) expect(parsedResolve.data.conversationIds).toEqual([upperHex.toLowerCase()]);
    expect(zConversationBulkResolve.safeParse({ conversationIds: [upperHex, upperHex.toLowerCase()], action: 'resolve' }).success).toBe(false);
    const parsedAssign = zConversationBulkAssign.safeParse({ conversationIds: [upperHex], assigneeUserId: '01900000-0000-7000-8000-0000000000CD' });
    expect(parsedAssign.success).toBe(true);
    if (parsedAssign.success) {
      expect(parsedAssign.data.conversationIds).toEqual([upperHex.toLowerCase()]);
      expect(parsedAssign.data.assigneeUserId).toBe('01900000-0000-7000-8000-0000000000cd');
    }
  });
});
