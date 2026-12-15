// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for eSign Slice 92 (#8969): instant Vietnamese diacritic-aware search,
// clear-button focus retention, quick filter chips, sorting, empty-filter reset, AI-off
// quick-match chip, viewer read-only filtering, and cross-org slug reset.
import { act, useEffect, useMemo, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  computeTemplateFilterCounts,
  filterAndSortTemplates,
  suggestTemplateQuickMatch,
  type TemplateFilterableItem,
  type TemplateQuickFilter,
  type TemplateSortMode,
} from '../src/lib/sign-template-filter.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignTemplateFilterBar } = await import('../src/components/sign/sign-template-filter-bar.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

async function typeInput(node: FakeDomNode | null, nextValue: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    node.focus();
    valueSetter.call(node, nextValue);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

async function setSelectValue(node: FakeDomNode | null, nextValue: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    for (const opt of node?.querySelectorAll('option') ?? []) {
      opt.selected = opt.value === nextValue;
    }
    node?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

const ITEMS: readonly TemplateFilterableItem[] = [
  {
    id: 'tpl-hd-dv',
    title: 'Hợp đồng dịch vụ',
    description: 'Gói tư vấn SME',
    status: 'active',
    documentCount: 1,
    roleCount: 2,
    directLink: { enabled: true },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    roleLabels: ['Bên A', 'Khách hàng ký nháy'],
  },
  {
    id: 'tpl-bb-nt',
    title: 'Biên bản nghiệm thu',
    description: 'Bàn giao sản phẩm',
    status: 'active',
    documentCount: 2,
    roleCount: 4,
    directLink: null,
    createdAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
  },
  {
    id: 'tpl-nda',
    title: 'Thỏa thuận bảo mật thông tin',
    description: 'Không tiết lộ dữ liệu',
    status: 'active',
    documentCount: 1,
    roleCount: 2,
    directLink: null,
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-12T00:00:00Z',
  },
  {
    id: 'tpl-arch',
    title: 'Đề nghị thanh lý cũ',
    description: 'Mẫu lưu trữ',
    status: 'archived',
    documentCount: 1,
    roleCount: 1,
    directLink: null,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-05T00:00:00Z',
  },
];

function FilterHost({
  initialSlug = 'org-a',
  deepLinkId = null,
  role = 'owner',
}: {
  initialSlug?: string;
  deepLinkId?: string | null;
  role?: 'owner' | 'viewer';
}) {
  const [slug, setSlug] = useState(initialSlug);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TemplateQuickFilter>('all');
  const [sort, setSort] = useState<TemplateSortMode>('newest');
  const [selectedId, setSelectedId] = useState<string | null>(deepLinkId ?? ITEMS[0]!.id);
  const prevSlugForResetRef = useRef(slug);

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    setQuery('');
    setFilter('all');
    setSort('newest');
    setSelectedId(ITEMS[0]!.id);
  }, [slug]);

  const counts = useMemo(() => computeTemplateFilterCounts(ITEMS), []);
  const visible = useMemo(
    () => filterAndSortTemplates(ITEMS, { query, filter, sort, pinnedTemplateId: deepLinkId }),
    [query, filter, sort, deepLinkId],
  );
  const quickMatch = useMemo(() => suggestTemplateQuickMatch(ITEMS, query), [query]);
  const canWrite = role !== 'viewer';

  return (
    <div>
      <button type="button" data-testid="host-switch-org" onClick={() => setSlug('org-b')}>
        Switch org
      </button>
      <span data-testid="host-selected-id">{selectedId ?? ''}</span>
      {canWrite ? (
        <button type="button" data-testid="sign-tpl-new-btn">
          Tạo mẫu
        </button>
      ) : null}
      <SignTemplateFilterBar
        query={query}
        onQueryChange={setQuery}
        filter={filter}
        onFilterChange={setFilter}
        sort={sort}
        onSortChange={setSort}
        counts={counts}
        visibleCount={visible.length}
        totalCount={ITEMS.length}
        quickMatch={quickMatch}
        onSelectQuickMatch={(templateId) => {
          setSelectedId(templateId);
          if (!visible.some((i) => i.id === templateId)) {
            setFilter('all');
            setQuery('');
          }
        }}
        onResetFilters={() => {
          setQuery('');
          setFilter('all');
        }}
        resetKey={slug}
      />
      <div data-testid="host-list">
        {visible.map((item) => (
          <button
            key={item.id}
            type="button"
            data-testid={`sign-tpl-item-${item.id}`}
            onClick={() => setSelectedId(item.id)}
          >
            {item.title}
          </button>
        ))}
      </div>
    </div>
  );
}

describe('SignTemplateFilterBar mounted DOM behavior (Slice 92, #8969)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('filters Vietnamese titles without diacritics, retains focus on clear, sorts, and resets empty filters', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <FilterHost />
        </IntlProvider>,
      );
    });

    // Live region is empty on initial mount
    const liveRegion = byTestId(container, 'sign-tpl-filter-live-region');
    expect(liveRegion?.textContent).toBe('');

    // Type "hop dong" -> matches "Hợp đồng dịch vụ"
    const searchInput = byTestId(container, 'sign-tpl-search-input');
    await typeInput(searchInput, 'hop dong');
    expect(byTestId(container, 'sign-tpl-item-tpl-hd-dv')).not.toBeNull();
    expect(byTestId(container, 'sign-tpl-item-tpl-bb-nt')).toBeNull();
    expect(liveRegion?.textContent).toContain('1');

    // Clear button clears input AND returns focus to search input
    const clearBtn = byTestId(container, 'sign-tpl-search-clear-btn');
    await clickNode(clearBtn);
    expect(byTestId(container, 'sign-tpl-search-input')?.value).toBe('');
    expect(activeEl()).toBe(byTestId(container, 'sign-tpl-search-input'));
    expect(byTestId(container, 'sign-tpl-item-tpl-bb-nt')).not.toBeNull();

    // Quick filter chip: multi_doc
    await clickNode(byTestId(container, 'sign-tpl-filter-chip-multi_doc'));
    expect(byTestId(container, 'sign-tpl-filter-chip-multi_doc')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'sign-tpl-item-tpl-bb-nt')).not.toBeNull();
    expect(byTestId(container, 'sign-tpl-item-tpl-hd-dv')).toBeNull();

    // Empty search state + 1-click Reset
    await typeInput(byTestId(container, 'sign-tpl-search-input'), 'khong-ton-tai');
    expect(byTestId(container, 'sign-tpl-filter-empty')).not.toBeNull();
    await clickNode(byTestId(container, 'sign-tpl-filter-reset-btn'));
    expect(byTestId(container, 'sign-tpl-filter-empty')).toBeNull();
    expect(byTestId(container, 'sign-tpl-search-input')?.value).toBe('');
    expect(byTestId(container, 'sign-tpl-filter-chip-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(activeEl()).toBe(byTestId(container, 'sign-tpl-search-input'));

    // Sort select: name_asc puts Biên bản nghiệm thu first
    await setSelectValue(byTestId(container, 'sign-tpl-sort-select'), 'name_asc');
    const orderedIds = (byTestId(container, 'host-list')?.querySelectorAll('button') ?? []).map((b) =>
      b.getAttribute('data-testid'),
    );
    expect(orderedIds).toEqual([
      'sign-tpl-item-tpl-bb-nt',
      'sign-tpl-item-tpl-arch',
      'sign-tpl-item-tpl-hd-dv',
      'sign-tpl-item-tpl-nda',
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('shows AI-off deterministic quick-match chip for "nda" and jumps to the matched template on click', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <FilterHost />
        </IntlProvider>,
      );
    });

    await typeInput(byTestId(container, 'sign-tpl-search-input'), 'nda');
    const quickChip = byTestId(container, 'sign-tpl-vy-quick-match');
    expect(quickChip).not.toBeNull();
    expect(quickChip?.textContent).toContain('Thỏa thuận bảo mật thông tin');

    await clickNode(quickChip);
    expect(byTestId(container, 'host-selected-id')?.textContent).toBe('tpl-nda');
    expect(byTestId(container, 'sign-tpl-item-tpl-nda')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('allows viewer role to search/filter/sort while keeping write controls gated, and resets cleanly on org slug change', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <FilterHost initialSlug="org-a" deepLinkId="tpl-arch" role="viewer" />
        </IntlProvider>,
      );
    });

    // Write button is hidden for viewer, deep-linked template is preserved on initial mount
    expect(byTestId(container, 'sign-tpl-new-btn')).toBeNull();
    expect(byTestId(container, 'host-selected-id')?.textContent).toBe('tpl-arch');
    expect(byTestId(container, 'sign-tpl-item-tpl-arch')).not.toBeNull();

    // Viewer can search and filter
    await typeInput(byTestId(container, 'sign-tpl-search-input'), 'de nghi');
    expect(byTestId(container, 'sign-tpl-item-tpl-arch')).not.toBeNull();
    expect(byTestId(container, 'sign-tpl-item-tpl-hd-dv')).toBeNull();

    await clickNode(byTestId(container, 'sign-tpl-filter-chip-archived'));
    expect(byTestId(container, 'sign-tpl-filter-chip-archived')?.getAttribute('aria-pressed')).toBe('true');

    // Switching org slug resets search, quick filter, sort, and live region
    await clickNode(byTestId(container, 'host-switch-org'));
    expect(byTestId(container, 'sign-tpl-search-input')?.value).toBe('');
    expect(byTestId(container, 'sign-tpl-filter-chip-all')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId(container, 'sign-tpl-filter-live-region')?.textContent).toBe('');

    await act(async () => {
      root.unmount();
    });
  });
});
