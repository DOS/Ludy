// SPDX-License-Identifier: AGPL-3.0-only
// Component and accessibility unit tests for Wave 7A-1B Reusable Legal Citation Badge &
// Offline Bitemporal Legal Article Drawer (issue #10816; backed by @ludy/l10n-vn #10814).
// Verifies instant offline resolution across effective, amended, superseded, and not_yet_effective
// states, the 2025-07-01 VAT threshold transition highlight, active replacement jumping,
// aria-expanded / aria-controls / finalFocus restoration, >= 44px mobile wrapping classes,
// invalid input safety, and vi/en i18n key parity.
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const sheetState = vi.hoisted(() => ({
  lastOpen: false,
  lastId: undefined as string | undefined,
  lastCloseLabel: undefined as string | undefined,
  lastFinalFocus: undefined as unknown,
  onOpenChange: null as null | ((next: boolean) => void),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      sheetState.lastOpen = Boolean(open);
      sheetState.onOpenChange = onOpenChange ?? null;
      return h('div', { 'data-mock-sheet': open ? 'open' : 'closed' }, open ? children : null);
    },
    SheetContent: ({
      id,
      closeLabel,
      finalFocus,
      children,
      ...rest
    }: {
      id?: string;
      closeLabel?: string;
      finalFocus?: unknown;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      sheetState.lastId = id;
      sheetState.lastCloseLabel = closeLabel;
      sheetState.lastFinalFocus = finalFocus;
      return h('div', { id, role: 'dialog', 'aria-label': closeLabel, 'data-testid': rest['data-testid'] }, children);
    },
    SheetHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('footer', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { catalog } = await import('../src/i18n/runtime.ts');
const {
  LegalArticleDrawer,
  LegalCitationBadge,
  formatLegalDate,
  isVatThresholdTransitionCitation,
  legalStatusBadgeVariant,
  safeResolveLegalCitation,
} = await import('../src/components/finance/legal-article-drawer.tsx');

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (!node || typeof node !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(path);
    else out.push(...collectKeyPaths(v, path));
  }
  return out.sort();
}

describe('LegalCitationBadge & LegalArticleDrawer helpers (#10816)', () => {
  it('resolves all 4 bitemporal statuses cleanly and handles invalid inputs without throwing', () => {
    const effective = safeResolveLegalCitation('vn/nd/181-2025-nd-cp/art-26', '2025-07-01');
    expect(effective?.status).toBe('effective');

    const superseded = safeResolveLegalCitation('vn/tt/219-2013-btc/art-15', '2025-07-01');
    expect(superseded?.status).toBe('superseded');
    expect(superseded?.activeCitation?.id).toBe('vn/nd/181-2025-nd-cp/art-26');

    const notYet = safeResolveLegalCitation('vn/luat/gtgt-48-2024-qh15/art-14', '2025-06-30');
    expect(notYet?.status).toBe('not_yet_effective');
    expect(notYet?.activeCitation?.id).toBe('vn/tt/219-2013-btc/art-15');

    const amended = safeResolveLegalCitation('vn/tt/78-2014-btc/art-6', '2025-08-01');
    expect(amended?.status).toBe('amended');
    expect(amended?.activeCitation?.id).toBe('vn/tt/96-2015-btc/art-4');

    expect(safeResolveLegalCitation('unknown/ref', '2025-07-01')).toBeNull();
    expect(safeResolveLegalCitation('', '2025-07-01')).toBeNull();
    expect(safeResolveLegalCitation(null, '2025-07-01')).toBeNull();
    // Invalid calendar date falls back safely instead of throwing RangeError.
    expect(safeResolveLegalCitation('vn/nd/181-2025-nd-cp/art-26', '2025-02-31')).not.toBeNull();
  });

  it('formats Vietnamese and English dates and identifies 2025-07-01 transition citations', () => {
    expect(formatLegalDate('2025-07-01', 'vi')).toBe('01/07/2025');
    expect(formatLegalDate('2025-07-01', 'en')).toBe('2025-07-01');
    expect(isVatThresholdTransitionCitation('vn/tt/219-2013-btc/art-15')).toBe(true);
    expect(isVatThresholdTransitionCitation('vn/luat/gtgt-48-2024-qh15/art-14')).toBe(true);
    expect(isVatThresholdTransitionCitation('vn/nd/181-2025-nd-cp/art-26')).toBe(true);
    expect(isVatThresholdTransitionCitation('vn/tt/45-2013-btc/art-3')).toBe(false);
    expect(legalStatusBadgeVariant('effective')).toBe('success');
    expect(legalStatusBadgeVariant('amended')).toBe('warning');
    expect(legalStatusBadgeVariant('superseded')).toBe('destructive');
    expect(legalStatusBadgeVariant('not_yet_effective')).toBe('secondary');
  });

  it('keeps vi and en i18n keys in 100% parity for legalCitation and supplierRisk', () => {
    expect(collectKeyPaths(viMessages.legalCitation)).toEqual(collectKeyPaths(en.legalCitation));
    expect(collectKeyPaths(viMessages.supplierRisk)).toEqual(collectKeyPaths(en.supplierRisk));
  });
});

describe('LegalCitationBadge & LegalArticleDrawer rendering and accessibility (#10816)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;
  let body: FakeDomNode;

  beforeEach(() => {
    sheetState.lastOpen = false;
    sheetState.lastId = undefined;
    sheetState.lastCloseLabel = undefined;
    sheetState.lastFinalFocus = undefined;
    sheetState.onOpenChange = null;
    harness = createScopedDomHarness();
    body = harness.installScopedDom();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('renders accessible >= 44px wrapping citation chip and omits unknown citations cleanly', () => {
    const htmlVi = renderSsr(
      <LegalCitationBadge legalRefId="vn/nd/181-2025-nd-cp/art-26" asOfDate="2026-08-31" />,
      'vi',
    );
    expect(htmlVi).toContain('NĐ 181/2025/NĐ-CP Điều 26');
    expect(htmlVi).toContain('Còn hiệu lực');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('max-w-full');
    expect(htmlVi).toContain('whitespace-normal');
    expect(htmlVi).toContain('motion-reduce:transition-none');
    expect(htmlVi).toContain('aria-expanded="false"');
    expect(htmlVi).not.toContain('aria-controls=');

    const htmlUnknown = renderSsr(
      <LegalCitationBadge legalRefId="does/not/exist" asOfDate="2026-08-31" />,
      'vi',
    );
    expect(htmlUnknown).toBe('');
  });

  it('opens offline drawer on click, wires aria-controls & finalFocus, jumps to active replacement, and closes cleanly', async () => {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <LegalCitationBadge
            legalRefId="vn/tt/219-2013-btc/art-15"
            asOfDate="2025-07-01"
            data-testid="test-legal-badge"
          />
        </IntlProvider>,
      );
    });

    const trigger = container.querySelector('[data-testid="test-legal-badge"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.getAttribute('aria-controls')).toBeNull();

    // Open drawer by clicking the citation chip.
    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', bubbles: true });
    });

    expect(sheetState.lastOpen).toBe(true);
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    const controlsId = trigger?.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    expect(sheetState.lastId).toBe(controlsId);
    expect((sheetState.lastFinalFocus as { current?: unknown } | undefined)?.current).toBe(trigger);

    const drawerText = container.textContent ?? '';
    expect(drawerText).toContain('TT 219/2013/TT-BTC Điều 15');
    expect(drawerText).toContain('Hết hiệu lực');
    expect(drawerText).toContain('01/07/2025');
    expect(drawerText).toContain('Bộ Tài chính - Thông tư số 219/2013/TT-BTC');

    // Jump to active replacement citation inside the drawer.
    const jumpBtn = container.querySelector('[data-testid="legal-drawer-jump-active"]');
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn?.dispatchEvent({ type: 'click', bubbles: true });
    });

    const updatedText = container.textContent ?? '';
    expect(updatedText).toContain('NĐ 181/2025/NĐ-CP Điều 26');
    expect(updatedText).toContain('Còn hiệu lực');

    // Close via footer close button and verify aria-expanded resets.
    const closeBtn = container.querySelector('[data-testid="legal-drawer-close-btn"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.dispatchEvent({ type: 'click', bubbles: true });
    });

    expect(sheetState.lastOpen).toBe(false);
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(trigger?.getAttribute('aria-controls')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('renders English drawer content accurately for amended and pre-transition dates', () => {
    const htmlAmended = renderSsr(
      <LegalArticleDrawer
        open
        onClose={() => undefined}
        legalRefId="vn/tt/78-2014-btc/art-6"
        asOfDate="2026-08-31"
        drawerId="drawer-amended"
      />,
      'en',
    );
    expect(htmlAmended).toContain('Amended');
    expect(htmlAmended).toContain('Circular 96/2015/TT-BTC Art. 4');
    expect(htmlAmended).toContain('View TT 96/2015/TT-BTC Điều 4');
    expect(htmlAmended).toContain('vn/tt/78-2014-btc/art-6');

    const htmlPreTransition = renderSsr(
      <LegalArticleDrawer
        open
        onClose={() => undefined}
        legalRefId="vn/luat/gtgt-48-2024-qh15/art-14"
        asOfDate="2025-06-30"
        drawerId="drawer-pre"
      />,
      'en',
    );
    expect(htmlPreTransition).toContain('Not yet effective');
    expect(htmlPreTransition).toContain('20,000,000 VND');
    expect(htmlPreTransition).toContain('View TT 219/2013/TT-BTC Điều 15');
  });
});
