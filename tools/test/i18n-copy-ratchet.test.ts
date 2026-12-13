// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for tools/ci/i18n-copy-ratchet.mjs (#7771, #8209).
import { describe, expect, it } from 'vitest';
import {
  EMAIL_JARGON_ALLOWLIST,
  LITERAL_COWORKER_ALLOWLIST,
  auditCatalogs,
  evaluateBaseline,
  stripPlaceholders,
} from '../ci/i18n-copy-ratchet.mjs';

describe('i18n-copy-ratchet', () => {
  it('strips simple ICU placeholders while preserving prose inside plural branches', () => {
    expect(stripPlaceholders('Nhờ {sales} và {marketing} xem lúc {time}')).toBe('Nhờ  và  xem lúc ');
    expect(stripPlaceholders('{count, plural, other {Dy chuẩn bị # bản nháp}}')).toContain('Dy chuẩn bị');
  });

  it('hard-fails on literal Dy, Uy, or Hy in vi.ts and en.ts', () => {
    const res = auditCatalogs(
      {
        a: 'Dy đã chuẩn bị bản tóm tắt',
        b: 'Gọi Uy khi cần',
        c: 'Hy đang xử lý',
        ok: '{sales} và {marketing} cùng {system} đã sẵn sàng; khách Uyên và Uyển đã xác nhận',
      },
      {
        a: 'Dy prepared a brief',
        b: 'Ask {marketing} when needed',
        c: '{system} is running',
        ok: '{sales}, {marketing}, and {system} are ready; Uyên confirmed',
      },
    );
    const rules = res.hardFailures.map(
      (f: { locale: string; key: string; rule: string; matched: string }) => `${f.locale}:${f.key}:${f.rule}:${f.matched}`,
    );
    expect(rules).toEqual([
      'vi.ts:a:literal-coworker-name:Dy',
      'vi.ts:b:literal-coworker-name:Uy',
      'vi.ts:c:literal-coworker-name:Hy',
      'en.ts:a:literal-coworker-name:Dy',
    ]);
  });

  it('hard-fails on literal Social in vi.ts only', () => {
    const res = auditCatalogs(
      {
        bad: 'Xem kết quả Social của tổ chức',
        ok: 'Xem kết quả Hộp thư & Bài đăng của tổ chức',
      },
      {
        bad: 'View Social results for the organization',
        ok: 'View Social results for the organization',
      },
    );
    expect(res.hardFailures).toEqual([
      expect.objectContaining({
        locale: 'vi.ts',
        key: 'bad',
        rule: 'forbidden-app-name-social',
        matched: 'Social',
      }),
    ]);
  });

  it('hard-fails on unexplained email jargon in vi.ts while allowing explained DNS setup labels', () => {
    const res = auditCatalogs(
      {
        email: {
          purpose: {
            spf: 'SPF (máy chủ được phép gửi)',
            dkim: 'DKIM (chữ ký xác thực tên miền)',
            dmarc: 'DMARC (chính sách chống giả mạo)',
          },
          badSmtp: 'SMTP thuần chỉ phát hiện lỗi qua DSN',
          badSpf: 'Thiếu bản ghi SPF và DKIM',
        },
      },
      {
        email: {
          purpose: {
            spf: 'SPF',
            dkim: 'DKIM',
            dmarc: 'DMARC',
          },
          badSmtp: 'Plain SMTP detects hard bounces via DSN',
          badSpf: 'Missing SPF and DKIM records',
        },
      },
    );
    expect(EMAIL_JARGON_ALLOWLIST.has('email.purpose.spf')).toBe(true);
    expect(EMAIL_JARGON_ALLOWLIST.has('email.purpose.dkim')).toBe(true);
    expect(EMAIL_JARGON_ALLOWLIST.has('email.purpose.dmarc')).toBe(true);
    expect(res.hardFailures.map((f: { locale: string; key: string; rule: string }) => `${f.locale}:${f.key}:${f.rule}`)).toEqual([
      'vi.ts:email.badSmtp:unexplained-email-jargon',
      'vi.ts:email.badSpf:unexplained-email-jargon',
    ]);
  });

  it('ratchets legacy Vy/Ly keys and fails any new literal Vy/Ly outside the permission allowlist', () => {
    const audit = auditCatalogs(
      {
        kernelErrors: { codes: { VY_NOT_ALLOWED: 'Bạn chưa được phép làm việc với Vy' } },
        legacyKey: 'Vy đang tóm tắt',
        brandNewKey: 'Ly vừa kiểm tra xong',
        placeholderOk: '{gm} và {finance} đã hoàn tất',
      },
      {
        kernelErrors: { codes: { VY_NOT_ALLOWED: 'You are not allowed to work with Vy' } },
        legacyKey: 'Vy is summarizing',
        brandNewKey: 'Ly finished checking',
        placeholderOk: '{gm} and {finance} finished',
      },
    );
    expect(LITERAL_COWORKER_ALLOWLIST.has('kernelErrors.codes.VY_NOT_ALLOWED')).toBe(true);
    expect(audit.legacyCoworkerKeys).toEqual(['brandNewKey', 'legacyKey']);

    const baselineCheck = evaluateBaseline(audit, {
      longKeys: [],
      legacyCoworkerKeys: ['legacyKey', 'retiredKey'],
    });
    expect(baselineCheck.newCoworkerKeys).toEqual(['brandNewKey']);
    expect(baselineCheck.retiredCoworkerCount).toBe(1);
  });
});
