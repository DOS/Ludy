// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for eSign Slice 94 (#8995): Bulk progress strip filter jumps,
// aria-disabled busy ref focus retention, empty-on-mount live region, viewer read-only gating,
// cross-org slug reset, and Public Hub Vietnamese diacritic-folding search + clear focus retention.
import { act, useEffect, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicHubTemplateItem, SignBulkRecipientStatus } from '../src/lib/sign-api.ts';
import type { SignBulkMetricRecipient } from '../src/lib/sign-bulk-public-ux.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'org-alpha',
}));

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', () => ({
  PdfCanvasViewer: () => <div data-testid="mock-pdf-viewer" />,
}));

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignBulkProgressStrip } = await import('../src/components/sign/sign-bulk-progress-strip.tsx');
const { SignPublicHubDirectory } = await import('../src/routes/sign-public-hub.tsx');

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

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

const BULK_RECIPIENTS: readonly SignBulkMetricRecipient[] = [
  { status: 'sent' },
  { status: 'sent' },
  { status: 'queued' },
  { status: 'failed' },
];

const HUB_ITEMS: readonly PublicHubTemplateItem[] = [
  {
    templateId: 'tpl-hd-dv',
    title: 'Hợp đồng dịch vụ',
    description: 'Ký nhanh với khách hàng doanh nghiệp nhỏ',
    roleLabel: 'Khách hàng',
    signerRole: 'signer',
    pageCount: 2,
    requireEmailOtp: false,
    hasCountersigner: false,
  },
  {
    templateId: 'tpl-don-nghi',
    title: 'Đơn đề nghị nghỉ phép',
    description: 'Gửi trưởng bộ phận phê duyệt',
    roleLabel: 'Nhân viên',
    signerRole: 'approver',
    pageCount: 1,
    requireEmailOtp: true,
    hasCountersigner: false,
  },
];

function BulkHost({
  initialSlug = 'org-alpha',
  role = 'owner',
  onAsyncJump,
}: {
  initialSlug?: string;
  role?: 'owner' | 'viewer';
  onAsyncJump?: ((next: SignBulkRecipientStatus | 'all') => Promise<void>) | undefined;
}) {
  const [slug, setSlug] = useState(initialSlug);
  const [statusFilter, setStatusFilter] = useState<SignBulkRecipientStatus | 'all'>('all');
  const prevSlugForResetRef = useRef(slug);

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    setStatusFilter('all');
  }, [slug]);

  const canManage = role !== 'viewer';

  return (
    <div>
      <button type="button" data-testid="host-switch-org" onClick={() => setSlug('org-beta')}>
        Switch org
      </button>
      <span data-testid="host-active-filter">{statusFilter}</span>
      {canManage ? (
        <button type="button" data-testid="sign-bulk-retry-failed-btn">
          Thử lại mục lỗi
        </button>
      ) : null}
      <SignBulkProgressStrip
        recipients={BULK_RECIPIENTS}
        activeFilter={statusFilter}
        onSelectFilter={async (next) => {
          if (onAsyncJump) {
            await onAsyncJump(next);
          }
          setStatusFilter(next);
        }}
        resetKey={`${slug}\0batch-1`}
      />
    </div>
  );
}

function PublicHubHost({ initialOrgSlug = 'org-alpha' }: { initialOrgSlug?: string }) {
  const [orgSlug, setOrgSlug] = useState(initialOrgSlug);
  const [selected, setSelected] = useState<string | null>(null);

  return (
    <div>
      <button type="button" data-testid="hub-switch-org" onClick={() => setOrgSlug('org-beta')}>
        Switch hub org
      </button>
      <span data-testid="hub-selected">{selected ?? ''}</span>
      <SignPublicHubDirectory
        orgName={orgSlug === 'org-alpha' ? 'Cong ty Alpha' : 'Cong ty Beta'}
        items={HUB_ITEMS}
        onSelectTemplate={setSelected}
        resetKey={orgSlug}
      />
    </div>
  );
}

describe('Slice 94 mounted DOM behavior (#8995)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('jumps filters, keeps focus via aria-disabled during busy state, guards double-click, announces politely, and resets on cross-org slug switch', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolveJump: (() => void) | null = null;
    const asyncJumpSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveJump = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BulkHost onAsyncJump={asyncJumpSpy} />
        </IntlProvider>,
      );
    });

    // Live region must be empty on initial mount
    const liveRegion = byTestId(container, 'sign-bulk-progress-live-region');
    expect(liveRegion?.textContent).toBe('');

    const failedJumpBtn = byTestId(container, 'sign-bulk-quick-jump-failed');
    expect(failedJumpBtn).not.toBeNull();

    // First click enters busy state: aria-disabled="true", NO native disabled, retains focus
    await clickNode(failedJumpBtn);
    expect(asyncJumpSpy).toHaveBeenCalledTimes(1);
    expect(failedJumpBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(failedJumpBtn?.getAttribute('disabled')).toBeNull();
    expect(activeEl()).toBe(failedJumpBtn);

    // Second click while busy is ignored by busyJumpRef
    await clickNode(failedJumpBtn);
    expect(asyncJumpSpy).toHaveBeenCalledTimes(1);

    // Resolve async jump -> activeFilter updates to 'failed' and live region announces
    await act(async () => {
      resolveJump?.();
    });
    expect(byTestId(container, 'host-active-filter')?.textContent).toBe('failed');
    expect(failedJumpBtn?.getAttribute('aria-disabled')).toBeNull();
    expect(liveRegion?.textContent).toContain('1');

    // Cross-org slug switch resets filter to 'all' and clears live announcement
    await clickNode(byTestId(container, 'host-switch-org'));
    expect(byTestId(container, 'host-active-filter')?.textContent).toBe('all');
    expect(liveRegion?.textContent).toBe('');
  });

  it('allows viewer to inspect and filter bulk progress without exposing write actions', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BulkHost role="viewer" />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'sign-bulk-retry-failed-btn')).toBeNull();
    expect(byTestId(container, 'sign-bulk-progress-strip')).not.toBeNull();

    await clickNode(byTestId(container, 'sign-bulk-quick-jump-waiting'));
    expect(byTestId(container, 'host-active-filter')?.textContent).toBe('queued');
  });

  it('filters Public Hub forms with Vietnamese diacritic folding, retains focus on clear, resets empty search, and resets on org switch', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <PublicHubHost />
        </IntlProvider>,
      );
    });

    const liveRegion = byTestId(container, 'sign-public-hub-search-live-region');
    expect(liveRegion?.textContent).toBe('');

    // Type "don de nghi" -> matches "Đơn đề nghị nghỉ phép"
    const searchInput = byTestId(container, 'sign-public-hub-search');
    await typeInput(searchInput, 'don de nghi');
    expect(byTestId(container, 'sign-public-hub-item-tpl-don-nghi')).not.toBeNull();
    expect(byTestId(container, 'sign-public-hub-item-tpl-hd-dv')).toBeNull();
    expect(liveRegion?.textContent).toContain('1');

    // Clear button clears search AND retains focus on search input
    await clickNode(byTestId(container, 'sign-public-hub-search-clear'));
    expect(byTestId(container, 'sign-public-hub-search')?.value).toBe('');
    expect(activeEl()).toBe(byTestId(container, 'sign-public-hub-search'));
    expect(byTestId(container, 'sign-public-hub-item-tpl-hd-dv')).not.toBeNull();

    // Empty search state + 1-click reset button
    await typeInput(byTestId(container, 'sign-public-hub-search'), 'khong-ton-tai');
    expect(byTestId(container, 'sign-public-hub-search-empty')).not.toBeNull();
    await clickNode(byTestId(container, 'sign-public-hub-search-reset'));
    expect(byTestId(container, 'sign-public-hub-search-empty')).toBeNull();
    expect(activeEl()).toBe(byTestId(container, 'sign-public-hub-search'));
    expect(byTestId(container, 'sign-public-hub-item-tpl-hd-dv')).not.toBeNull();

    // Switching orgSlug resets query and clears live region
    await typeInput(byTestId(container, 'sign-public-hub-search'), 'hop dong');
    expect(byTestId(container, 'sign-public-hub-item-tpl-don-nghi')).toBeNull();
    await clickNode(byTestId(container, 'hub-switch-org'));
    expect(byTestId(container, 'sign-public-hub-search')?.value).toBe('');
    expect(byTestId(container, 'sign-public-hub-item-tpl-don-nghi')).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');
  });
});
