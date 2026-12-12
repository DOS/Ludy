// SPDX-License-Identifier: AGPL-3.0-only
// Contract tests for Meta Lead Ads contact extraction, body formatting, and conversation kind rules (#8175).
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_KINDS,
  CONVERSATION_PROVIDER_RULES,
  LEAD_CONTACT_DEFAULT_NAME,
  LEAD_DEAL_DEFAULT_TITLE,
  extractLeadContact,
  formatLeadBody,
} from '../src/conversations.ts';

describe('Meta Lead Ads contract helpers (#8175)', () => {
  it('registers lead in CONVERSATION_KINDS and facebook_page provider rules', () => {
    expect(CONVERSATION_KINDS).toContain('lead');
    expect(CONVERSATION_PROVIDER_RULES.facebook_page?.kinds).toContain('lead');
    expect(LEAD_DEAL_DEFAULT_TITLE.length).toBeGreaterThan(0);
    expect(LEAD_CONTACT_DEFAULT_NAME.length).toBeGreaterThan(0);
  });

  it('extracts name, phone, and email across English and Vietnamese form keys (including đ/Đ) and strips control characters', () => {
    expect(
      extractLeadContact([
        { name: 'full_name', values: ['Nguyễn\u0007 Minh Anh'] },
        { name: 'phone_number', values: ['+84 900 000 111'] },
        { name: 'email', values: ['Anh@Example.Test'] },
      ]),
    ).toEqual({
      name: 'Nguyễn Minh Anh',
      phone: '+84 900 000 111',
      email: 'anh@example.test',
    });

    expect(
      extractLeadContact([
        { name: 'Họ', values: ['Trần'] },
        { name: 'Tên', values: ['Hải'] },
        { name: 'Số điện thoại', values: ['SĐT: 0900 000 222'] },
        { name: 'work_email', values: ['not-an-email'] },
      ]),
    ).toEqual({
      name: 'Trần Hải',
      phone: '0900 000 222',
      email: null,
    });

    expect(
      extractLeadContact([
        { name: 'SĐT', values: ['0900 000 333'] },
        { name: 'email', values: ['bad@@host'] },
      ]),
    ).toEqual({
      name: null,
      phone: '0900 000 333',
      email: null,
    });

    expect(
      extractLeadContact([
        { name: 'phone_number', values: ['12'] },
        { name: 'email', values: ['bad@@host'] },
      ]),
    ).toEqual({
      name: null,
      phone: null,
      email: null,
    });
  });

  it('formats lead form answers cleanly into one readable text body', () => {
    const body = formatLeadBody([
      { name: 'full_name', values: ['Nguyễn Minh Anh'] },
      { name: 'nhu_cau_tu_van', values: ['Gói kế toán', 'Hóa đơn điện tử'] },
      { name: 'empty_field', values: ['   '] },
    ]);
    expect(body).toContain('Họ tên: Nguyễn Minh Anh');
    expect(body).toContain('nhu cau tu van: Gói kế toán, Hóa đơn điện tử');
    expect(body).not.toContain('empty_field');
  });
});
