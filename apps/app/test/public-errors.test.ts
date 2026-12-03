// SPDX-License-Identifier: AGPL-3.0-only
// Errors on the public pages (issue #6145): a signer or a visitor reads a refusal in their own language, never the
// server's English `message`. The public endpoints answer `{ code, message }` with that English text; the pages word the
// code through the catalog, or say their own fallback for a code too generic to help.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';
import { ClientError } from '../src/lib/errors.ts';
import { isKernelErrorCode } from '../src/lib/kernel-errors.ts';
import { publicErrorMessage } from '../src/lib/public-errors.ts';

const tVi = translatorFor('vi');
const tEn = translatorFor('en');

// What PublicSignError and PublicRoadmapError are: an Error with the HTTP status, the code and the server's English message.
function refusal(code: string, message: string, status = 422): Error & { code: string; status: number } {
  return Object.assign(new Error(message), { code, status });
}

describe('publicErrorMessage', () => {
  it('words a known code in the active language and never shows the server text', () => {
    const error = refusal('SIGN_OTP_REQUIRED', 'Email OTP verification is required before signing.', 401);
    expect(publicErrorMessage(error, 'fallback', tVi)).toBe(vi.kernelErrors.codes.SIGN_OTP_REQUIRED);
    expect(publicErrorMessage(error, 'fallback', tEn)).toBe(en.kernelErrors.codes.SIGN_OTP_REQUIRED);
    expect(publicErrorMessage(error, 'fallback', tVi)).not.toContain('Email OTP');
  });

  it('words a rate limit and a roadmap code the same way', () => {
    expect(publicErrorMessage(refusal('RATE_LIMITED', 'Too many requests', 429), 'fallback', tVi)).toBe(vi.kernelErrors.codes.RATE_LIMITED);
    expect(publicErrorMessage(refusal('ROADMAP_OTP_REQUIRED', 'Verify your email first', 401), 'fallback', tVi)).toBe(
      vi.kernelErrors.codes.ROADMAP_OTP_REQUIRED,
    );
  });

  it('says the page fallback for a generic code, whatever English the server wrote', () => {
    for (const code of ['VALIDATION', 'NOT_FOUND', 'INVALID', 'BAD_REQUEST', 'INTERNAL', 'CONFLICT', 'FORBIDDEN']) {
      expect(publicErrorMessage(refusal(code, 'Invalid verification code'), 'Mã OTP chưa đúng.', tVi), code).toBe('Mã OTP chưa đúng.');
    }
  });

  it('says the page fallback for a code the catalog does not word, and for an error with no code', () => {
    expect(publicErrorMessage(refusal('SIGN_LINK_INVALID', 'Signing link invalid'), 'Liên kết ký không dùng được', tVi)).toBe(
      'Liên kết ký không dùng được',
    );
    expect(publicErrorMessage(new Error('HASH_FAILED'), 'Không đọc được tệp', tVi)).toBe('Không đọc được tệp');
    expect(publicErrorMessage('plain string', 'Không đọc được tệp', tVi)).toBe('Không đọc được tệp');
    expect(publicErrorMessage(null, 'Không đọc được tệp', tVi)).toBe('Không đọc được tệp');
  });

  it('words a request that got no answer with the catalog network message', () => {
    expect(publicErrorMessage(new TypeError('Failed to fetch'), 'fallback', tVi)).toBe(vi.common.networkError);
    expect(publicErrorMessage(new TypeError('Load failed'), 'fallback', tEn)).toBe(en.common.networkError);
  });

  it("uses an error of the SPA's own as it describes itself", () => {
    const own = new ClientError('x', (t) => t('common.networkError'));
    expect(publicErrorMessage(own, 'fallback', tVi)).toBe(vi.common.networkError);
  });
});

// Every code a public sign, hub, direct, certificate or roadmap page can get from the kernel's TypeScript handlers has a
// word in both languages. (A code a database function raises by name and the page does not word falls back.)
const PUBLIC_CODES = [
  'OTP_REQUIRED',
  'RATE_LIMITED',
  'ROADMAP_OTP_REQUIRED',
  'SIGN_ALREADY_SUBMITTED',
  'SIGN_ATTACHMENT_BUSY',
  'SIGN_ATTACHMENT_RATE_LIMITED',
  'SIGN_ATTACHMENT_REQUIRED',
  'SIGN_COMMENT_LIMIT_REACHED',
  'SIGN_CONSENT_REQUIRED',
  'SIGN_DELEGATE_SAME_EMAIL',
  'SIGN_DELEGATION_DISABLED',
  'SIGN_DELEGATION_LIMIT_REACHED',
  'SIGN_DUPLICATE_FIELD',
  'SIGN_EMAIL_SUPPRESSED',
  'SIGN_FIELD_REQUIRED',
  'SIGN_INVALID_FIELD',
  'SIGN_INVALID_FIELD_OPTION',
  'SIGN_INVALID_SIGNATURE_PNG',
  'SIGN_OTP_EMAIL_MISMATCH',
  'SIGN_OTP_NOT_REQUIRED',
  'SIGN_OTP_RATE_LIMITED',
  'SIGN_OTP_REQUIRED',
  'SIGN_PDF_BUSY',
  'SIGN_QUERY_TOKEN_FORBIDDEN',
  'TOO_LARGE',
  'UNSUPPORTED_TYPE',
] as const;

describe('codes of the public pages', () => {
  it('each has a Vietnamese and an English word', () => {
    for (const code of PUBLIC_CODES) {
      expect(isKernelErrorCode(code), code).toBe(true);
      expect(publicErrorMessage(refusal(code, 'English server text'), 'fallback', tVi), `vi ${code}`).not.toBe('fallback');
      expect(publicErrorMessage(refusal(code, 'English server text'), 'fallback', tEn), `en ${code}`).not.toBe('fallback');
    }
  });
});

// The pages must not print an error's own message again.
const PUBLIC_PAGES = ['sign-ceremony', 'sign-public-hub', 'sign-direct', 'sign-verify', 'public-roadmap'] as const;

describe('public pages', () => {
  for (const page of PUBLIC_PAGES) {
    it(`${page} shows no raw error message`, () => {
      const source = readFileSync(fileURLToPath(new URL(`../src/routes/${page}.tsx`, import.meta.url)), 'utf8');
      expect(source).not.toMatch(/instanceof Error\s*\?[^:]*\.message/);
      expect(source).not.toMatch(/\b(?:error|err)\.message\s*(?:\|\||\?\?)/);
      expect(source).toContain('publicErrorMessage');
    });
  }
});
