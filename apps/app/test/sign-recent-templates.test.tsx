// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 39C (Slice 114, #12008):
//   - Template Picker "Dùng gần đây" (Recent) quick strip helper & component
//   - 1-click Save as reusable template eligibility helper
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { SignRecentTemplatesStrip } from '../src/components/sign/sign-recent-templates-strip.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  isSaveAsReusableTemplateEligible,
  selectRecentTemplates,
  type TemplateFilterableItem,
} from '../src/lib/sign-template-filter.ts';

const ITEMS: readonly (TemplateFilterableItem & { fieldCount: number })[] = [
  {
    id: 'tpl-1',
    title: 'Hợp đồng dịch vụ A',
    description: null,
    status: 'active',
    roleCount: 2,
    fieldCount: 4,
    directLink: null,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-10T08:00:00Z',
  },
  {
    id: 'tpl-2',
    title: 'Biên bản nghiệm thu B',
    description: null,
    status: 'active',
    roleCount: 2,
    fieldCount: 6,
    directLink: null,
    createdAt: '2026-12-02T08:00:00Z',
    updatedAt: '2026-12-15T08:00:00Z',
  },
  {
    id: 'tpl-3',
    title: 'Mẫu đã lưu trữ C',
    description: null,
    status: 'archived',
    roleCount: 1,
    fieldCount: 2,
    directLink: null,
    createdAt: '2026-12-03T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
  },
  {
    id: 'tpl-4',
    title: 'Thỏa thuận bảo mật D',
    description: null,
    status: 'draft',
    roleCount: 2,
    fieldCount: 3,
    directLink: null,
    createdAt: '2026-12-04T08:00:00Z',
    updatedAt: '2026-12-14T08:00:00Z',
  },
  {
    id: 'tpl-5',
    title: 'Hợp đồng thuê thiết bị E',
    description: null,
    status: 'active',
    roleCount: 2,
    fieldCount: 5,
    directLink: null,
    createdAt: '2026-12-05T08:00:00Z',
    updatedAt: '2026-12-13T08:00:00Z',
  },
  {
    id: 'tpl-6',
    title: 'Hợp đồng cộng tác viên F',
    description: null,
    status: 'active',
    roleCount: 2,
    fieldCount: 3,
    directLink: null,
    createdAt: '2026-12-06T08:00:00Z',
    updatedAt: '2026-12-12T08:00:00Z',
  },
];

describe('selectRecentTemplates & isSaveAsReusableTemplateEligible (#12008)', () => {
  it('returns top 4 non-archived templates sorted by updatedAt descending', () => {
    const recent = selectRecentTemplates(ITEMS);
    expect(recent.map((item) => item.id)).toEqual(['tpl-2', 'tpl-4', 'tpl-5', 'tpl-6']);
  });

  it('returns empty array when all templates are archived or limit is 0', () => {
    expect(selectRecentTemplates(ITEMS.filter((i) => i.status === 'archived'))).toEqual([]);
    expect(selectRecentTemplates(ITEMS, 0)).toEqual([]);
  });

  it('gates 1-click Save as reusable template by writer role, active/draft status, and non-confidential sourceKind', () => {
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'standalone', canWrite: true })).toBe(true);
    expect(isSaveAsReusableTemplateEligible({ status: 'draft', sourceKind: 'standalone', canWrite: true })).toBe(true);
    expect(isSaveAsReusableTemplateEligible({ status: 'sent', sourceKind: 'standalone', canWrite: true })).toBe(true);
    expect(isSaveAsReusableTemplateEligible({ status: 'in_progress', sourceKind: 'standalone', canWrite: true })).toBe(true);

    expect(isSaveAsReusableTemplateEligible({ status: 'voided', sourceKind: 'standalone', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'declined', sourceKind: 'standalone', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'expired', sourceKind: 'standalone', canWrite: true })).toBe(false);

    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'hr_contract', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'meeting_minutes', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'external_archived', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'crm_quote', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'crm_order', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'project_acceptance', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'standalone', canWrite: false })).toBe(false);
  });
});

describe('SignRecentTemplatesStrip SSR (#12008)', () => {
  it('renders Dùng gần đây heading, up to 4 buttons with >= 44px touch targets, and aria-current on selected item', () => {
    const recent = selectRecentTemplates(ITEMS);
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignRecentTemplatesStrip items={recent} selectedId="tpl-2" onSelect={() => {}} />
      </IntlProvider>,
    );
    expect(html).toContain('Dùng gần đây');
    expect(html).toContain('Biên bản nghiệm thu B');
    expect(html).toContain('min-h-11');
    expect(html).toContain('aria-current="true"');
    expect(html).not.toContain('Mẫu đã lưu trữ C');
  });

  it('renders nothing when items is empty', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SignRecentTemplatesStrip items={[]} selectedId={null} onSelect={() => {}} />
      </IntlProvider>,
    );
    expect(html).toBe('');
  });
});
