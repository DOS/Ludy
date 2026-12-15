// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 91 (#8968):
//   - Pure SHA-256 8-block split, case-insensitive comparison & first-mismatch detection
//   - Deterministic 3-step offline progress states
//   - VI/EN plain-text Verification Receipt builder (zero em/en dashes)
//   - SignVerifyProofCard, SignPublicVerifyPage, and SignVerifyPage SSR parity
//   - VI/EN i18n completeness for sign.verifyVisual
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildVerifyProofText,
  compareSha256Fingerprints,
  resolveVerifyStepStatus,
  splitSha256Blocks,
} from '../src/lib/sign-verify-visual.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

import { SignVerifyProofCard } from '../src/components/sign/sign-verify-proof-card.tsx';
import { SignPublicVerifyPage, SignVerifyPage } from '../src/routes/sign-verify.tsx';

const HASH_MATCH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HASH_TAMPERED_BLOCK_3 = '0123456789abcdef01234567ff00ff000123456789abcdef0123456789abcdef';

function renderWithIntl(element: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = testState.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 91 pure SHA-256 visual helpers (#8968)', () => {
  it('splits a normalized 64-char SHA-256 hex string into 8 readable 8-char blocks', () => {
    const blocks = splitSha256Blocks(`  ${HASH_MATCH.toUpperCase()}  `);
    expect(blocks).toHaveLength(8);
    expect(blocks[0]).toBe('01234567');
    expect(blocks[1]).toBe('89abcdef');
    expect(blocks[7]).toBe('89abcdef');
    expect(splitSha256Blocks('')).toEqual([]);
  });

  it('compares matching SHA-256 fingerprints case-insensitively with null firstMismatchIndex', () => {
    const result = compareSha256Fingerprints(HASH_MATCH.toUpperCase(), HASH_MATCH);
    expect(result.matched).toBe(true);
    expect(result.firstMismatchIndex).toBeNull();
    expect(result.blocks).toHaveLength(8);
    expect(result.blocks.every((b) => b.matched)).toBe(true);
  });

  it('detects the exact first mismatching block on tampered PDF digests', () => {
    const result = compareSha256Fingerprints(HASH_TAMPERED_BLOCK_3, HASH_MATCH);
    expect(result.matched).toBe(false);
    expect(result.firstMismatchIndex).toBe(3);
    expect(result.blocks[0]?.matched).toBe(true);
    expect(result.blocks[2]?.matched).toBe(true);
    expect(result.blocks[3]?.matched).toBe(false);
    expect(result.blocks[3]?.computed).toBe('ff00ff00');
    expect(result.blocks[3]?.expected).toBe('89abcdef');
    expect(result.blocks[4]?.matched).toBe(true);
  });

  it('rejects non-64-char inputs as non-matching even when equal', () => {
    const result = compareSha256Fingerprints('abcdef01', 'abcdef01');
    expect(result.matched).toBe(false);
  });

  it('resolves deterministic 3-step offline verifier progress states', () => {
    expect(
      resolveVerifyStepStatus({
        hasFile: false,
        computing: false,
        hasComputedSha256: false,
        hasFileError: false,
        checking: false,
        hasVerdict: false,
        verdictMatched: null,
        hasCheckError: false,
      }),
    ).toEqual({ pickPdf: 'active', computeHash: 'pending', matchCertificate: 'pending' });

    expect(
      resolveVerifyStepStatus({
        hasFile: true,
        computing: true,
        hasComputedSha256: false,
        hasFileError: false,
        checking: false,
        hasVerdict: false,
        verdictMatched: null,
        hasCheckError: false,
      }),
    ).toEqual({ pickPdf: 'done', computeHash: 'active', matchCertificate: 'pending' });

    expect(
      resolveVerifyStepStatus({
        hasFile: true,
        computing: false,
        hasComputedSha256: true,
        hasFileError: false,
        checking: false,
        hasVerdict: true,
        verdictMatched: true,
        hasCheckError: false,
      }),
    ).toEqual({ pickPdf: 'done', computeHash: 'done', matchCertificate: 'done' });

    expect(
      resolveVerifyStepStatus({
        hasFile: true,
        computing: false,
        hasComputedSha256: true,
        hasFileError: false,
        checking: false,
        hasVerdict: true,
        verdictMatched: false,
        hasCheckError: false,
      }),
    ).toEqual({ pickPdf: 'done', computeHash: 'done', matchCertificate: 'error' });

    expect(
      resolveVerifyStepStatus({
        hasFile: false,
        computing: false,
        hasComputedSha256: false,
        hasFileError: true,
        checking: false,
        hasVerdict: false,
        verdictMatched: null,
        hasCheckError: false,
      }),
    ).toEqual({ pickPdf: 'error', computeHash: 'pending', matchCertificate: 'pending' });
  });

  it('builds deterministic VI and EN Verification Receipts with privacy line and zero em/en dashes', () => {
    const viReceipt = buildVerifyProofText({
      locale: 'vi',
      matched: true,
      documentTitle: 'Hợp đồng dịch vụ 2026',
      fileName: 'hd-dich-vu-2026.pdf',
      certificateCode: 'cs-8968-abcd-ef01',
      verifiedAt: '2026-12-15 10:00',
      completedAt: '2026-12-14 09:00',
      signerCount: 2,
      computedSha256: HASH_MATCH,
      expectedSha256: HASH_MATCH,
    });
    expect(viReceipt).toContain('PHIẾU XÁC MINH TOÀN VẸN PDF');
    expect(viReceipt).toContain('HỢP LỆ');
    expect(viReceipt).toContain('Hợp đồng dịch vụ 2026');
    expect(viReceipt).toContain('CS-8968-ABCD-EF01');
    expect(viReceipt).toContain('Số người ký: 2');
    expect(viReceipt).toContain('0 byte tệp rời trình duyệt');
    expect(viReceipt).not.toMatch(/[\u2013\u2014]/);

    const enMismatchReceipt = buildVerifyProofText({
      locale: 'en',
      matched: false,
      documentTitle: 'Service Agreement 2026',
      certificateCode: 'CS-8968-ABCD-EF01',
      verifiedAt: '2026-12-15 10:00',
      computedSha256: HASH_TAMPERED_BLOCK_3,
      expectedSha256: HASH_MATCH,
    });
    expect(enMismatchReceipt).toContain('MISMATCH');
    expect(enMismatchReceipt).toContain('First divergence: Block #4/8');
    expect(enMismatchReceipt).toContain('0 bytes left your browser');
    expect(enMismatchReceipt).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('eSign Slice 91 SSR rendering and i18n parity (#8968)', () => {
  it('renders SignVerifyProofCard with 8 SHA-256 blocks, first-mismatch highlight, and 44px action buttons', () => {
    const html = renderWithIntl(
      <SignVerifyProofCard
        steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'error' }}
        fileName="tampered.pdf"
        computedSha256={HASH_TAMPERED_BLOCK_3}
        certificateCode="CS-8968-ABCD-EF01"
        verdict={{
          matched: false,
          title: 'Hợp đồng dịch vụ',
          certificateCode: 'CS-8968-ABCD-EF01',
          expectedSha256: HASH_MATCH,
          signerCount: 2,
        }}
        verifiedAt="2026-12-15T10:00:00.000Z"
        onReset={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="verify-steps-strip"');
    expect(html).toContain('data-testid="verify-privacy-badge"');
    expect(html).toContain('data-testid="verify-fingerprint-comparison"');
    expect(html).toContain('data-testid="verify-sha-block-0"');
    expect(html).toContain('data-testid="verify-sha-block-3"');
    expect(html).toContain('data-testid="verify-sha-block-7"');
    expect(html).toContain('data-testid="verify-first-mismatch-badge"');
    expect(html).toContain('data-testid="verify-copy-proof-btn"');
    expect(html).toContain('data-testid="verify-print-proof-btn"');
    expect(html).toContain('data-testid="verify-reset-btn"');
    expect(html).toContain('min-h-11');
  });

  it('keeps public SignPublicVerifyPage zero-AI and workspace SignVerifyPage intact with steps strip', () => {
    const publicHtml = renderWithIntl(<SignPublicVerifyPage />, 'vi');
    expect(publicHtml).toContain('data-testid="sign-public-verify-page"');
    expect(publicHtml).toContain('data-testid="verify-steps-strip"');
    expect(publicHtml).toContain('data-testid="verify-privacy-badge"');
    expect(publicHtml).toContain('data-testid="verify-pdf-dropzone"');
    expect(publicHtml).not.toContain('data-testid="verify-partner-note-card"');
    expect(publicHtml).not.toContain('data-testid="verify-vy-note-btn"');

    const workspaceHtml = renderWithIntl(<SignVerifyPage orgSlug="acme" />, 'en');
    expect(workspaceHtml).toContain('data-testid="verify-steps-strip"');
    expect(workspaceHtml).toContain('data-testid="verify-pdf-dropzone"');
    expect(workspaceHtml).toContain('data-testid="verify-cert-code-input"');
  });

  it('has complete VI and EN sign.verifyVisual catalogs with zero em/en dashes', () => {
    const viVisual = (catalog('vi') as { sign: { verifyVisual: Record<string, string> } }).sign.verifyVisual;
    const enVisual = (catalog('en') as { sign: { verifyVisual: Record<string, string> } }).sign.verifyVisual;
    const viKeys = Object.keys(viVisual).sort();
    const enKeys = Object.keys(enVisual).sort();
    expect(viKeys.length).toBeGreaterThan(15);
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      expect(viVisual[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enVisual[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
