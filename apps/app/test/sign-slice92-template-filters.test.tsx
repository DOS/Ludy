// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 92 (#8969): Vietnamese diacritic-aware template search,
// quick filter chips, deterministic sorting, AI-off SME quick-match, and i18n guardrails.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignTemplateFilterBar } from '../src/components/sign/sign-template-filter-bar.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  computeTemplateFilterCounts,
  filterAndSortTemplates,
  foldVietnameseText,
  suggestTemplateQuickMatch,
  type TemplateFilterableItem,
} from '../src/lib/sign-template-filter.ts';

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

const SAMPLE_TEMPLATES: readonly TemplateFilterableItem[] = [
  {
    id: 'tpl-1',
    title: 'Hợp đồng dịch vụ thiết kế',
    description: 'Mẫu chuẩn cho gói tư vấn và thiết kế web',
    status: 'active',
    documentCount: 1,
    roleCount: 2,
    directLink: { enabled: true },
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-10T08:00:00Z',
    roleLabels: ['Bên A', 'Khách hàng ký nháy'],
  },
  {
    id: 'tpl-2',
    title: 'Biên bản nghiệm thu bàn giao',
    description: 'Xác nhận hoàn thành công việc theo giai đoạn',
    status: 'active',
    documentCount: 2,
    roleCount: 3,
    directLink: null,
    createdAt: '2026-12-02T08:00:00Z',
    updatedAt: '2026-12-14T08:00:00Z',
    roleLabels: ['Đại diện kỹ thuật', 'Giám đốc', 'Khách hàng'],
  },
  {
    id: 'tpl-3',
    title: 'Thỏa thuận bảo mật thông tin',
    description: 'Cam kết không tiết lộ dữ liệu đối tác',
    status: 'active',
    documentCount: 1,
    roleCount: 2,
    directLink: { enabled: false },
    createdAt: '2026-12-03T08:00:00Z',
    updatedAt: '2026-12-12T08:00:00Z',
  },
  {
    id: 'tpl-4',
    title: 'Hợp đồng lao động thử việc',
    description: 'Áp dụng cho nhân sự mới 60 ngày',
    status: 'draft',
    documentCount: 1,
    roleCount: 2,
    directLink: null,
    createdAt: '2026-12-04T08:00:00Z',
    updatedAt: '2026-12-11T08:00:00Z',
  },
  {
    id: 'tpl-5',
    title: 'Biên bản thanh lý hợp đồng cũ',
    description: 'Chấm dứt nghĩa vụ hai bên',
    status: 'archived',
    documentCount: 1,
    roleCount: 4,
    directLink: null,
    createdAt: '2026-11-01T08:00:00Z',
    updatedAt: '2026-11-20T08:00:00Z',
  },
  {
    id: 'tpl-6',
    title: 'Hợp đồng cộng tác viên nội dung',
    description: 'Khoán việc viết bài hàng tháng',
    status: 'active',
    documentCount: 3,
    roleCount: 1,
    directLink: { enabled: true },
    createdAt: '2026-12-05T08:00:00Z',
    updatedAt: '2026-12-13T08:00:00Z',
  },
];

describe('sign-template-filter pure helpers (Slice 92, #8969)', () => {
  it('folds Vietnamese diacritics including đ/Đ and normalizes whitespace', () => {
    expect(foldVietnameseText('Hợp đồng lao động')).toBe('hop dong lao dong');
    expect(foldVietnameseText('Đề nghị thanh toán')).toBe('de nghi thanh toan');
    expect(foldVietnameseText('  Biên   bản nghiệm thu  ')).toBe('bien ban nghiem thu');
    expect(foldVietnameseText('Ký nháy')).toBe('ky nhay');
  });

  it('computes accurate counts for all quick filter chips', () => {
    expect(computeTemplateFilterCounts(SAMPLE_TEMPLATES)).toEqual({
      all: 6,
      active: 4,
      direct_link: 2,
      multi_doc: 2,
      archived: 1,
    });
  });

  it('filters by Vietnamese diacritic-folded title, description, and role labels', () => {
    const hopDong = filterAndSortTemplates(SAMPLE_TEMPLATES, {
      query: 'hop dong',
      filter: 'all',
      sort: 'newest',
    });
    expect(hopDong.map((item) => item.id)).toEqual(['tpl-6', 'tpl-4', 'tpl-1', 'tpl-5']);

    const bienBan = filterAndSortTemplates(SAMPLE_TEMPLATES, {
      query: 'bien ban',
      filter: 'all',
      sort: 'newest',
    });
    expect(bienBan.map((item) => item.id)).toEqual(['tpl-2', 'tpl-5']);

    const kyNhay = filterAndSortTemplates(SAMPLE_TEMPLATES, {
      query: 'ky nhay',
      filter: 'all',
      sort: 'newest',
    });
    expect(kyNhay.map((item) => item.id)).toEqual(['tpl-1']);
  });

  it('applies quick filter chips and deterministic sorting modes', () => {
    expect(
      filterAndSortTemplates(SAMPLE_TEMPLATES, { query: '', filter: 'direct_link', sort: 'newest' }).map((i) => i.id),
    ).toEqual(['tpl-6', 'tpl-1']);

    expect(
      filterAndSortTemplates(SAMPLE_TEMPLATES, { query: '', filter: 'multi_doc', sort: 'newest' }).map((i) => i.id),
    ).toEqual(['tpl-2', 'tpl-6']);

    expect(
      filterAndSortTemplates(SAMPLE_TEMPLATES, { query: '', filter: 'archived', sort: 'newest' }).map((i) => i.id),
    ).toEqual(['tpl-5']);

    expect(
      filterAndSortTemplates(SAMPLE_TEMPLATES, { query: '', filter: 'all', sort: 'name_asc' }).map((i) => i.id),
    ).toEqual(['tpl-2', 'tpl-5', 'tpl-6', 'tpl-1', 'tpl-4', 'tpl-3']);

    expect(
      filterAndSortTemplates(SAMPLE_TEMPLATES, { query: '', filter: 'all', sort: 'roles_desc' }).map((i) => i.id),
    ).toEqual(['tpl-5', 'tpl-2', 'tpl-3', 'tpl-4', 'tpl-1', 'tpl-6']);
  });

  it('never hides a valid pinnedTemplateId when filters are at defaults', () => {
    const result = filterAndSortTemplates(SAMPLE_TEMPLATES, {
      query: '',
      filter: 'all',
      sort: 'newest',
      pinnedTemplateId: 'tpl-5',
    });
    expect(result.some((item) => item.id === 'tpl-5')).toBe(true);
  });

  it('deterministically suggests SME quick matches for common Vietnam queries (100% AI-off)', () => {
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, '')).toBeNull();
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'nghiem thu')?.template.id).toBe('tpl-2');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'nda')?.template.id).toBe('tpl-3');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'bảo mật')?.template.id).toBe('tpl-3');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'dich vu')?.template.id).toBe('tpl-1');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'lao dong')?.template.id).toBe('tpl-4');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'thanh ly')?.template.id).toBe('tpl-5');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'cong tac vien')?.template.id).toBe('tpl-6');
    expect(suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'xyz-unmatched')).toBeNull();
  });
});

describe('SignTemplateFilterBar SSR & i18n guardrails (Slice 92, #8969)', () => {
  it('renders paired labels, empty-on-mount live region, quick-match chip, and empty-filter reset in vi and en', () => {
    const counts = computeTemplateFilterCounts(SAMPLE_TEMPLATES);
    const match = suggestTemplateQuickMatch(SAMPLE_TEMPLATES, 'nda');

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          <SignTemplateFilterBar
            query="nda"
            onQueryChange={() => {}}
            filter="all"
            onFilterChange={() => {}}
            sort="newest"
            onSortChange={() => {}}
            counts={counts}
            visibleCount={0}
            totalCount={SAMPLE_TEMPLATES.length}
            quickMatch={match}
            onSelectQuickMatch={() => {}}
            onResetFilters={() => {}}
          />
        </IntlProvider>,
      );

      assertPairedLabels(html);
      expect(html).toContain('data-testid="sign-tpl-search-input"');
      expect(html).toContain('data-testid="sign-tpl-search-clear-btn"');
      expect(html).toContain('data-testid="sign-tpl-filter-chip-all"');
      expect(html).toContain('data-testid="sign-tpl-filter-chip-active"');
      expect(html).toContain('data-testid="sign-tpl-filter-chip-direct_link"');
      expect(html).toContain('data-testid="sign-tpl-filter-chip-multi_doc"');
      expect(html).toContain('data-testid="sign-tpl-filter-chip-archived"');
      expect(html).toContain('data-testid="sign-tpl-sort-select"');
      expect(html).toContain('data-testid="sign-tpl-vy-quick-match"');
      expect(html).toContain('data-testid="sign-tpl-filter-empty"');
      expect(html).toContain('data-testid="sign-tpl-filter-reset-btn"');
      expect(html).toContain('role="status"');
      expect(html).toContain('data-testid="sign-tpl-filter-live-region"></div>');
    }
  });

  it('keeps vi and en sign.templateFilters keys aligned with no em/en dashes and no hardcoded Vy', () => {
    const viFilters = catalog('vi').sign.templateFilters;
    const enFilters = catalog('en').sign.templateFilters;

    expect(Object.keys(viFilters).sort()).toEqual(Object.keys(enFilters).sort());
    for (const [key, value] of Object.entries(viFilters)) {
      expect(typeof value, `vi.${key}`).toBe('string');
      expect(value, `vi.${key}`).not.toMatch(/[\u2013\u2014]/u);
      expect(value, `vi.${key}`).not.toMatch(/\bVy\b/u);
    }
    for (const [key, value] of Object.entries(enFilters)) {
      expect(typeof value, `en.${key}`).toBe('string');
      expect(value, `en.${key}`).not.toMatch(/[\u2013\u2014]/u);
      expect(value, `en.${key}`).not.toMatch(/\bVy\b/u);
    }
    expect(viFilters.quickMatchChip).toContain('{name}');
    expect(enFilters.quickMatchChip).toContain('{name}');
  });

  it('wires SignTemplateFilterBar and prevSlugForResetRef cleanly in sign-templates.tsx', () => {
    const routeSrc = readFileSync(new URL('../src/routes/sign-templates.tsx', import.meta.url), 'utf8');
    expect(routeSrc).toContain('SignTemplateFilterBar');
    expect(routeSrc).toContain('prevSlugForResetRef');
    expect(routeSrc).toContain('filterAndSortTemplates');
    expect(routeSrc).toContain('computeTemplateFilterCounts');
    expect(routeSrc).toContain('suggestTemplateQuickMatch');
    expect(routeSrc).toContain('data-testid={`sign-tpl-item-${item.id}`}');
    expect(routeSrc).toContain('data-testid={`sign-tpl-card-duplicate-${item.id}`}');
  });
});
