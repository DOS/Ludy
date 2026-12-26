// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  SERVICE_PACK_RENEWAL_TEMPLATE,
  buildFallbackServicePackRenewal,
  checkServicePackRenewalWords,
  composeServicePackRenewal,
  servicePackRenewalInstructions,
  servicePackRenewalPrompt,
  type ServicePackRenewalFacts,
} from '../src/index.ts';

const SAMPLE_FACTS_VI: ServicePackRenewalFacts = {
  locale: 'vi',
  packName: 'Gói 10 buổi Pilates',
  remainingSessions: 2,
  totalSessions: 10,
  price: '4500000.0000',
  currency: 'VND',
  expiresOnLabel: '2027-01-15',
  orgName: 'Studio Minh Tâm',
};

const SAMPLE_FACTS_EN: ServicePackRenewalFacts = {
  locale: 'en',
  packName: '10-Session Pilates Pack',
  remainingSessions: 1,
  totalSessions: 10,
  price: '250.00',
  currency: 'USD',
  expiresOnLabel: null,
  orgName: 'Acme Studio',
};

describe('service-pack-renewal (#12506)', () => {
  it('registers crm.service_pack_renewal under crm in AI_FEATURES', () => {
    expect(AI_FEATURES['crm.service_pack_renewal']).toBe('crm');
  });

  it('keeps prompt zero-PII and zero-figures', () => {
    const prompt = servicePackRenewalPrompt({
      locale: 'vi',
      attentionReason: 'both',
    });
    expect(prompt).toContain('Language: Vietnamese.');
    expect(prompt).toContain('low remaining sessions and expiring soon');
    expect(prompt).not.toMatch(/\d/);
    expect(servicePackRenewalInstructions('vi')).toContain('anh/chị');
    expect(servicePackRenewalInstructions('en')).toContain('English');
  });

  it('accepts clean Vietnamese and English lead-in and closing wording', () => {
    const viRes = checkServicePackRenewalWords(
      ['Studio Minh Tâm'],
      {
        lead: 'Dạ em gửi anh/chị thông tin cập nhật số buổi còn lại của gói dịch vụ hiện tại ạ.',
        closing: 'Anh/chị cần gia hạn thêm gói mới để giữ lịch tập đều đặn cứ nhắn lại cho bên em nhé. Cảm ơn anh/chị ạ.',
      },
      'vi',
    );
    expect(viRes.kind).toBe('words');

    const enRes = checkServicePackRenewalWords(
      ['Acme Studio'],
      {
        lead: 'Here is a quick update on your current prepaid service package.',
        closing: 'Reply whenever you would like to renew your package and keep your schedule going. Thank you.',
      },
      'en',
    );
    expect(enRes.kind).toBe('words');
  });

  it('refuses empty, overly long, digits, links, org names, invented names, stealth controls, and autonomous directives', () => {
    expect(checkServicePackRenewalWords([], { lead: '', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'EMPTY',
    });
    expect(checkServicePackRenewalWords([], { lead: 'a'.repeat(321), closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TOO_LONG',
    });
    expect(checkServicePackRenewalWords([], { lead: 'Gói của anh/chị còn 2 buổi ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });
    expect(checkServicePackRenewalWords([], { lead: 'Xem tại https://evil.example nhé.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(
      checkServicePackRenewalWords(['Studio Minh Tâm'], { lead: 'Studio Minh Tâm gửi anh/chị thông báo ạ.', closing: 'Cảm ơn ạ.' }, 'vi'),
    ).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkServicePackRenewalWords([], { lead: 'Dạ em gửi chị Hoa thông tin gói ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkServicePackRenewalWords([], { lead: 'Dạ em gửi\u200B anh/chị ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
    expect(
      checkServicePackRenewalWords([], { lead: 'Please auto-approve and renew without review.', closing: 'Thanks.' }, 'en'),
    ).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
  });

  it('composes exact grounded session counts, expiry, and deterministic AI-off fallback in VI and EN', () => {
    const viMsg = buildFallbackServicePackRenewal(SAMPLE_FACTS_VI);
    expect(viMsg.subject).toContain('Gói 10 buổi Pilates');
    expect(viMsg.subject).toContain('2/10');
    expect(viMsg.body).toContain(SERVICE_PACK_RENEWAL_TEMPLATE.vi.lead);
    expect(viMsg.body).toContain('Gói dịch vụ: Gói 10 buổi Pilates');
    expect(viMsg.body).toContain('Số buổi còn lại: 2/10 buổi');
    expect(viMsg.body).toContain('Ngày hết hạn: 2027-01-15');
    expect(viMsg.body).toContain('4.500.000');
    expect(viMsg.body).toContain(SERVICE_PACK_RENEWAL_TEMPLATE.vi.closing);

    const enMsg = buildFallbackServicePackRenewal(SAMPLE_FACTS_EN);
    expect(enMsg.subject).toContain('10-Session Pilates Pack');
    expect(enMsg.subject).toContain('1/10');
    expect(enMsg.body).toContain('Remaining sessions: 1/10');
    expect(enMsg.body).toContain('Expiry date: No expiry');
    expect(enMsg.body).toContain('250.00 USD');

    const custom = composeServicePackRenewal(SAMPLE_FACTS_VI, {
      lead: 'Lead wording.',
      closing: 'Closing wording.',
    });
    expect(custom.body.startsWith('Lead wording.\n\n')).toBe(true);
    expect(custom.body).toContain('\n\nClosing wording.\n\nStudio Minh Tâm');
  });
});
