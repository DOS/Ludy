// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 39E (Slice 116, #12010): offline verification QR URL builder,
// strict #sha256= fragment parser, and printable Handover & Verification Slip QR + legal framing.
import { describe, expect, it } from 'vitest';
import {
  SHA256_HEX_PATTERN,
  VERIFY_QR_PATH,
  buildVerifyQrUrl,
  formatShortSha256,
  normalizeVerifySha256,
  parseVerifySha256Fragment,
} from '../src/features/sign/verify-fragment.ts';
import {
  buildCompletionCertificateData,
  buildCompletionCertificatePrintHtml,
  type CompletionEnvelopeLike,
  type CompletionSignerLike,
} from '../src/lib/sign-completion-handoff.ts';

const VALID_SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const VALID_SHA256_UPPER = VALID_SHA256.toUpperCase();
const ORIGIN = 'https://app.ludy.vn';
const DASH_RE = /[\u2013\u2014]/;

describe('verify-fragment pure helpers (#12010)', () => {
  it('normalizes valid 64-hex SHA-256 values and rejects malformed inputs', () => {
    expect(SHA256_HEX_PATTERN.test(VALID_SHA256)).toBe(true);
    expect(normalizeVerifySha256(VALID_SHA256)).toBe(VALID_SHA256);
    expect(normalizeVerifySha256(`  ${VALID_SHA256_UPPER}  `)).toBe(VALID_SHA256);
    expect(normalizeVerifySha256(VALID_SHA256.slice(0, 63))).toBeNull();
    expect(normalizeVerifySha256(`${VALID_SHA256}a`)).toBeNull();
    expect(normalizeVerifySha256('g'.repeat(64))).toBeNull();
    expect(normalizeVerifySha256('')).toBeNull();
    expect(normalizeVerifySha256(null)).toBeNull();
    expect(normalizeVerifySha256(undefined)).toBeNull();
  });

  it('builds fragment-only verification QR URLs with zero PII or secrets', () => {
    expect(VERIFY_QR_PATH).toBe('/-/sign/verify');
    expect(buildVerifyQrUrl(ORIGIN, VALID_SHA256)).toBe(`${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`);
    expect(buildVerifyQrUrl(`${ORIGIN}/acme/sign?secret=1#old`, VALID_SHA256_UPPER)).toBe(
      `${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`,
    );
    expect(buildVerifyQrUrl('http://localhost:5173/', VALID_SHA256)).toBe(
      `http://localhost:5173/-/sign/verify#sha256=${VALID_SHA256}`,
    );
  });

  it('rejects non-http(s) origins and invalid hashes in buildVerifyQrUrl', () => {
    expect(buildVerifyQrUrl('javascript:alert(1)', VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('data:text/html,<h1>x</h1>', VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('ftp://example.com', VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('not-a-url', VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('', VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl(null, VALID_SHA256)).toBeNull();
    expect(buildVerifyQrUrl(ORIGIN, 'not-a-hash')).toBeNull();
    expect(buildVerifyQrUrl(ORIGIN, null)).toBeNull();
  });

  it('parses valid #sha256= fragments and normalizes uppercase hex', () => {
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}`)).toBe(VALID_SHA256);
    expect(parseVerifySha256Fragment(`sha256=${VALID_SHA256}`)).toBe(VALID_SHA256);
    expect(parseVerifySha256Fragment(`  #sha256=${VALID_SHA256_UPPER}  `)).toBe(VALID_SHA256);
    expect(parseVerifySha256Fragment(`#code=CS-ABCD-1234-EF56&sha256=${VALID_SHA256_UPPER}`)).toBe(VALID_SHA256);
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}&code=CS-ABCD-1234-EF56`)).toBe(VALID_SHA256);
  });

  it('safely rejects XSS, duplicate, and malformed #sha256= fragments', () => {
    expect(parseVerifySha256Fragment('')).toBeNull();
    expect(parseVerifySha256Fragment(null)).toBeNull();
    expect(parseVerifySha256Fragment(undefined)).toBeNull();
    expect(parseVerifySha256Fragment(`#${VALID_SHA256}`)).toBeNull();
    expect(parseVerifySha256Fragment('#code=CS-ABCD-1234-EF56')).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256.slice(0, 63)}`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}0`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}&sha256=${VALID_SHA256}`)).toBeNull();
    expect(parseVerifySha256Fragment('#sha256=<script>alert(1)</script>')).toBeNull();
    expect(parseVerifySha256Fragment('#sha256="><img src=x onerror=alert(1)>')).toBeNull();
    expect(parseVerifySha256Fragment('#sha256=javascript:alert(1)')).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}%3Cscript%3E`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256.slice(0, 32)} ${VALID_SHA256.slice(32)}`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${VALID_SHA256}\u0000`)).toBeNull();
  });

  it('formats short SHA-256 prefixes cleanly', () => {
    expect(formatShortSha256(VALID_SHA256_UPPER)).toBe('0123456789ab');
    expect(formatShortSha256(VALID_SHA256, 16)).toBe('0123456789abcdef');
    expect(formatShortSha256('invalid')).toBe('');
    expect(formatShortSha256(null)).toBe('');
  });
});

describe('printable Handover & Verification Slip offline QR and legal framing (#12010)', () => {
  const envelope: CompletionEnvelopeLike = {
    id: '01JTESTWAVE39E00000000001',
    title: 'Hợp đồng thuê văn phòng 2027',
    status: 'completed',
    sealStatus: 'sealed',
    sourceKind: 'upload',
    completedAt: '2027-01-05T03:04:00.000Z',
    sealedFileId: '01JTESTSEALEDFILE00000001',
    sealedSha256: VALID_SHA256_UPPER,
    certificateCode: 'CS-39E0-1160-ABCD',
    certificateSha256: 'f'.repeat(64),
  };

  const signers: CompletionSignerLike[] = [
    {
      id: 's1',
      name: 'Nguyễn Văn A',
      roleLabel: 'Bên cho thuê',
      signerRole: 'signer',
      routingOrder: 1,
      status: 'signed',
      signedAt: '2027-01-05T03:00:00.000Z',
      otpVerifiedAt: '2027-01-05T02:59:00.000Z',
    },
  ];

  it('populates verifyQrUrl with fragment-only #sha256= and renders offline SVG QR + Vietnam legal framing', () => {
    const dataVi = buildCompletionCertificateData({ envelope, signers, locale: 'vi', origin: ORIGIN });
    expect(dataVi.verifyQrUrl).toBe(`${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`);

    const htmlVi = buildCompletionCertificatePrintHtml({ data: dataVi, locale: 'vi' });
    expect(htmlVi).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(htmlVi).toContain('<path d="');
    expect(htmlVi).toContain(`${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`);
    expect(htmlVi).toContain('meta name="referrer" content="no-referrer"');
    expect(htmlVi).toContain('size: A4 portrait');
    expect(htmlVi).toContain('20/2023/QH15');
    expect(htmlVi).toContain('22');
    expect(htmlVi).toContain('CA/CeCA');
    expect(htmlVi).not.toMatch(/<script/i);
    expect(htmlVi).not.toMatch(DASH_RE);

    const dataEn = buildCompletionCertificateData({ envelope, signers, locale: 'en', origin: ORIGIN });
    const htmlEn = buildCompletionCertificatePrintHtml({ data: dataEn, locale: 'en' });
    expect(htmlEn).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(htmlEn).toContain('Art. 22.4');
    expect(htmlEn).toContain('20/2023/QH15');
    expect(htmlEn).toContain('CA/CeCA');
    expect(htmlEn).not.toMatch(DASH_RE);
  });

  it('renders offline SHA-256 QR even when certificateCode is absent', () => {
    const data = buildCompletionCertificateData({
      envelope: { ...envelope, certificateCode: null },
      signers,
      locale: 'vi',
      origin: ORIGIN,
    });
    expect(data.verifyUrl).toBeNull();
    expect(data.verifyQrUrl).toBe(`${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`);
    const html = buildCompletionCertificatePrintHtml({ data, locale: 'vi' });
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(html).toContain(`${ORIGIN}/-/sign/verify#sha256=${VALID_SHA256}`);
  });
});
