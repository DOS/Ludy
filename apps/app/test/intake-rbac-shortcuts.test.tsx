// SPDX-License-Identifier: AGPL-3.0-only
// Component & source-guard tests for Audit R12-3 (#11045, #11011):
// - Fail-closed RBAC in IntakePage (pending hides both controls and notice; loaded viewer hides
//   new-batch-btn & universal-intake-dropzone and shows intake-readonly-notice; member/admin/owner sees controls)
// - Read-only shortcut filtering on Intake (!canApproveBatch omits E/A) & Bank (!canImport omits Space)
// - 360px wrapping badge/button classes, scrollBehavior() usage, fct.tsx zero em-dashes & reset,
//   and Wave 7 safety polling wiring on working-capital-workbench & /risk-control.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  orgMode: 'pending' as 'pending' | 'viewer' | 'member' | 'owner',
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0195a000-0000-7000-8000-0000000000e1' }),
}));

vi.mock('../src/components/ai-efficiency-strip.tsx', () => ({
  AiEfficiencyStrip: () => <div data-testid="ai-efficiency-strip-stub" />,
}));

vi.mock('../src/components/xml-preview-drawer.tsx', () => ({
  XmlPreviewDrawer: () => null,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: () => undefined,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h('div', { 'data-mock-dialog': open ? 'open' : 'closed' }, open ? children : null),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                if (joined === 'org.get') {
                  if (testState.orgMode === 'pending') {
                    return new Promise(() => undefined);
                  }
                  return { id: 'org-1', slug: 'demo', name: 'Demo', role: testState.orgMode };
                }
                if (joined === 'ai.meter') return { aiOn: false, state: 'ok', resetAt: null };
                if (joined === 'financeIntake.batchList') return [];
                if (joined === 'financeIntake.ruleList') return [];
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    uploadDocument: vi.fn(),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { IntakePage } = await import('../src/routes/intake.tsx');

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe('IntakePage fail-closed RBAC & read-only shortcut filtering (#11045)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;
  let body: FakeDomNode;

  beforeEach(() => {
    testState.qc.clear();
    testState.orgMode = 'pending';
    harness = createScopedDomHarness();
    body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function mountIntake(locale: 'vi' | 'en' = 'vi') {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <IntakePage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    return container;
  }

  it('renders neither upload controls nor read-only notice while orgQuery is pending (fail-closed)', async () => {
    testState.orgMode = 'pending';
    const container = await mountIntake('vi');

    expect(container.querySelector('[data-testid="new-batch-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="universal-intake-dropzone"]')).toBeNull();
    expect(container.querySelector('[data-testid="intake-readonly-notice"]')).toBeNull();
  });

  it('hides upload controls, renders read-only notice, and strips E/A write shortcuts for loaded viewer', async () => {
    testState.orgMode = 'viewer';
    const container = await mountIntake('vi');

    expect(container.querySelector('[data-testid="new-batch-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="universal-intake-dropzone"]')).toBeNull();
    const notice = container.querySelector('[data-testid="intake-readonly-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Quyền chỉ xem');

    // Inline hint omits E (phân loại) and A (duyệt đợt).
    const pageText = container.textContent ?? '';
    expect(pageText).toContain('Space xem trước');
    expect(pageText).not.toContain('E phân loại');
    expect(pageText).not.toContain('A duyệt đợt');

    // Open ShortcutLegendDialog -> must omit E and A while keeping J/K/Space/?/Esc.
    const shortcutBtn = container.querySelector('[data-testid="intake-shortcuts-btn"]');
    expect(shortcutBtn).not.toBeNull();
    await act(async () => {
      shortcutBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const legend = container.querySelector('[data-testid="shortcut-legend-dialog"]');
    expect(legend).not.toBeNull();
    const legendText = legend?.textContent ?? '';
    expect(legendText).toContain('Space');
    expect(legendText).toContain('Esc');
    expect(legendText).not.toContain(viMessages.financeIntake.shortcuts.items.edit);
    expect(legendText).not.toContain(viMessages.financeIntake.shortcuts.items.approve);
  });

  it('renders upload controls and full shortcuts (including E and A) for loaded member', async () => {
    testState.orgMode = 'member';
    const container = await mountIntake('en');

    expect(container.querySelector('[data-testid="new-batch-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="universal-intake-dropzone"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="intake-readonly-notice"]')).toBeNull();

    const pageText = container.textContent ?? '';
    expect(pageText).toContain('E reclassify');
    expect(pageText).toContain('A approve batch');

    const shortcutBtn = container.querySelector('[data-testid="intake-shortcuts-btn"]');
    await act(async () => {
      shortcutBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const legend = container.querySelector('[data-testid="shortcut-legend-dialog"]');
    const legendText = legend?.textContent ?? '';
    expect(legendText).toContain(enMessages.financeIntake.shortcuts.items.edit);
    expect(legendText).toContain(enMessages.financeIntake.shortcuts.items.approve);
  });
});

describe('Audit R12-3 route & component invariants (#11045, #11011)', () => {
  const readSrc = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

  it('filters bank preview shortcut for read-only users, uses scrollBehavior(), and adds 360px wrapping classes', () => {
    const bankSrc = readSrc('../src/routes/bank.tsx');
    expect(bankSrc).toContain("canImport || entry.id !== 'preview'");
    expect(bankSrc).toContain("tShortcuts('bankInlineHintReadOnly')");
    expect(bankSrc).toContain('behavior: scrollBehavior()');
    expect(bankSrc).not.toContain("behavior: 'smooth'");
    expect(bankSrc).toContain('h-auto max-w-full whitespace-normal text-left leading-snug');
    expect(bankSrc).toContain('h-auto min-h-11 max-w-full whitespace-normal py-2');

    const stagedSrc = readSrc('../src/components/staged-statements.tsx');
    expect(stagedSrc).toContain('h-auto max-w-full whitespace-normal text-left leading-snug');

    const capSrc = readSrc('../src/components/finance/capitalization-guard-panel.tsx');
    expect(capSrc).toContain('LegalCitationBadge');
    expect(capSrc).toContain('LegalArticleDrawer');
    expect(capSrc).toContain('behavior: scrollBehavior()');
    expect(capSrc).not.toContain("behavior: 'smooth'");
    expect(capSrc).not.toContain('capitalization-legal-citation');
  });

  it('resets receiptNumber & submittedOn and contains zero em dashes in fct.tsx', () => {
    const fctSrc = readSrc('../src/routes/fct.tsx');
    expect(fctSrc).not.toContain('\u2014');
    expect(fctSrc).toContain("setReceiptNumber('')");
    expect(fctSrc).toContain('setSubmittedOn(today)');
  });

  it('wires safety polling in working-capital-workbench & risk-control and appends scanDigest to supplier-risk summary key', () => {
    const wcSrc = readSrc('../src/components/finance/working-capital-workbench.tsx');
    expect(wcSrc).toContain('refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS)');

    const rcSrc = readSrc('../src/routes/risk-control.tsx');
    expect(rcSrc).toContain('refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS)');

    const srSrc = readSrc('../src/components/finance/supplier-risk-panel.tsx');
    expect(srSrc).toContain('queryKey: [...summaryBase.queryKey, scanDigest]');
    expect(srSrc).not.toContain('prevScanDigestRef');
  });

  it('keeps vi/en parity for new financeIntake readOnlyNotice and shortcut keys', () => {
    expect(viMessages.financeIntake.readOnlyNotice).toBeTruthy();
    expect(enMessages.financeIntake.readOnlyNotice).toBeTruthy();
    expect(Object.keys(viMessages.financeIntake.shortcuts).sort()).toEqual(
      Object.keys(enMessages.financeIntake.shortcuts).sort(),
    );
  });
});
