// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 17 Package BK / Slice 73 (#8327): completed contract verification certificate and
// handoff kit. Covers HTML escaping in the 1-page print document, missing hash and certificate code fallbacks, the
// Zalo and email handoff message text, the deterministic handoff note (AI off), the safe popup print flow, the
// SignCompletionHandoffKit render, and vi/en sign.completionKit parity with no em or en dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  COMPLETION_PRINT_MAX_SIGNER_ROWS,
  buildCompletionCertificateData,
  buildCompletionCertificatePrintHtml,
  buildCompletionHandoffMessage,
  buildCompletionQrSvgMarkup,
  buildCompletionSignerRows,
  buildCompletionVerifyUrl,
  buildDeterministicHandoffNote,
  cleanCompletionLine,
  cleanCompletionNote,
  completionCertificateFilename,
  escapeCompletionHtml,
  formatCompletionEmailForClipboard,
  formatCompletionTimestamp,
  isCompletionHandoffEligible,
  normalizeCompletionCertificateCode,
  normalizeCompletionSha256,
  openPrintableCompletionCertificate,
  sameOriginStylesheetHrefs,
  type CompletionEnvelopeLike,
  type CompletionSignerLike,
} from '../src/lib/sign-completion-handoff.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

const signApiState = vitest.hoisted(() => ({
  draftPostSealSummary: vitest.fn(),
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: signApiState,
}));

const { SignCompletionHandoffKit } = await import('../src/components/sign/sign-completion-handoff-kit.tsx');

const ORIGIN = 'https://app.example.test';
const SEALED_HASH = 'a'.repeat(32) + 'b'.repeat(32);
const CERT_HASH = 'c'.repeat(64);
const DASH_RE = /[\u2013\u2014]/;

const ENVELOPE: CompletionEnvelopeLike = {
  id: '01JTESTENVELOPE0000000001',
  title: 'Hợp đồng dịch vụ kế toán 2027',
  status: 'completed',
  sealStatus: 'sealed',
  sourceKind: 'upload',
  completedAt: '2027-01-05T03:04:00.000Z',
  sealedFileId: '01JTESTSEALEDFILE00000001',
  sealedSha256: SEALED_HASH.toUpperCase(),
  certificateCode: ' cs-ab12-cd34-ef56 ',
  certificateSha256: CERT_HASH,
};

const SIGNERS: CompletionSignerLike[] = [
  {
    id: 's2',
    name: 'Trần Thị B',
    roleLabel: 'Bên B',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'signed',
    signedAt: '2027-01-05T03:00:00.000Z',
    otpVerifiedAt: null,
  },
  {
    id: 's1',
    name: 'Nguyễn Văn A',
    roleLabel: 'Bên A',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
    signedAt: '2027-01-04T10:30:00.000Z',
    otpVerifiedAt: '2027-01-04T10:29:00.000Z',
  },
  {
    id: 'cc1',
    name: 'Người nhận bản sao',
    roleLabel: 'CC',
    signerRole: 'cc',
    routingOrder: 3,
    status: 'waiting',
    signedAt: null,
    otpVerifiedAt: null,
  },
];

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign completion handoff pure helpers (#8327)', () => {
  it('escapes HTML and cleans control characters', () => {
    expect(escapeCompletionHtml(`<img src=x onerror="a">'&`)).toBe('&lt;img src=x onerror=&quot;a&quot;&gt;&#39;&amp;');
    expect(cleanCompletionLine('  A\u0000B\u200b\n  C  ')).toBe('A B C');
    expect(cleanCompletionLine('x'.repeat(20), 10)).toBe('xxxxxxx...');
    expect(cleanCompletionLine(null)).toBe('');
    expect(cleanCompletionNote('Line 1\r\n\r\n\r\n\r\nLine\u0007 2')).toBe('Line 1\n\nLine 2');
    expect(cleanCompletionNote('y'.repeat(2000)).length).toBe(1200);
  });

  it('normalizes hashes and certificate codes, and returns null when missing or malformed', () => {
    expect(normalizeCompletionSha256(SEALED_HASH.toUpperCase())).toBe(SEALED_HASH);
    expect(normalizeCompletionSha256('abc')).toBeNull();
    expect(normalizeCompletionSha256(null)).toBeNull();
    expect(normalizeCompletionCertificateCode(' cs-ab12-cd34-ef56 ')).toBe('CS-AB12-CD34-EF56');
    expect(normalizeCompletionCertificateCode('<script>')).toBeNull();
    expect(normalizeCompletionCertificateCode('')).toBeNull();
    expect(normalizeCompletionCertificateCode(undefined)).toBeNull();
  });

  it('builds the verify link only from a valid certificate code through buildPublicVerifyUrl', () => {
    expect(buildCompletionVerifyUrl('cs-ab12-cd34-ef56', `${ORIGIN}/`)).toBe(`${ORIGIN}/-/sign/verify#code=CS-AB12-CD34-EF56`);
    expect(buildCompletionVerifyUrl('javascript:alert(1)', ORIGIN)).toBeNull();
    expect(buildCompletionVerifyUrl(null, ORIGIN)).toBeNull();
  });

  it('uses the Slice 48 handover guard for eligibility', () => {
    expect(isCompletionHandoffEligible(ENVELOPE)).toBe(true);
    expect(isCompletionHandoffEligible({ ...ENVELOPE, status: 'sent' })).toBe(false);
    expect(isCompletionHandoffEligible({ ...ENVELOPE, sealStatus: 'pending' })).toBe(false);
    expect(isCompletionHandoffEligible({ ...ENVELOPE, sourceKind: 'hr_contract' })).toBe(false);
    expect(isCompletionHandoffEligible({ ...ENVELOPE, sourceKind: 'meeting_minutes' })).toBe(false);
    expect(isCompletionHandoffEligible({ ...ENVELOPE, sealedFileId: null })).toBe(false);
    expect(isCompletionHandoffEligible(null)).toBe(false);
  });

  it('formats timestamps in Vietnam time and handles invalid input', () => {
    expect(formatCompletionTimestamp('2027-01-05T03:04:00.000Z', 'vi')).toBe('05/01/2027 10:04 (GMT+7)');
    expect(formatCompletionTimestamp('2027-01-05T03:04:00.000Z', 'en')).toBe('2027-01-05 10:04 (GMT+7)');
    expect(formatCompletionTimestamp('2027-01-05T17:30:00.000Z', 'vi')).toBe('06/01/2027 00:30 (GMT+7)');
    expect(formatCompletionTimestamp('not a date', 'vi')).toBeNull();
    expect(formatCompletionTimestamp(null, 'en')).toBeNull();
  });

  it('builds signer rows without CC, ordered by routing order, with OTP flags', () => {
    const rows = buildCompletionSignerRows(SIGNERS, 'vi');
    expect(rows.map((r) => r.id)).toEqual(['s1', 's2']);
    expect(rows[0]).toMatchObject({ name: 'Nguyễn Văn A', roleLabel: 'Bên A', signed: true, otpVerified: true });
    expect(rows[1]).toMatchObject({ otpVerified: false, signedAtLabel: '05/01/2027 10:00 (GMT+7)' });
  });

  it('gathers certificate data with null fallbacks for missing hash and code', () => {
    const full = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'vi', origin: ORIGIN });
    expect(full).toMatchObject({
      certificateCode: 'CS-AB12-CD34-EF56',
      sealedSha256: SEALED_HASH,
      certificateSha256: CERT_HASH,
      verifyUrl: `${ORIGIN}/-/sign/verify#code=CS-AB12-CD34-EF56`,
      completedAtLabel: '05/01/2027 10:04 (GMT+7)',
      totalSigners: 2,
      signedCount: 2,
      otpVerifiedCount: 1,
    });
    const missing = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, sealedSha256: null, certificateCode: null, certificateSha256: undefined, completedAt: null },
      signers: [],
      locale: 'en',
      origin: ORIGIN,
    });
    expect(missing).toMatchObject({
      certificateCode: null,
      sealedSha256: null,
      certificateSha256: null,
      verifyUrl: null,
      completedAtLabel: null,
      totalSigners: 0,
    });
  });

  it('builds Zalo and email handoff messages for both audiences and locales', () => {
    const dataVi = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'vi', origin: ORIGIN });
    const zaloAcc = buildCompletionHandoffMessage({ data: dataVi, channel: 'zalo', audience: 'accountant', locale: 'vi' });
    expect(zaloAcc.subject).toBeNull();
    expect(zaloAcc.body).toContain('Hợp đồng dịch vụ kế toán 2027');
    expect(zaloAcc.body).toContain('Mã chứng nhận: CS-AB12-CD34-EF56');
    expect(zaloAcc.body).toContain(`Link tra cứu xác thực: ${ORIGIN}/-/sign/verify#code=CS-AB12-CD34-EF56`);
    expect(zaloAcc.body).toContain('lưu hồ sơ');
    expect(zaloAcc.body).not.toContain(SEALED_HASH);

    const zaloCp = buildCompletionHandoffMessage({ data: dataVi, channel: 'zalo', audience: 'counterparty', locale: 'vi' });
    expect(zaloCp.body).toContain('Cảm ơn anh/chị đã ký');

    const emailAcc = buildCompletionHandoffMessage({
      data: dataVi,
      channel: 'email',
      audience: 'accountant',
      locale: 'vi',
      orgName: 'Công ty <b>Acme</b>',
    });
    expect(emailAcc.subject).toBe('Hợp đồng đã ký xong: Hợp đồng dịch vụ kế toán 2027 (mã CS-AB12-CD34-EF56)');
    expect(emailAcc.body).toContain('Chào anh/chị kế toán,');
    expect(emailAcc.body).toContain(`Mã băm SHA-256 bản đã niêm phong: ${SEALED_HASH}`);
    expect(emailAcc.body).toContain('- Nguyễn Văn A (Bên A): ký lúc 04/01/2027 17:30 (GMT+7), đã xác minh OTP');
    expect(emailAcc.body).toContain('- Trần Thị B (Bên B): ký lúc 05/01/2027 10:00 (GMT+7), không dùng OTP');
    expect(emailAcc.body).not.toContain('Người nhận bản sao');
    expect(emailAcc.body).toContain('Trân trọng,\nCông ty <b>Acme</b>');
    const clip = formatCompletionEmailForClipboard(emailAcc, 'vi');
    expect(clip.startsWith(`Tiêu đề: ${emailAcc.subject}\n\n`)).toBe(true);

    const dataEn = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'en', origin: ORIGIN });
    const emailCp = buildCompletionHandoffMessage({ data: dataEn, channel: 'email', audience: 'counterparty', locale: 'en' });
    expect(emailCp.subject).toBe('Contract fully signed: Hợp đồng dịch vụ kế toán 2027 (code CS-AB12-CD34-EF56)');
    expect(emailCp.body).toContain('Dear partner,');
    expect(emailCp.body).toContain('Thank you for signing.');
    expect(emailCp.body).toContain('signed 2027-01-04 17:30 (GMT+7), OTP verified');
    expect(emailCp.body.endsWith('Best regards.')).toBe(true);
    expect(formatCompletionEmailForClipboard(emailCp, 'en').startsWith('Subject: ')).toBe(true);
    expect(formatCompletionEmailForClipboard(zaloAcc, 'vi')).toBe(zaloAcc.body);

    for (const msg of [zaloAcc, zaloCp, emailAcc, emailCp]) {
      expect(msg.body).not.toMatch(DASH_RE);
      expect(msg.subject ?? '').not.toMatch(DASH_RE);
    }
  });

  it('falls back gracefully in messages when the certificate code and hash are missing', () => {
    const data = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, title: '   ', certificateCode: null, sealedSha256: 'bad', completedAt: null },
      signers: [],
      locale: 'vi',
      origin: ORIGIN,
    });
    const email = buildCompletionHandoffMessage({ data, channel: 'email', audience: 'accountant', locale: 'vi' });
    expect(email.subject).toBe('Hợp đồng đã ký xong: Hợp đồng chưa đặt tên');
    expect(email.body).toContain('Mã chứng nhận: chưa có');
    expect(email.body).toContain('Mã băm SHA-256 bản đã niêm phong: chưa có');
    expect(email.body).not.toContain('Link tra cứu xác thực');
    expect(email.body).toContain('đã được các bên ký đủ và niêm phong.');
    const zalo = buildCompletionHandoffMessage({ data, channel: 'zalo', audience: 'counterparty', locale: 'en' });
    expect(zalo.body).toContain('Certificate code: not available');
    expect(zalo.body).not.toContain('Verification link');
  });

  it('builds a deterministic handoff note in both locales', () => {
    const dataVi = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'vi', origin: ORIGIN });
    const noteVi = buildDeterministicHandoffNote(dataVi, 'vi');
    expect(noteVi).toContain('2/2 người ký, 1 người xác minh OTP');
    expect(noteVi).toContain('Mã chứng nhận: CS-AB12-CD34-EF56');
    const dataEn = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, certificateCode: null },
      signers: SIGNERS,
      locale: 'en',
      origin: ORIGIN,
    });
    const noteEn = buildDeterministicHandoffNote(dataEn, 'en');
    expect(noteEn).toContain('2/2 signer(s) signed, 1 with OTP');
    expect(noteEn).toContain('Certificate code: not available');
    expect(noteVi).not.toMatch(DASH_RE);
    expect(noteEn).not.toMatch(DASH_RE);
  });

  it('validates QR SVG markup strictly', () => {
    expect(buildCompletionQrSvgMarkup({ viewBox: '0 0 29 29', d: 'M4,4h1v1h-1z' })).toContain('<path d="M4,4h1v1h-1z"');
    expect(buildCompletionQrSvgMarkup({ viewBox: '0 0 29 29', d: '"/><script>alert(1)</script>' })).toBe('');
    expect(buildCompletionQrSvgMarkup({ viewBox: '0 0 29 29" onload="x', d: 'M4,4h1v1h-1z' })).toBe('');
    expect(buildCompletionQrSvgMarkup(null)).toBe('');
  });

  it('builds an escaped, script-free 1-page print document', () => {
    const hostile: CompletionSignerLike[] = [
      {
        id: 'x1',
        name: '<script>alert("n")</script>',
        roleLabel: '<img src=x onerror=alert(1)>',
        signerRole: 'signer',
        routingOrder: 1,
        status: 'signed',
        signedAt: '2027-01-04T10:30:00.000Z',
        otpVerifiedAt: null,
      },
    ];
    const data = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, title: '</title><script>alert(1)</script>' },
      signers: hostile,
      locale: 'vi',
      origin: ORIGIN,
    });
    const html = buildCompletionCertificatePrintHtml({
      data,
      locale: 'vi',
      qr: { viewBox: '0 0 29 29', d: 'M4,4h1v1h-1z' },
      orgName: 'Acme & <Co>',
    });
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('Acme &amp; &lt;Co&gt;');
    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain('CS-AB12-CD34-EF56');
    expect(html).toContain(SEALED_HASH);
    expect(html).toContain(CERT_HASH);
    expect(html).toContain('<svg');
    expect(html).toContain('size: A4 portrait');
    expect(html).toContain('Chứng nhận xác thực và bàn giao hợp đồng');
    expect(html).not.toMatch(DASH_RE);
  });

  it('shows "not available" in the print document and no QR when the code and hashes are missing', () => {
    const data = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, certificateCode: null, sealedSha256: null, certificateSha256: null, completedAt: null },
      signers: SIGNERS,
      locale: 'en',
      origin: ORIGIN,
    });
    const html = buildCompletionCertificatePrintHtml({ data, locale: 'en', qr: { viewBox: '0 0 29 29', d: 'M4,4h1v1h-1z' } });
    expect(html).toContain('Not available');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('Issued by');
    expect(html).not.toMatch(DASH_RE);
  });

  it('caps signer rows in the print document', () => {
    const many: CompletionSignerLike[] = Array.from({ length: COMPLETION_PRINT_MAX_SIGNER_ROWS + 3 }, (_, i) => ({
      id: `m${i}`,
      name: `Signer ${i}`,
      roleLabel: 'Party',
      signerRole: 'signer',
      routingOrder: i,
      status: 'signed',
      signedAt: '2027-01-04T10:30:00.000Z',
      otpVerifiedAt: null,
    }));
    const data = buildCompletionCertificateData({ envelope: ENVELOPE, signers: many, locale: 'en', origin: ORIGIN });
    const html = buildCompletionCertificatePrintHtml({ data, locale: 'en' });
    expect(html).toContain(`Signer ${COMPLETION_PRINT_MAX_SIGNER_ROWS - 1}<`);
    expect(html).not.toContain(`Signer ${COMPLETION_PRINT_MAX_SIGNER_ROWS}<`);
    expect(html).toContain('And 3 more signer(s)');
  });

  it('counts approvers apart from signers and labels their time as approval', () => {
    const withApprover: CompletionSignerLike[] = [
      ...SIGNERS,
      {
        id: 'ap1',
        name: 'Lê Văn Duyệt',
        roleLabel: 'Giám đốc',
        signerRole: 'approver',
        routingOrder: 0,
        status: 'signed',
        signedAt: '2027-01-04T09:00:00.000Z',
        otpVerifiedAt: null,
      },
    ];
    const dataVi = buildCompletionCertificateData({ envelope: ENVELOPE, signers: withApprover, locale: 'vi', origin: ORIGIN });
    expect(dataVi).toMatchObject({ totalSigners: 2, signedCount: 2, totalApprovers: 1, approvedCount: 1 });
    expect(dataVi.signers[0]).toMatchObject({ id: 'ap1', action: 'approve' });
    const email = buildCompletionHandoffMessage({ data: dataVi, channel: 'email', audience: 'accountant', locale: 'vi' });
    expect(email.body).toContain('Các bên đã ký và duyệt:');
    expect(email.body).toContain('- Lê Văn Duyệt (Giám đốc): duyệt lúc 04/01/2027 16:00 (GMT+7), không dùng OTP');
    expect(buildDeterministicHandoffNote(dataVi, 'vi')).toContain('2/2 người ký, 1/1 người duyệt');

    const dataEn = buildCompletionCertificateData({ envelope: ENVELOPE, signers: withApprover, locale: 'en', origin: ORIGIN });
    expect(buildDeterministicHandoffNote(dataEn, 'en')).toContain('2/2 signer(s) signed, 1/1 approver(s) approved');
    const html = buildCompletionCertificatePrintHtml({ data: dataEn, locale: 'en' });
    expect(html).toContain('Signers and approvers');
    expect(html).toContain('2/2 signed, 1 verified by OTP. 1/1 approved.');
    expect(html).toContain('Approved 2027-01-04 16:00 (GMT+7)');
  });

  it('says the contract was signed at the completion time and the PDF is sealed', () => {
    const dataVi = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'vi', origin: ORIGIN });
    const vi = buildCompletionHandoffMessage({ data: dataVi, channel: 'email', audience: 'accountant', locale: 'vi' });
    expect(vi.body).toContain(
      'Hợp đồng "Hợp đồng dịch vụ kế toán 2027" đã được các bên ký đủ lúc 05/01/2027 10:04 (GMT+7) và bản PDF đã được niêm phong.',
    );
    const dataEn = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'en', origin: ORIGIN });
    const en1 = buildCompletionHandoffMessage({ data: dataEn, channel: 'email', audience: 'accountant', locale: 'en' });
    expect(en1.body).toContain('was signed by all parties at 2027-01-05 10:04 (GMT+7), and the PDF is sealed.');
    const en2 = buildCompletionHandoffMessage({ data: dataEn, channel: 'email', audience: 'counterparty', locale: 'en' });
    expect(en2.body).toContain('was fully signed at 2027-01-05 10:04 (GMT+7), and the PDF is sealed.');
  });

  it('never points the counterparty at a link that is not there', () => {
    const noCode = { ...ENVELOPE, certificateCode: null };
    const dataEn = buildCompletionCertificateData({ envelope: noCode, signers: SIGNERS, locale: 'en', origin: ORIGIN });
    const email = buildCompletionHandoffMessage({ data: dataEn, channel: 'email', audience: 'counterparty', locale: 'en' });
    expect(email.body).not.toContain('link above');
    expect(email.body).toContain('You can compare the SHA-256 hash above with the attached sealed PDF.');
    const noHash = buildCompletionCertificateData({
      envelope: { ...noCode, sealedSha256: null },
      signers: SIGNERS,
      locale: 'vi',
      origin: ORIGIN,
    });
    const emailVi = buildCompletionHandoffMessage({ data: noHash, channel: 'email', audience: 'counterparty', locale: 'vi' });
    expect(emailVi.body).toContain('Nhờ anh/chị lưu bản PDF đã niêm phong gửi kèm.');
    const zalo = buildCompletionHandoffMessage({ data: noHash, channel: 'zalo', audience: 'counterparty', locale: 'vi' });
    expect(zalo.body).not.toContain('bấm link');
    expect(zalo.body).toContain('File PDF đã niêm phong em gửi ngay sau tin này.');
    expect(buildDeterministicHandoffNote(noHash, 'vi')).toContain('gửi bản PDF đã niêm phong cho kế toán và đối tác.');
    expect(buildDeterministicHandoffNote(noHash, 'vi')).not.toContain('link xác thực');
  });

  it('keeps only same-origin http(s) stylesheets and escapes them into the print document', () => {
    expect(
      sameOriginStylesheetHrefs(
        [
          '/assets/index.css',
          `${ORIGIN}/assets/index.css`,
          'https://evil.example/x.css',
          'javascript:alert(1)',
          'data:text/css,body{}',
        ],
        ORIGIN,
      ),
    ).toEqual([`${ORIGIN}/assets/index.css`]);
    expect(sameOriginStylesheetHrefs(['/a.css'], null)).toEqual([]);
    expect(sameOriginStylesheetHrefs(['/a.css'], 'not a url')).toEqual([]);
    expect(sameOriginStylesheetHrefs(Array.from({ length: 12 }, (_, i) => `/s${i}.css`), ORIGIN)).toHaveLength(8);

    const data = buildCompletionCertificateData({ envelope: ENVELOPE, signers: SIGNERS, locale: 'en', origin: ORIGIN });
    const html = buildCompletionCertificatePrintHtml({
      data,
      locale: 'en',
      stylesheetHrefs: [`${ORIGIN}/assets/a.css?x="><script>`, 'javascript:alert(1)'],
    });
    expect(html).toContain(`<link rel="stylesheet" href="${ORIGIN}/assets/a.css?x=&quot;&gt;&lt;script&gt;">`);
    expect(html).not.toContain('javascript:');
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain(`style-src 'self' 'unsafe-inline'`);
  });

  it('wraps long unbroken names in fixed print columns but keeps hashes contiguous', () => {
    const data = buildCompletionCertificateData({
      envelope: ENVELOPE,
      signers: [
        {
          id: 'long1',
          name: 'X'.repeat(50),
          roleLabel: 'Party',
          signerRole: 'signer',
          routingOrder: 1,
          status: 'signed',
          signedAt: '2027-01-04T10:30:00.000Z',
          otpVerifiedAt: null,
        },
      ],
      locale: 'en',
      origin: ORIGIN,
    });
    const html = buildCompletionCertificatePrintHtml({ data, locale: 'en' });
    expect(html).toContain(`${'X'.repeat(24)}<wbr>${'X'.repeat(24)}<wbr>XX`);
    expect(html).toContain('table-fixed');
    expect(html).toContain(SEALED_HASH);
  });

  it('builds a safe download file name', () => {
    const data = buildCompletionCertificateData({ envelope: ENVELOPE, signers: [], locale: 'vi', origin: ORIGIN });
    expect(completionCertificateFilename(data)).toBe('verification-CS-AB12-CD34-EF56.html');
    const noCode = buildCompletionCertificateData({
      envelope: { ...ENVELOPE, certificateCode: null, id: '../evil id' },
      signers: [],
      locale: 'vi',
      origin: ORIGIN,
    });
    expect(completionCertificateFilename(noCode)).toBe('verification-evil-id.html');
  });

  it('opens the print document with opener cleared, and falls back to a download when blocked', () => {
    const replaceSpy = vitest.fn();
    const fakeWin = { opener: { leaked: true } as unknown, location: { replace: replaceSpy } };
    const openSpy = vitest.fn((): typeof fakeWin | null => fakeWin);
    const revokeSpy = vitest.fn();
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    vitest.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'window', { value: { open: openSpy }, configurable: true });
      URL.createObjectURL = vitest.fn(() => 'blob:mock-cert');
      URL.revokeObjectURL = revokeSpy;

      expect(openPrintableCompletionCertificate('<p>x</p>', 'cert.html')).toBe(true);
      expect(openSpy).toHaveBeenCalledWith('', '_blank');
      expect(fakeWin.opener).toBeNull();
      expect(replaceSpy).toHaveBeenCalledWith('blob:mock-cert');
      vitest.advanceTimersByTime(60_000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-cert');

      openSpy.mockReturnValueOnce(null);
      revokeSpy.mockClear();
      const fakeAnchor = { href: '', download: '', rel: '', style: { display: '' }, click: vitest.fn(), remove: vitest.fn() };
      const appendSpy = vitest.fn();
      Object.defineProperty(globalThis, 'document', {
        value: { createElement: vitest.fn(() => fakeAnchor), body: { append: appendSpy } },
        configurable: true,
      });
      expect(openPrintableCompletionCertificate('<p>x</p>', 'cert.html')).toBe(false);
      expect(fakeAnchor.href).toBe('blob:mock-cert');
      expect(fakeAnchor.download).toBe('cert.html');
      expect(appendSpy).toHaveBeenCalledWith(fakeAnchor);
      expect(fakeAnchor.click).toHaveBeenCalledTimes(1);
      expect(fakeAnchor.remove).toHaveBeenCalledTimes(1);
      vitest.advanceTimersByTime(1000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-cert');

      openSpy.mockImplementationOnce(() => {
        throw new Error('blocked by sandbox');
      });
      fakeAnchor.click.mockClear();
      expect(openPrintableCompletionCertificate('<p>x</p>', 'cert.html')).toBe(false);
      expect(fakeAnchor.click).toHaveBeenCalledTimes(1);
    } finally {
      vitest.useRealTimers();
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('SignCompletionHandoffKit render and i18n (#8327)', () => {
  it('renders the certificate, verify link with QR, signer summary, handoff buttons and Vy action', () => {
    aiState.status = 'ready';
    const html = render(<SignCompletionHandoffKit envelope={ENVELOPE} signers={SIGNERS} origin={ORIGIN} />);
    expect(html).toContain('data-testid="sign-completion-handoff-kit"');
    expect(html).toContain('CS-AB12-CD34-EF56');
    expect(html).toContain(SEALED_HASH);
    expect(html).toContain(`${ORIGIN}/-/sign/verify#code=CS-AB12-CD34-EF56`);
    expect(html).toContain('data-testid="sign-completion-kit-qr"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('2/2 người đã ký, 1 người xác minh OTP.');
    expect(html).toContain('data-testid="sign-completion-kit-signer-s1"');
    expect(html).not.toContain('sign-completion-kit-signer-cc1');
    expect(html).toContain('In chứng nhận xác thực (1 trang)');
    expect(html).toContain('Chép tin nhắn Zalo');
    expect(html).toContain('Chép email (kèm tiêu đề)');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Nhờ Vy soạn ghi chú');
    expect(html).toContain('2/2 người ký, 1 người xác minh OTP');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('sign-completion-kit-ai-off');
    expect(html).not.toContain('sign-completion-kit-no-code');
  });

  it('works with AI off and without a certificate code', () => {
    aiState.status = 'off';
    const html = render(
      <SignCompletionHandoffKit
        envelope={{ ...ENVELOPE, certificateCode: null, sealedSha256: null }}
        signers={SIGNERS}
        origin={ORIGIN}
      />,
      'en',
    );
    expect(html).toContain('data-testid="sign-completion-kit-ai-off"');
    expect(html).toContain('data-testid="sign-completion-kit-no-code"');
    expect(html).not.toContain('sign-completion-kit-qr');
    expect(html).toContain('Not available');
    expect(html).toContain('Print verification certificate (1 page)');
    expect(html).toContain('Copy Zalo message');
    aiState.status = 'ready';
  });

  it('hides the Vy action for members who cannot use sign AI', () => {
    aiState.status = 'ready';
    const html = render(<SignCompletionHandoffKit envelope={ENVELOPE} signers={SIGNERS} origin={ORIGIN} canUseAi={false} />);
    expect(html).not.toContain('sign-completion-kit-vy-btn');
    expect(html).not.toContain('sign-completion-kit-ai-off');
    expect(html).toContain('data-testid="sign-completion-kit-note"');
    expect(html).toContain('data-testid="sign-completion-kit-copy-note"');
  });

  it('renders nothing for an envelope that is not completed and sealed', () => {
    const html = render(
      <SignCompletionHandoffKit envelope={{ ...ENVELOPE, sealStatus: 'pending' }} signers={SIGNERS} origin={ORIGIN} />,
    );
    expect(html).toBe('');
  });

  it('keeps vi and en sign.completionKit keys, ICU parameters and copy hygiene in parity', () => {
    const viSection = viCatalog.sign.completionKit;
    const enSection = en.sign.completionKit;
    const viKeys = Object.keys(viSection).sort();
    expect(viKeys).toEqual(Object.keys(enSection).sort());
    const params = (str: string) =>
      Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
        .map((m) => m[1]!)
        .sort();
    for (const key of viKeys) {
      const viVal = viSection[key as keyof typeof viSection];
      const enVal = enSection[key as keyof typeof enSection];
      expect(params(viVal)).toEqual(params(enVal));
      for (const text of [viVal, enVal]) {
        expect(text.length).toBeLessThanOrEqual(140);
        expect(text).not.toMatch(DASH_RE);
        expect(text.toLowerCase()).not.toContain('trợ lý');
        expect(text.toLowerCase()).not.toContain('assistant');
      }
    }
  });
});
