// SPDX-License-Identifier: AGPL-3.0-only
// Unit + SSR/DOM tests for Wave 49A (Slice 164, #12810): Envelope Quick-Search & Counterparty
// Tax Code (MST) Lookup Bar, Vietnamese diacritic-insensitive matching, 10/13-digit MST
// normalization, responsive/a11y targets, empty-search reset, and VI/EN i18n parity.
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import {
  EnvelopeMstSearchBar,
  EnvelopeMstSearchEmptyCard,
} from '../src/components/sign/envelope-mst-search-bar.tsx';
import {
  classifyEnvelopeSearchQuery,
  extractMstDigitsFromText,
  filterEnvelopesByMstSearch,
  formatNormalizedMstDigits,
  matchesEnvelopeMstSearch,
  normalizeMstSearchInput,
  normalizeVietnameseSearchText,
  type SearchableEnvelopeMetadata,
  type SearchableSignEnvelope,
} from '../src/features/sign/envelope-mst-search.ts';
import { catalog } from '../src/i18n/runtime.ts';

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const SAMPLE_ENVELOPES: readonly SearchableSignEnvelope[] = [
  {
    id: 'env-1',
    title: 'Hợp đồng cung cấp dịch vụ kế toán - Công ty TNHH Đồng Tâm',
    contractCode: 'HD-2026-001',
    certificateCode: 'CERT-KT-001',
    folderName: 'Khách hàng chiến lược',
    counterpartyName: 'Công ty TNHH Đồng Tâm',
    counterpartyEmail: 'ketoan@dongtam.example.com',
    counterpartyTaxCode: '0312345678',
    recipients: [
      {
        displayName: 'Nguyễn Đắc Minh',
        email: 'minh.nguyen@dongtam.example.com',
        roleLabel: 'Giám đốc (MST 0312345678)',
      },
    ],
  },
  {
    id: 'env-2',
    title: 'Phụ lục gia hạn thuê văn phòng Quận 1',
    contractCode: 'PL-2026-014',
    certificateCode: 'CERT-VP-014',
    folderName: 'Hợp đồng thuê',
    counterpartyName: 'Công ty Cổ phần Địa Ốc Sài Gòn - Chi nhánh Hà Nội',
    counterpartyEmail: 'billing@saigonland.example.com',
    counterpartyMst: '0312.345.678-001',
    recipients: [
      {
        displayName: 'Trần Thị Phương',
        email: 'phuong.tran@saigonland.example.com',
        roleLabel: 'Kế toán trưởng',
      },
    ],
  },
  {
    id: 'env-3',
    title: 'Hợp đồng lao động - Lê Quốc Đại',
    contractCode: 'HDLD-2026-088',
    certificateCode: 'CERT-HR-088',
    folderName: 'Hồ sơ nhân sự',
    recipients: [
      {
        displayName: 'Lê Quốc Đại',
        email: 'dai.le@example.com',
        roleLabel: 'Kỹ sư phần mềm',
      },
    ],
  },
  {
    id: 'env-4',
    title: 'Thỏa thuận bảo mật NDA - MST 0109 876 543',
    certificateCode: 'CERT-NDA-202',
    recipients: [
      {
        displayName: 'Phạm Hoàng Bảo',
        email: 'bao.pham@partner.example.com',
      },
    ],
  },
];

describe('Wave 49A (#12810): normalizeVietnameseSearchText & MST helpers', () => {
  it('normalizes Vietnamese diacritics including đ and Đ cleanly', () => {
    expect(normalizeVietnameseSearchText('Hợp đồng Đồng Tâm - Đắc Lắc')).toBe(
      'hop dong dong tam - dac lac',
    );
    expect(normalizeVietnameseSearchText('  Lê   Quốc   Đại  ')).toBe('le quoc dai');
    expect(normalizeVietnameseSearchText(null)).toBe('');
    expect(normalizeVietnameseSearchText(undefined)).toBe('');
  });

  it('normalizes 10-digit and 13-digit MST inputs ignoring spaces, dots, and dashes', () => {
    expect(normalizeMstSearchInput('0312345678')).toEqual({
      digits: '0312345678',
      formatted: '0312345678',
      isMst: true,
      kind: 'enterprise',
    });
    expect(normalizeMstSearchInput('0312 345 678')).toEqual({
      digits: '0312345678',
      formatted: '0312345678',
      isMst: true,
      kind: 'enterprise',
    });
    expect(normalizeMstSearchInput('0312.345.678-001')).toEqual({
      digits: '0312345678001',
      formatted: '0312345678-001',
      isMst: true,
      kind: 'branch',
    });
    expect(normalizeMstSearchInput('MST: 0312 345 678 001')).toEqual({
      digits: '0312345678001',
      formatted: '0312345678-001',
      isMst: true,
      kind: 'branch',
    });
    expect(normalizeMstSearchInput('0312345')).toEqual({
      digits: '0312345',
      formatted: null,
      isMst: false,
      kind: null,
    });
    expect(normalizeMstSearchInput('hop dong dich vu')).toEqual({
      digits: '',
      formatted: null,
      isMst: false,
      kind: null,
    });
  });

  it('formats 10 and 13 digit MSTs and extracts formatted MST candidates from text', () => {
    expect(formatNormalizedMstDigits('0312345678')).toBe('0312345678');
    expect(formatNormalizedMstDigits('0312345678001')).toBe('0312345678-001');
    expect(formatNormalizedMstDigits('12345')).toBeNull();

    expect(extractMstDigitsFromText('Công ty ABC (MST 0312.345.678-001) và 0109 876 543')).toEqual([
      '0312345678001',
      '0109876543',
    ]);
  });

  it('classifies empty, text, and MST queries accurately', () => {
    expect(classifyEnvelopeSearchQuery('   ').isEmpty).toBe(true);

    const mstQuery = classifyEnvelopeSearchQuery('0312.345.678-001');
    expect(mstQuery.isEmpty).toBe(false);
    expect(mstQuery.isMstQuery).toBe(true);
    expect(mstQuery.normalizedMst).toBe('0312345678-001');
    expect(mstQuery.mstKind).toBe('branch');

    const textQuery = classifyEnvelopeSearchQuery('Hợp đồng Đồng Tâm');
    expect(textQuery.isMstQuery).toBe(false);
    expect(textQuery.normalizedMst).toBeNull();
    expect(textQuery.tokens).toEqual(['hop', 'dong', 'dong', 'tam']);
  });
});

describe('Wave 49A (#12810): filterEnvelopesByMstSearch', () => {
  it('returns a copy of all envelopes when query is empty or whitespace', () => {
    const result = filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '   ');
    expect(result).toHaveLength(SAMPLE_ENVELOPES.length);
    expect(result).not.toBe(SAMPLE_ENVELOPES);
  });

  it('matches Vietnamese titles with or without diacritics including đ/Đ', () => {
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'dong tam').map((e) => e.id)).toEqual(['env-1']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'Đồng Tâm').map((e) => e.id)).toEqual(['env-1']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'le quoc dai').map((e) => e.id)).toEqual(['env-3']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'dia oc sai gon').map((e) => e.id)).toEqual(['env-2']);
  });

  it('matches contract codes, certificate codes, and counterparty emails', () => {
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'HD-2026-001').map((e) => e.id)).toEqual(['env-1']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'cert-vp-014').map((e) => e.id)).toEqual(['env-2']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'billing@saigonland.example.com').map((e) => e.id)).toEqual(['env-2']);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'dai.le@example.com').map((e) => e.id)).toEqual(['env-3']);
  });

  it('matches 10-digit enterprise MST across parent and branch envelopes ignoring separators', () => {
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312345678').map((e) => e.id)).toEqual([
      'env-1',
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312 345 678').map((e) => e.id)).toEqual([
      'env-1',
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312.345.678').map((e) => e.id)).toEqual([
      'env-1',
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0109-876-543').map((e) => e.id)).toEqual([
      'env-4',
    ]);
  });

  it('matches 13-digit branch MST specifically without matching parent-only enterprise MST', () => {
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312345678-001').map((e) => e.id)).toEqual([
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312 345 678 001').map((e) => e.id)).toEqual([
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0312345678001').map((e) => e.id)).toEqual([
      'env-2',
    ]);
  });

  it('supports combined text + formatted MST queries and optional metadata lookup', () => {
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'ke toan 0312.345.678').map((e) => e.id)).toEqual([
      'env-1',
      'env-2',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'dong tam 0312.345.678').map((e) => e.id)).toEqual([
      'env-1',
    ]);

    const extraMeta = new Map<string, SearchableEnvelopeMetadata>([
      ['env-4', { counterpartyName: 'Công ty Cổ phần Ánh Dương', counterpartyTaxCode: '0309998887' }],
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, 'anh duong', extraMeta).map((e) => e.id)).toEqual([
      'env-4',
    ]);
    expect(filterEnvelopesByMstSearch(SAMPLE_ENVELOPES, '0309 998 887', extraMeta).map((e) => e.id)).toEqual([
      'env-4',
    ]);
    expect(matchesEnvelopeMstSearch(SAMPLE_ENVELOPES[0]!, 'khong-ton-tai-9999999999')).toBe(false);
  });
});

describe('Wave 49A (#12810): EnvelopeMstSearchBar & EmptyCard SSR, a11y, and VI/EN parity', () => {
  it('renders Vietnamese search bar with match count badge, MST badge, 44px clear button, and wrap safety', () => {
    const html = renderWithIntl(
      'vi',
      <EnvelopeMstSearchBar
        query="0312 345 678-001"
        onQueryChange={() => {}}
        matchCount={1}
        totalCount={4}
      />,
    );

    expect(html).toContain('data-testid="sign-mst-search-bar"');
    expect(html).toContain('role="search"');
    expect(html).toContain('data-testid="sign-mst-search-input"');
    expect(html).toContain('data-testid="sign-mst-search-normalized-badge"');
    expect(html).toContain('MST: 0312345678-001');
    expect(html).toContain('data-testid="sign-mst-search-count"');
    expect(html).toContain('1/4 kết quả');
    expect(html).toContain('data-testid="sign-mst-search-clear"');
    expect(html).toContain('Xóa tìm kiếm');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).toContain('aria-live="polite"');
  });

  it('omits clear and normalized MST badges when query is empty and renders total envelopes', () => {
    const html = renderWithIntl(
      'en',
      <EnvelopeMstSearchBar
        query=""
        onQueryChange={() => {}}
        matchCount={4}
        totalCount={4}
      />,
    );

    expect(html).toContain('4 envelopes');
    expect(html).not.toContain('data-testid="sign-mst-search-clear"');
    expect(html).not.toContain('data-testid="sign-mst-search-normalized-badge"');
  });

  it('renders helpful empty-search reset card with 44px reset button and wrapping', () => {
    const viHtml = renderWithIntl(
      'vi',
      <EnvelopeMstSearchEmptyCard query="0312345678-999" onReset={() => {}} />,
    );
    expect(viHtml).toContain('data-testid="sign-mst-search-empty"');
    expect(viHtml).toContain('0312345678-999');
    expect(viHtml).toContain('data-testid="sign-mst-search-empty-reset"');
    expect(viHtml).toContain('Xóa bộ lọc tìm kiếm');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');

    const enHtml = renderWithIntl(
      'en',
      <EnvelopeMstSearchEmptyCard query="0312345678-999" onReset={() => {}} />,
    );
    expect(enHtml).toContain('No contracts match');
    expect(enHtml).toContain('Clear search');
  });

  it('maintains exact VI/EN i18n key parity, <= 140 chars, and zero em/en dashes', () => {
    const enMessages = (catalog('en') as { sign: { mstSearch: Record<string, string> } }).sign.mstSearch;
    const viMessages = (catalog('vi') as { sign: { mstSearch: Record<string, string> } }).sign.mstSearch;

    const enKeys = Object.keys(enMessages).sort();
    const viKeys = Object.keys(viMessages).sort();
    expect(enKeys).toEqual(viKeys);
    expect(enKeys.length).toBeGreaterThanOrEqual(8);

    for (const key of enKeys) {
      const enVal = enMessages[key]!;
      const viVal = viMessages[key]!;
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
