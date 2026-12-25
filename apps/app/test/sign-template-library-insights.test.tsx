// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 51C (Slice 176, #12916):
// Template Library Usage Insights & Stale-Template Advisor Strip.
import { act, useMemo, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEMPLATE_INSIGHTS_STALE_DAYS,
  TEMPLATE_INSIGHTS_TIME_ZONE,
  analyzeTemplateLibraryInsights,
  computeIctDaysSinceUpdate,
  filterTemplatesByInsight,
  formatIctYmdFromMs,
  type TemplateInsightsFilter,
  type TemplateLibraryInsightInput,
} from '../src/features/sign/template-library-insights.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TemplateLibraryInsightsStrip } = await import(
  '../src/components/sign/template-library-insights-strip.tsx'
);

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

// Reference time: 2026-12-25 10:00:00 ICT (2026-12-25T03:00:00Z)
const NOW_MS = Date.parse('2026-12-25T03:00:00Z');

const SAMPLE_TEMPLATES: readonly TemplateLibraryInsightInput[] = [
  {
    id: 'tpl-top-1',
    title: 'Hợp đồng dịch vụ doanh nghiệp SME',
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 0,
    signerRolesWithoutSignature: 0,
    fieldCount: 6,
    directLink: { enabled: true, usesCount: 42 },
    createdAt: '2026-10-01T02:00:00Z',
    updatedAt: '2026-12-20T02:00:00Z',
  },
  {
    id: 'tpl-top-2',
    title: 'Biên bản nghiệm thu bàn giao',
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 0,
    signerRolesWithoutSignature: 0,
    fieldCount: 4,
    directLink: { enabled: true, usesCount: 18 },
    createdAt: '2026-10-10T02:00:00Z',
    updatedAt: '2026-12-18T02:00:00Z',
  },
  {
    id: 'tpl-incomplete-fields',
    title: 'Thỏa thuận bảo mật mới tạo',
    status: 'draft',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 2,
    signerRolesWithoutSignature: 2,
    fieldCount: 0,
    directLink: null,
    createdAt: '2026-12-21T02:00:00Z',
    updatedAt: '2026-12-21T02:00:00Z',
  },
  {
    id: 'tpl-incomplete-roles',
    title: 'Phụ lục điều chỉnh giá chưa gán vai trò',
    status: 'draft',
    inspectStatus: 'passed',
    roleCount: 0,
    nonCcRoleCount: 0,
    signerRoleCount: 0,
    fieldCount: 2,
    directLink: null,
    createdAt: '2026-12-22T02:00:00Z',
    updatedAt: '2026-12-22T02:00:00Z',
  },
  {
    id: 'tpl-stale-91d',
    title: 'Hợp đồng cũ hơn 90 ngày',
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 0,
    signerRolesWithoutSignature: 0,
    fieldCount: 3,
    directLink: { enabled: true, usesCount: 5 },
    createdAt: '2026-09-01T02:00:00Z',
    // 2026-09-25 ICT -> 91 ICT calendar days before 2026-12-25 ICT
    updatedAt: '2026-09-25T02:00:00Z',
  },
  {
    id: 'tpl-fresh-90d',
    title: 'Hợp đồng đúng mốc 90 ngày',
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutFields: 0,
    signerRolesWithoutSignature: 0,
    fieldCount: 3,
    directLink: null,
    createdAt: '2026-09-01T02:00:00Z',
    // 2026-09-26 ICT -> exactly 90 ICT calendar days before 2026-12-25 ICT (not stale)
    updatedAt: '2026-09-26T02:00:00Z',
  },
  {
    id: 'tpl-archived-old',
    title: 'Mẫu đã lưu trữ rất cũ',
    status: 'archived',
    inspectStatus: 'passed',
    roleCount: 0,
    nonCcRoleCount: 0,
    signerRoleCount: 0,
    fieldCount: 0,
    directLink: { enabled: false, usesCount: 99 },
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
];

describe('template-library-insights pure analyzer (#12916)', () => {
  it('computes ICT calendar dates and strictly >90d staleness across UTC/ICT midnight boundary', () => {
    expect(TEMPLATE_INSIGHTS_TIME_ZONE).toBe('Asia/Ho_Chi_Minh');
    expect(TEMPLATE_INSIGHTS_STALE_DAYS).toBe(90);
    expect(formatIctYmdFromMs(NOW_MS)).toBe('2026-12-25');

    // 2026-09-25T16:30:00Z is 2026-09-25 23:30 ICT -> 91 days before 2026-12-25 ICT (stale)
    expect(computeIctDaysSinceUpdate('2026-09-25T16:30:00Z', '2026-09-01T00:00:00Z', NOW_MS)).toBe(91);

    // 2026-09-25T17:30:00Z is 2026-09-26 00:30 ICT -> 90 days before 2026-12-25 ICT (not stale)
    expect(computeIctDaysSinceUpdate('2026-09-25T17:30:00Z', '2026-09-01T00:00:00Z', NOW_MS)).toBe(90);

    // SSR null nowMs skips staleness safely
    expect(computeIctDaysSinceUpdate('2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', null)).toBeNull();
  });

  it('computes accurate totals, top-used, stale, and incomplete-setup counts while excluding archived from warnings', () => {
    const insights = analyzeTemplateLibraryInsights(SAMPLE_TEMPLATES, { nowMs: NOW_MS });

    expect(insights.totalTemplates).toBe(7);
    expect(insights.activeTemplates).toBe(4);
    expect(insights.draftTemplates).toBe(2);
    expect(insights.archivedTemplates).toBe(1);
    expect(insights.staleCount).toBe(1);
    expect(insights.incompleteSetupCount).toBe(2);
    expect(insights.needsAttentionCount).toBe(2);
    expect(insights.usedTemplateCount).toBe(3);
    expect(insights.totalDirectLinkUses).toBe(65);
    expect(insights.topUsedTemplates.map((item) => item.id)).toEqual([
      'tpl-top-1',
      'tpl-top-2',
      'tpl-stale-91d',
    ]);
    expect(insights.filterCounts).toEqual({
      all: 7,
      most_used: 3,
      needs_attention: 2,
      stale: 1,
    });

    expect(insights.byId.get('tpl-incomplete-fields')?.incompleteReasons).toEqual(['zero_fields']);
    expect(insights.byId.get('tpl-incomplete-roles')?.incompleteReasons).toEqual(['zero_signer_roles']);
    expect(insights.byId.get('tpl-stale-91d')?.isStale).toBe(true);
    expect(insights.byId.get('tpl-fresh-90d')?.isStale).toBe(false);
    expect(insights.byId.get('tpl-archived-old')?.isStale).toBe(false);
    expect(insights.byId.get('tpl-archived-old')?.needsAttention).toBe(false);
  });

  it('detects missing signature fields and failed PDF inspection in needs_attention', () => {
    const edgeTemplates: readonly TemplateLibraryInsightInput[] = [
      {
        id: 'tpl-missing-sig',
        title: 'Template with text field only',
        status: 'active',
        inspectStatus: 'passed',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        signerRolesWithoutSignature: 1,
        fieldCount: 2,
        directLink: null,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      {
        id: 'tpl-failed-pdf',
        title: 'Corrupted PDF template',
        status: 'draft',
        inspectStatus: 'failed',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 1,
        signerRolesWithoutSignature: 0,
        fieldCount: 2,
        directLink: null,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ];

    const insights = analyzeTemplateLibraryInsights(edgeTemplates, { nowMs: NOW_MS });
    expect(insights.needsAttentionCount).toBe(2);
    expect(insights.byId.get('tpl-missing-sig')?.incompleteReasons).toEqual([
      'missing_signature_field',
    ]);
    expect(insights.byId.get('tpl-failed-pdf')?.incompleteReasons).toEqual(['inspection_failed']);
  });

  it('treats valid approver-only templates with 0 fields as ready (not needs_attention)', () => {
    const approverOnly: readonly TemplateLibraryInsightInput[] = [
      {
        id: 'tpl-approver-only',
        title: 'Phiếu duyệt nội bộ (chỉ người duyệt)',
        status: 'active',
        inspectStatus: 'passed',
        roleCount: 1,
        nonCcRoleCount: 1,
        signerRoleCount: 0,
        signerRolesWithoutFields: 0,
        signerRolesWithoutSignature: 0,
        fieldCount: 0,
        directLink: null,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ];

    const insights = analyzeTemplateLibraryInsights(approverOnly, { nowMs: NOW_MS });
    expect(insights.needsAttentionCount).toBe(0);
    expect(insights.byId.get('tpl-approver-only')?.needsAttention).toBe(false);
    expect(insights.byId.get('tpl-approver-only')?.incompleteReasons).toEqual([]);
  });

  it('filters templates accurately for all 4 insight pills', () => {
    const insights = analyzeTemplateLibraryInsights(SAMPLE_TEMPLATES, { nowMs: NOW_MS });

    expect(filterTemplatesByInsight(SAMPLE_TEMPLATES, 'all', insights).map((t) => t.id)).toEqual(
      SAMPLE_TEMPLATES.map((t) => t.id),
    );
    expect(
      filterTemplatesByInsight(SAMPLE_TEMPLATES, 'most_used', insights).map((t) => t.id),
    ).toEqual(['tpl-top-1', 'tpl-top-2', 'tpl-stale-91d']);
    expect(
      filterTemplatesByInsight(SAMPLE_TEMPLATES, 'needs_attention', insights).map((t) => t.id),
    ).toEqual(['tpl-incomplete-fields', 'tpl-incomplete-roles']);
    expect(filterTemplatesByInsight(SAMPLE_TEMPLATES, 'stale', insights).map((t) => t.id)).toEqual(
      ['tpl-stale-91d'],
    );
  });

  it('handles empty libraries and SSR nowMs=null cleanly', () => {
    const empty = analyzeTemplateLibraryInsights([], { nowMs: NOW_MS });
    expect(empty.totalTemplates).toBe(0);
    expect(empty.staleCount).toBe(0);
    expect(empty.needsAttentionCount).toBe(0);
    expect(empty.topUsedTemplates).toEqual([]);

    const ssr = analyzeTemplateLibraryInsights(SAMPLE_TEMPLATES, { nowMs: null });
    expect(ssr.staleCount).toBe(0);
    expect(ssr.needsAttentionCount).toBe(2);
    expect(ssr.usedTemplateCount).toBe(3);
  });
});

describe('TemplateLibraryInsightsStrip SSR & bilingual i18n parity (#12916)', () => {
  it('renders nothing when totalTemplates is 0', () => {
    const empty = analyzeTemplateLibraryInsights([], { nowMs: NOW_MS });
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
        <TemplateLibraryInsightsStrip
          insights={empty}
          activeFilter="all"
          onFilterChange={() => {}}
        />
      </IntlProvider>,
    );
    expect(html).toBe('');
  });

  it('renders all 4 filter pills with min-h-11 and overflow-wrap:anywhere in VI and EN', () => {
    const insights = analyzeTemplateLibraryInsights(SAMPLE_TEMPLATES, { nowMs: NOW_MS });

    const viHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
        <TemplateLibraryInsightsStrip
          insights={insights}
          activeFilter="all"
          onFilterChange={() => {}}
        />
      </IntlProvider>,
    );
    expect(viHtml).toContain('Thống kê thư viện mẫu');
    expect(viHtml).toContain('Dùng nhiều nhất');
    expect(viHtml).toContain('Cần bổ sung');
    expect(viHtml).toContain('Cũ (&gt;90 ngày)');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).toContain('Hợp đồng dịch vụ doanh nghiệp SME');

    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
        <TemplateLibraryInsightsStrip
          insights={insights}
          activeFilter="stale"
          onFilterChange={() => {}}
        />
      </IntlProvider>,
    );
    expect(enHtml).toContain('Library insights');
    expect(enHtml).toContain('Most used');
    expect(enHtml).toContain('Needs attention');
    expect(enHtml).toContain('Stale');
    expect(enHtml).toContain('aria-pressed="true"');
  });

  it('enforces exact VI/EN key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const viSign = (catalog('vi') as { sign: { templateInsights: Record<string, string> } }).sign
      .templateInsights;
    const enSign = (catalog('en') as { sign: { templateInsights: Record<string, string> } }).sign
      .templateInsights;

    const viKeys = Object.keys(viSign).sort();
    const enKeys = Object.keys(enSign).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(10);

    for (const key of viKeys) {
      const viVal = viSign[key]!;
      const enVal = enSign[key]!;
      expect(viVal.length, `vi.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(enVal.length, `en.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(viVal, `vi.${key} contains em/en dash`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key} contains em/en dash`).not.toMatch(/[—–]/);
    }
  });
});

function InsightsHost() {
  const [activeFilter, setActiveFilter] = useState<TemplateInsightsFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const insights = useMemo(
    () => analyzeTemplateLibraryInsights(SAMPLE_TEMPLATES, { nowMs: NOW_MS }),
    [],
  );
  const visible = useMemo(
    () => filterTemplatesByInsight(SAMPLE_TEMPLATES, activeFilter, insights),
    [activeFilter, insights],
  );

  return (
    <div>
      <TemplateLibraryInsightsStrip
        insights={insights}
        activeFilter={activeFilter}
        onFilterChange={setActiveFilter}
        onSelectTemplate={setSelectedId}
      />
      <div data-testid="selected-template-id">{selectedId ?? 'none'}</div>
      <div data-testid="visible-template-ids">{visible.map((t) => t.id).join(',')}</div>
    </div>
  );
}

describe('TemplateLibraryInsightsStrip mounted DOM interactions (#12916)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('switches filter pills, selects top-used template, and collapses/expands the strip', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <InsightsHost />
        </IntlProvider>,
      );
    });

    // Initially shows all 7 templates
    expect(byTestId(container, 'visible-template-ids')?.textContent).toContain('tpl-top-1');
    expect(byTestId(container, 'visible-template-ids')?.textContent).toContain('tpl-archived-old');

    // Click "Needs attention" pill -> shows only incomplete templates
    await clickNode(byTestId(container, 'sign-tpl-insights-pill-needs_attention'));
    expect(byTestId(container, 'visible-template-ids')?.textContent).toBe(
      'tpl-incomplete-fields,tpl-incomplete-roles',
    );

    // Click "Stale" pill -> shows only stale (>90d ICT) template
    await clickNode(byTestId(container, 'sign-tpl-insights-pill-stale'));
    expect(byTestId(container, 'visible-template-ids')?.textContent).toBe('tpl-stale-91d');

    // Click "Most used" pill -> shows used non-archived templates sorted by usage desc
    await clickNode(byTestId(container, 'sign-tpl-insights-pill-most_used'));
    expect(byTestId(container, 'visible-template-ids')?.textContent).toBe(
      'tpl-top-1,tpl-top-2,tpl-stale-91d',
    );

    // Click top-used template quick button -> selects it
    await clickNode(byTestId(container, 'sign-tpl-insights-top-item-tpl-top-2'));
    expect(byTestId(container, 'selected-template-id')?.textContent).toBe('tpl-top-2');

    // Collapse and re-expand the strip
    const toggleBtn = byTestId(container, 'sign-tpl-insights-toggle');
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(container, 'sign-tpl-insights-body')).not.toBeNull();

    await clickNode(toggleBtn);
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(container, 'sign-tpl-insights-body')).toBeNull();

    await clickNode(toggleBtn);
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(container, 'sign-tpl-insights-body')).not.toBeNull();
  });
});
