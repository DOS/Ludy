// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 30C (Slice 95c, #9181, ADR-0069 Phase 1c):
//   - sanitizeAnchorExplorerUrl strict https:// + public host validation
//   - truncateAnchorHex compact display helper
//   - buildAnchorProofSummaryLines VI/EN plain-text export & Vietnam legal note
//   - SignVerifyAnchorBlock & SignVerifyProofCard SSR rendering (invisible when absent/none/skipped)
//   - VI/EN i18n completeness and zero crypto-wallet jargon for sign.hashAnchor
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignVerifyAnchorBlock } from '../src/components/sign/sign-verify-anchor-block.tsx';
import { SignVerifyProofCard } from '../src/components/sign/sign-verify-proof-card.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildAnchorProofSummaryLines,
  formatAnchorProviderLabel,
  sanitizeAnchorExplorerUrl,
  shouldDisplayAnchorReceipt,
  truncateAnchorHex,
  type SignHashAnchorReceipt,
} from '../src/lib/sign-anchor-display.ts';

const HASH_MATCH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SAMPLE_TX_ID = '0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const SAMPLE_MERKLE_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const ANCHORED_RECEIPT: SignHashAnchorReceipt = {
  providerId: 'opentimestamps',
  providerKind: 'opentimestamps',
  status: 'anchored',
  txId: SAMPLE_TX_ID,
  blockRef: 'block-892410',
  merkleRoot: SAMPLE_MERKLE_ROOT,
  anchoredAt: '2026-12-15T11:30:00.000Z',
  explorerUrl: 'https://opentimestamps.org/verify?tx=0x9f86d081',
};

function renderWithIntl(element: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

describe('eSign Slice 95c pure hash anchor display helpers (#9181)', () => {
  it('allows only strict https:// public host explorer URLs and rejects unsafe or local URLs', () => {
    expect(sanitizeAnchorExplorerUrl('https://opentimestamps.org/verify?digest=abc')).toBe(
      'https://opentimestamps.org/verify?digest=abc',
    );
    expect(sanitizeAnchorExplorerUrl('  https://explorer.example.org/tx/0x1234  ')).toBe(
      'https://explorer.example.org/tx/0x1234',
    );

    const rejected = [
      null,
      undefined,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://explorer.example.org/tx/1',
      'ftp://explorer.example.org/tx/1',
      'https://user:pass@explorer.example.org/tx/1',
      'https://localhost/tx/1',
      'https://sub.localhost/tx/1',
      'https://printer.local/tx/1',
      'https://metadata.internal/tx/1',
      'https://intranet/tx/1',
      'https://127.0.0.1/tx/1',
      'https://127.1.2.3/tx/1',
      'https://0.0.0.0/tx/1',
      'https://10.0.0.1/tx/1',
      'https://172.16.0.5/tx/1',
      'https://192.168.1.10/tx/1',
      'https://100.64.0.1/tx/1',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/tx/1',
      'https://[fe80::1]/tx/1',
      'https://[fc00::1]/tx/1',
      'https://[::ffff:127.0.0.1]/tx/1',
      'https://explorer.example.org/tx/1\nSet-Cookie: a=1',
    ];

    for (const candidate of rejected) {
      expect(sanitizeAnchorExplorerUrl(candidate)).toBeNull();
    }
  });

  it('truncates long hex strings compactly while keeping short strings intact', () => {
    expect(truncateAnchorHex(SAMPLE_TX_ID, 10, 8)).toBe('0x9f86d081...b0f00a08');
    expect(truncateAnchorHex('short-id-123', 10, 8)).toBe('short-id-123');
    expect(truncateAnchorHex(null)).toBe('');
    expect(truncateAnchorHex('   ')).toBe('');
  });

  it('determines visibility and formats Web2-friendly provider labels', () => {
    expect(shouldDisplayAnchorReceipt(null)).toBe(false);
    expect(shouldDisplayAnchorReceipt(undefined)).toBe(false);
    expect(
      shouldDisplayAnchorReceipt({
        providerId: 'none',
        providerKind: 'none',
        status: 'anchored',
      }),
    ).toBe(false);
    expect(
      shouldDisplayAnchorReceipt({
        ...ANCHORED_RECEIPT,
        status: 'skipped',
      }),
    ).toBe(false);
    expect(
      shouldDisplayAnchorReceipt({
        ...ANCHORED_RECEIPT,
        status: 'failed',
      }),
    ).toBe(false);
    expect(shouldDisplayAnchorReceipt(ANCHORED_RECEIPT)).toBe(true);
    expect(shouldDisplayAnchorReceipt({ ...ANCHORED_RECEIPT, status: 'pending' })).toBe(true);

    expect(formatAnchorProviderLabel({ providerId: 'opentimestamps', providerKind: 'opentimestamps' }, 'vi')).toBe(
      'OpenTimestamps',
    );
    expect(formatAnchorProviderLabel({ providerId: 'rfc3161_tsa', providerKind: 'rfc3161_tsa' }, 'vi')).toContain(
      'RFC 3161',
    );
    expect(formatAnchorProviderLabel({ providerId: 'Public TSA', providerKind: 'rfc3161_tsa' }, 'en')).toBe(
      'Public TSA',
    );
  });

  it('builds deterministic VI and EN plain-text anchor summary lines with legal note and safe URLs only', () => {
    expect(buildAnchorProofSummaryLines(null, 'vi')).toEqual([]);
    expect(buildAnchorProofSummaryLines({ ...ANCHORED_RECEIPT, status: 'pending' }, 'en')).toEqual([]);
    expect(buildAnchorProofSummaryLines({ ...ANCHORED_RECEIPT, providerKind: 'none' }, 'vi')).toEqual([]);

    const viLines = buildAnchorProofSummaryLines(ANCHORED_RECEIPT, 'vi');
    const viJoined = viLines.join('\n');
    expect(viJoined).toContain('Neo mã băm độc lập');
    expect(viJoined).toContain('OpenTimestamps');
    expect(viJoined).toContain(SAMPLE_TX_ID);
    expect(viJoined).toContain('block-892410');
    expect(viJoined).toContain(SAMPLE_MERKLE_ROOT);
    expect(viJoined).toContain('https://opentimestamps.org/verify?tx=0x9f86d081');
    expect(viJoined).toContain('không thay thế chữ ký số CA công cộng');
    expect(viJoined).not.toMatch(/[\u2013\u2014]/);

    const enLines = buildAnchorProofSummaryLines(
      {
        ...ANCHORED_RECEIPT,
        explorerUrl: 'http://127.0.0.1/unsafe',
      },
      'en',
    );
    const enJoined = enLines.join('\n');
    expect(enJoined).toContain('Independent hash anchor: Anchored');
    expect(enJoined).toContain(SAMPLE_TX_ID);
    expect(enJoined).not.toContain('127.0.0.1');
    expect(enJoined).toContain('never replaces licensed public CA digital signatures');
    expect(enJoined).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('eSign Slice 95c SSR rendering and i18n parity (#9181)', () => {
  it('renders completely invisible when anchorReceipt is null, undefined, none, skipped, or failed', () => {
    expect(renderWithIntl(<SignVerifyAnchorBlock receipt={null} />, 'vi')).toBe('');
    expect(renderWithIntl(<SignVerifyAnchorBlock receipt={undefined} />, 'en')).toBe('');
    expect(
      renderWithIntl(
        <SignVerifyAnchorBlock
          receipt={{ providerId: 'none', providerKind: 'none', status: 'anchored' }}
        />,
        'vi',
      ),
    ).toBe('');
    expect(
      renderWithIntl(
        <SignVerifyAnchorBlock receipt={{ ...ANCHORED_RECEIPT, status: 'skipped' }} />,
        'vi',
      ),
    ).toBe('');
    expect(
      renderWithIntl(
        <SignVerifyAnchorBlock receipt={{ ...ANCHORED_RECEIPT, status: 'failed' }} />,
        'en',
      ),
    ).toBe('');

    const cardWithoutAnchor = renderWithIntl(
      <SignVerifyProofCard
        steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'done' }}
        fileName="hop-dong.pdf"
        computedSha256={HASH_MATCH}
        certificateCode="CS-9181-ABCD-EF01"
        verdict={{ matched: true, title: 'Hợp đồng dịch vụ', expectedSha256: HASH_MATCH }}
        verifiedAt="2026-12-15T12:00:00.000Z"
        onReset={() => undefined}
      />,
      'vi',
    );
    expect(cardWithoutAnchor).not.toContain('data-testid="verify-hash-anchor-block"');
    expect(cardWithoutAnchor).not.toContain('data-testid="verify-hash-anchor-pending"');
  });

  it('renders subtle pending badge when status is pending', () => {
    const html = renderWithIntl(
      <SignVerifyAnchorBlock receipt={{ ...ANCHORED_RECEIPT, status: 'pending' }} />,
      'vi',
    );
    expect(html).toContain('data-testid="verify-hash-anchor-pending"');
    expect(html).not.toContain('data-testid="verify-hash-anchor-block"');
    expect(html).toContain('OpenTimestamps');
  });

  it('renders anchored block inside SignVerifyProofCard with safe explorer link, copy target, and Vietnam legal note', () => {
    const html = renderWithIntl(
      <SignVerifyProofCard
        steps={{ pickPdf: 'done', computeHash: 'done', matchCertificate: 'done' }}
        fileName="hop-dong.pdf"
        computedSha256={HASH_MATCH}
        certificateCode="CS-9181-ABCD-EF01"
        verdict={{ matched: true, title: 'Hợp đồng dịch vụ', expectedSha256: HASH_MATCH }}
        verifiedAt="2026-12-15T12:00:00.000Z"
        anchorReceipt={ANCHORED_RECEIPT}
        onReset={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="verify-hash-anchor-block"');
    expect(html).toContain('data-testid="verify-anchor-provider-badge"');
    expect(html).toContain('data-testid="verify-anchor-status-badge"');
    expect(html).toContain('data-testid="verify-anchor-tx-id"');
    expect(html).toContain('0x9f86d081...b0f00a08');
    expect(html).toContain('data-testid="verify-anchor-copy-tx-btn"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="verify-anchor-block-ref"');
    expect(html).toContain('data-testid="verify-anchor-merkle-root"');
    expect(html).toContain('data-testid="verify-anchor-anchored-at"');
    expect(html).toContain('data-testid="verify-anchor-explorer-link"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('data-testid="verify-anchor-legal-note"');
    expect(html).toContain('không thay thế chữ ký số CA công cộng');
  });

  it('omits explorer link when explorerUrl fails strict https public-host sanitization and handles invalid anchoredAt without crashing', () => {
    const html = renderWithIntl(
      <SignVerifyAnchorBlock
        receipt={{
          ...ANCHORED_RECEIPT,
          anchoredAt: 'not-a-valid-date',
          explorerUrl: 'javascript:alert(1)',
        }}
      />,
      'en',
    );
    expect(html).toContain('data-testid="verify-hash-anchor-block"');
    expect(html).toContain('not-a-valid-date');
    expect(html).not.toContain('data-testid="verify-anchor-explorer-link"');
    expect(html).not.toContain('javascript:');
  });

  it('has complete VI and EN sign.hashAnchor catalogs with zero em/en dashes and zero crypto-wallet jargon', () => {
    const viAnchor = (catalog('vi') as { sign: { hashAnchor: Record<string, string> } }).sign.hashAnchor;
    const enAnchor = (catalog('en') as { sign: { hashAnchor: Record<string, string> } }).sign.hashAnchor;
    const viKeys = Object.keys(viAnchor).sort();
    const enKeys = Object.keys(enAnchor).sort();
    expect(viKeys.length).toBeGreaterThan(10);
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = viAnchor[key] ?? '';
      const enVal = enAnchor[key] ?? '';
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal.toLowerCase()).not.toMatch(/metamask|ví crypto|phí gas|web3|dos chain/);
      expect(enVal.toLowerCase()).not.toMatch(/metamask|crypto wallet|gas fee|web3|dos chain/);
    }
  });
});
