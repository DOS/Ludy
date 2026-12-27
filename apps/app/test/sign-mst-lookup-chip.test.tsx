// SPDX-License-Identifier: AGPL-3.0-only
// Component, accessibility, responsive, and i18n parity tests for Wave 53D (Slice 187, #12996):
//   - MstLookupChip 1-tap auto-fill for empty fields
//   - Non-overwrite guard requiring explicit 1-click confirmation for non-empty inputs
//   - Destructive "Cảnh báo: MST ngừng hoạt động" tax-status shield
//   - PDPL 91/2025/QH15 client-side guard blocking 12-digit personal CCCD before network egress
//   - Graceful offline parity and VI/EN i18n copy hygiene (<= 140 chars, zero em/en dashes)
import { act, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignCounterpartyMstLookupResult } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    lookupCounterpartyMst: vi.fn(),
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { renderToStaticMarkup } = await import('react-dom/server');
const { IntlProvider } = await import('use-intl');
const { catalog } = await import('../src/i18n/runtime.ts');
const { en } = await import('../src/i18n/messages/en.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');
const { MstLookupChip } = await import('../src/components/sign/mst-lookup-chip.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactElement): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const ACTIVE_CRM_RESULT: SignCounterpartyMstLookupResult = {
  found: true,
  normalizedTaxCode: '0101234567',
  codeKind: 'enterprise_10',
  source: 'crm_party',
  legalName: 'Công ty TNHH Sao Mai',
  address: '12 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
  taxStatus: 'active',
  taxStatusText: 'Đang hoạt động',
  inactiveWarning: false,
  externalLookupAvailable: false,
  externalLookupAttempted: false,
  externalLookupNote: null,
  fetchedAt: '2026-12-25T10:00:00.000Z',
};

const INACTIVE_REGISTRY_RESULT: SignCounterpartyMstLookupResult = {
  found: true,
  normalizedTaxCode: '0309998888-001',
  codeKind: 'branch_13',
  source: 'tax_registry',
  legalName: 'Chi nhánh Công ty TNHH Đã Ngừng',
  address: '99 Nguyễn Trãi, Hà Nội',
  taxStatus: 'inactive',
  taxStatusText: 'Người nộp thuế ngừng hoạt động',
  inactiveWarning: true,
  externalLookupAvailable: true,
  externalLookupAttempted: true,
  externalLookupNote: null,
  fetchedAt: '2026-12-25T10:00:00.000Z',
};

const OFFLINE_NOT_FOUND_RESULT: SignCounterpartyMstLookupResult = {
  found: false,
  normalizedTaxCode: '0311112222',
  codeKind: 'enterprise_10',
  source: 'none',
  legalName: null,
  address: null,
  taxStatus: 'unknown',
  taxStatusText: null,
  inactiveWarning: false,
  externalLookupAvailable: false,
  externalLookupAttempted: false,
  externalLookupNote: 'disabled',
  fetchedAt: null,
};

let activeHarness: ReturnType<typeof createScopedDomHarness> | null = null;
let activeRoot: ReturnType<typeof createRoot> | null = null;

async function mountChip(node: ReactElement): Promise<{ container: FakeDomNode }> {
  activeHarness = createScopedDomHarness();
  activeHarness.installScopedDom();
  const container = document.createElement('div') as unknown as FakeDomNode;
  document.body.appendChild(container as unknown as Node);
  activeRoot = createRoot(container as unknown as Element);
  await act(async () => {
    activeRoot!.render(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>,
    );
  });
  return { container };
}

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRoot = null;
  }
  if (activeHarness) {
    await activeHarness.teardownScopedDom();
    activeHarness = null;
  }
});

describe('MstLookupChip i18n parity & copy hygiene (Wave 53D)', () => {
  it('keeps VI and EN sign.mstLookup keys in parity, <= 140 chars, and free of em/en dashes', () => {
    const viGroup = viMessages.sign.mstLookup as Record<string, string>;
    const enGroup = en.sign.mstLookup as Record<string, string>;
    expect(Object.keys(viGroup).sort()).toEqual(Object.keys(enGroup).sort());
    for (const [key, value] of Object.entries(viGroup)) {
      expect(value.length, `vi.sign.mstLookup.${key} length`).toBeLessThanOrEqual(140);
      expect(value, `vi.sign.mstLookup.${key} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [key, value] of Object.entries(enGroup)) {
      expect(value.length, `en.sign.mstLookup.${key} length`).toBeLessThanOrEqual(140);
      expect(value, `en.sign.mstLookup.${key} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    expect(viGroup.button).toBe('Tra cứu MST');
    expect(viGroup.statusInactiveWarning).toBe('Cảnh báo: MST ngừng hoạt động');
  });

  it('renders accessible 44px touch target and responsive wrapping classes in VI and EN', () => {
    const viHtml = renderWithIntl(
      'vi',
      <MstLookupChip taxCode="0101234567" currentName="" currentAddress="" onApply={() => {}} />,
    );
    expect(viHtml).toContain('Tra cứu MST');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('min-w-0');

    const enHtml = renderWithIntl(
      'en',
      <MstLookupChip taxCode="0101234567" currentName="" currentAddress="" onApply={() => {}} />,
    );
    expect(enHtml).toContain('Look up MST');
  });
});

describe('MstLookupChip interactive behavior (Wave 53D)', () => {
  it('blocks 12-digit personal CCCD client-side under PDPL 91/2025/QH15 before calling lookupFn', async () => {
    const lookupFn = vi.fn(async () => ACTIVE_CRM_RESULT);
    const onApply = vi.fn();
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="079095001234"
        currentName=""
        currentAddress=""
        onApply={onApply}
        lookupFn={lookupFn}
      />,
    );

    const btn = container.querySelector('[data-testid="mst-lookup-btn"]')!;
    await act(async () => {
      clickNode(btn);
    });

    expect(lookupFn).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
    const err = container.querySelector('[data-testid="mst-lookup-error"]');
    expect(err?.textContent).toContain('91/2025/QH15');
  });

  it('auto-fills empty legal name and invoice address on 1 tap and shows CRM + active badges', async () => {
    const lookupFn = vi.fn(async () => ACTIVE_CRM_RESULT);
    const onApply = vi.fn();
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="0101234567"
        currentName=""
        currentAddress=""
        onApply={onApply}
        lookupFn={lookupFn}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-summary"]') !== null,
      'summary card renders',
    );

    expect(lookupFn).toHaveBeenCalledWith('0101234567');
    expect(onApply).toHaveBeenCalledWith({
      normalizedTaxCode: '0101234567',
      legalName: 'Công ty TNHH Sao Mai',
      address: '12 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
    });
    expect(container.querySelector('[data-testid="mst-lookup-active-badge"]')?.textContent).toContain('Đang hoạt động');
    expect(container.querySelector('[data-testid="mst-lookup-source-badge"]')?.textContent).toContain('CRM');
  });

  it('never overwrites non-empty fields without explicit 1-click confirmation', async () => {
    const lookupFn = vi.fn(async () => ACTIVE_CRM_RESULT);
    const onApply = vi.fn();
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="0101234567"
        currentName="Tên đối tác đã nhập tay"
        currentAddress=""
        onApply={onApply}
        lookupFn={lookupFn}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-overwrite-prompt"]') !== null,
      'overwrite prompt renders',
    );

    // Empty address was auto-filled, but non-empty currentName was NOT overwritten.
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      normalizedTaxCode: '0101234567',
      address: '12 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
    });

    // Clicking confirm explicitly applies the looked-up legal name.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-confirm-overwrite-btn"]')!);
    });
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onApply).toHaveBeenLastCalledWith({
      normalizedTaxCode: '0101234567',
      legalName: 'Công ty TNHH Sao Mai',
    });
    expect(container.querySelector('[data-testid="mst-lookup-overwrite-prompt"]')).toBeNull();
  });

  it('surfaces destructive "Cảnh báo: MST ngừng hoạt động" badge and alert banner for inactive MSTs', async () => {
    const lookupFn = vi.fn(async () => INACTIVE_REGISTRY_RESULT);
    const onApply = vi.fn();
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="0309998888001"
        currentName=""
        currentAddress=""
        onApply={onApply}
        lookupFn={lookupFn}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-inactive-badge"]') !== null,
      'inactive badge renders',
    );

    expect(container.querySelector('[data-testid="mst-lookup-inactive-badge"]')?.textContent).toContain(
      'Cảnh báo: MST ngừng hoạt động',
    );
    expect(container.querySelector('[data-testid="mst-lookup-inactive-alert"]')?.textContent).toContain(
      'Người nộp thuế ngừng hoạt động',
    );
  });

  it('renders graceful offline message when external lookup is disabled', async () => {
    const lookupFn = vi.fn(async () => OFFLINE_NOT_FOUND_RESULT);
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="0311112222"
        currentName=""
        onApply={() => {}}
        lookupFn={lookupFn}
      />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-not-found"]') !== null,
      'offline not-found renders',
    );

    expect(container.querySelector('[data-testid="mst-lookup-not-found"]')?.textContent).toContain(
      'tra cứu ngoài đang tắt',
    );
  });

  it('does not silently overwrite a field the user types into while lookup is in flight', async () => {
    let resolveLookup: ((res: SignCounterpartyMstLookupResult) => void) | null = null;
    const lookupFn = vi.fn(
      () =>
        new Promise<SignCounterpartyMstLookupResult>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    const onApply = vi.fn();
    const { container } = await mountChip(
      <MstLookupChip
        taxCode="0101234567"
        currentName=""
        currentAddress=""
        onApply={onApply}
        lookupFn={lookupFn}
      />,
    );

    // Trigger lookup while currentName is empty.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });

    // User types into currentName before the lookup promise resolves.
    await act(async () => {
      activeRoot!.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MstLookupChip
            taxCode="0101234567"
            currentName="Người dùng vừa gõ tay"
            currentAddress=""
            onApply={onApply}
            lookupFn={lookupFn}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      resolveLookup!(ACTIVE_CRM_RESULT);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-overwrite-prompt"]') !== null,
      'in-flight overwrite prompt renders',
    );

    // Empty address was auto-filled, but typed currentName was NOT silently overwritten.
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      normalizedTaxCode: '0101234567',
      address: '12 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
    });
  });
});
