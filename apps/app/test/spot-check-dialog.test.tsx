// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted component tests for Wave 7B-1B (issue #10903):
// - Keyboard-first batch review grid hook (J/K/Arrows/Space/E/A/?/Escape + input/dialog/modifier suppression + reduced-motion scroll)
// - Mandatory 20% random spot-check dialog (ceil(n * 0.2) clamped [1, 10], disabled confirm until 100% checked,
//   explicit itemIds + spotCheck payload passing @ludy/kernel-contract & @ludy/l10n-vn validation, zero raw UUIDs,
//   >= 44px touch targets, 360px wrapping, zero "Hoi Ly", AI-off deterministic)
// - ShortcutLegendDialog (vi & en) + intake.tsx & bank.tsx wiring + vi/en i18n parity.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zIntakeApproveBatchInput } from '@ludy/kernel-contract';
import { validateBatchSpotCheck } from '@ludy/l10n-vn';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import type { SpotCheckConfirmPayload, SpotCheckItem } from '../src/components/finance/spot-check-dialog.tsx';
import type { BatchGridKeyboardEventLike } from '../src/components/finance/use-keyboard-batch-grid.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  dialogFinalFocus: undefined as unknown,
  lastDialogOpen: false,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) => {
      testState.lastDialogOpen = Boolean(open);
      return h('div', { 'data-mock-dialog': open ? 'open' : 'closed' }, open ? children : null);
    },
    DialogContent: ({
      children,
      finalFocus,
      className,
      ...rest
    }: { children?: ReactNode; finalFocus?: unknown; className?: string } & Record<string, unknown>) => {
      testState.dialogFinalFocus = finalFocus;
      return h(
        'div',
        { role: 'dialog', className, 'data-testid': rest['data-testid'] },
        children,
      );
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      'aria-label': ariaLabel,
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      'aria-label'?: string;
    }) =>
      h('button', {
        id,
        type: 'button',
        role: 'checkbox',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': ariaLabel,
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
      }),
  };
});

const {
  BANK_SHORTCUT_ENTRIES,
  ShortcutLegendDialog,
  SpotCheckConfirmDialog,
} = await import('../src/components/finance/spot-check-dialog.tsx');
const {
  matchBatchGridShortcut,
  useKeyboardBatchGrid,
} = await import('../src/components/finance/use-keyboard-batch-grid.ts');

const bootstrapDom = createScopedDomHarness();

function clickNode(node: FakeDomNode | null | undefined) {
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeSpotCheckItems(count: number): SpotCheckItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: makeUuid(idx + 1),
    reference: `1C26TAA / ${String(idx + 1).padStart(6, '0')}`,
    counterpartyOrDescription: `Cong ty NCC ${idx + 1}`,
    amount: String((idx + 1) * 1_250_000),
    currency: 'VND',
    proposedAccountOrTarget: '642 - Hóa đơn mua vào',
  }));
}

function makeKeyEvent(
  key: string,
  overrides: Partial<BatchGridKeyboardEventLike> = {},
): BatchGridKeyboardEventLike {
  return {
    key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    target: null,
    ...overrides,
  };
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </I18nProvider>,
  );
}

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

describe('matchBatchGridShortcut pure matcher (#10903)', () => {
  it('maps J/ArrowDown, K/ArrowUp, Space, E, A, ?, and Escape to semantic actions', () => {
    expect(matchBatchGridShortcut(makeKeyEvent('j'))).toBe('next');
    expect(matchBatchGridShortcut(makeKeyEvent('J'))).toBe('next');
    expect(matchBatchGridShortcut(makeKeyEvent('ArrowDown'))).toBe('next');
    expect(matchBatchGridShortcut(makeKeyEvent('k'))).toBe('prev');
    expect(matchBatchGridShortcut(makeKeyEvent('K'))).toBe('prev');
    expect(matchBatchGridShortcut(makeKeyEvent('ArrowUp'))).toBe('prev');
    expect(matchBatchGridShortcut(makeKeyEvent(' ', { code: 'Space' }))).toBe('preview');
    expect(matchBatchGridShortcut(makeKeyEvent('e'))).toBe('edit');
    expect(matchBatchGridShortcut(makeKeyEvent('a'))).toBe('approve');
    expect(matchBatchGridShortcut(makeKeyEvent('?', { shiftKey: true }))).toBe('toggle_legend');
    expect(matchBatchGridShortcut(makeKeyEvent('Escape'))).toBe('escape');
  });

  it('strictly ignores keystrokes inside input, textarea, select, and contenteditable', () => {
    const input = new FakeDomNode(1, 'input');
    const textarea = new FakeDomNode(1, 'textarea');
    const select = new FakeDomNode(1, 'select');
    const editable = new FakeDomNode(1, 'div');
    editable.setAttribute('contenteditable', 'true');
    const editableChild = new FakeDomNode(1, 'span');
    editable.appendChild(editableChild);

    for (const target of [input, textarea, select, editable, editableChild]) {
      for (const key of ['j', 'k', 'ArrowDown', 'ArrowUp', ' ', 'e', 'a', '?', 'Escape']) {
        expect(matchBatchGridShortcut(makeKeyEvent(key, { target: target as unknown as EventTarget }))).toBeNull();
        expect(matchBatchGridShortcut(makeKeyEvent(key), { doc: { activeElement: target } })).toBeNull();
      }
    }
  });

  it('strictly ignores keystrokes when a modal dialog is open, except ? and Escape for the legend dialog itself', () => {
    const dialogRoot = new FakeDomNode(1, 'div');
    dialogRoot.setAttribute('role', 'dialog');
    const insideDialog = new FakeDomNode(1, 'div');
    dialogRoot.appendChild(insideDialog);

    const docWithDialog = {
      activeElement: insideDialog,
      querySelector: (selector: string) => (selector.includes('[role="dialog"]') ? dialogRoot : null),
    };

    for (const key of ['j', 'k', ' ', 'e', 'a', '?', 'Escape']) {
      expect(
        matchBatchGridShortcut(makeKeyEvent(key, { target: insideDialog as unknown as EventTarget }), {
          legendOpen: false,
          doc: docWithDialog,
        }),
      ).toBeNull();
    }

    // When the shortcut legend itself is open, ? and Escape close it, while row shortcuts stay blocked.
    expect(
      matchBatchGridShortcut(makeKeyEvent('?', { shiftKey: true, target: insideDialog as unknown as EventTarget }), {
        legendOpen: true,
        doc: docWithDialog,
      }),
    ).toBe('toggle_legend');
    expect(
      matchBatchGridShortcut(makeKeyEvent('Escape', { target: insideDialog as unknown as EventTarget }), {
        legendOpen: true,
        doc: docWithDialog,
      }),
    ).toBe('escape');
    expect(
      matchBatchGridShortcut(makeKeyEvent('a', { target: insideDialog as unknown as EventTarget }), {
        legendOpen: true,
        doc: docWithDialog,
      }),
    ).toBeNull();
  });

  it('respects Ctrl/Cmd/Alt modifiers, IME composition, and native button/checkbox Space activation', () => {
    expect(matchBatchGridShortcut(makeKeyEvent('a', { ctrlKey: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('a', { metaKey: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('a', { altKey: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('j', { isComposing: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('j', { keyCode: 229 }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('j', { defaultPrevented: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('a', { repeat: true }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent('j', { repeat: true }))).toBe('next');

    const btn = new FakeDomNode(1, 'button');
    const chk = new FakeDomNode(1, 'span');
    chk.setAttribute('role', 'checkbox');
    expect(matchBatchGridShortcut(makeKeyEvent(' ', { target: btn as unknown as EventTarget }))).toBeNull();
    expect(matchBatchGridShortcut(makeKeyEvent(' ', { target: chk as unknown as EventTarget }))).toBeNull();
  });
});

describe('useKeyboardBatchGrid mounted hook (#10903)', () => {
  let body: FakeDomNode;
  let keydownHandlers: Array<(e: unknown) => void>;
  let savedMatchMedia: { had: boolean; value: unknown };

  beforeEach(() => {
    keydownHandlers = [];
    savedMatchMedia = {
      had: 'matchMedia' in globalThis,
      value: (globalThis as unknown as Record<string, unknown>).matchMedia,
    };
    body = bootstrapDom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.querySelector = (selector: string) => body.querySelector(selector);
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    (globalThis as unknown as Record<string, unknown>).addEventListener = (
      type: string,
      fn: (e: unknown) => void,
      opts?: boolean | { capture?: boolean },
    ) => {
      if (type === 'keydown') keydownHandlers.push(fn);
      origAdd(type, fn, opts);
    };
    (globalThis as unknown as Record<string, unknown>).removeEventListener = (
      type: string,
      fn: (e: unknown) => void,
      opts?: boolean | { capture?: boolean },
    ) => {
      if (type === 'keydown') {
        const idx = keydownHandlers.indexOf(fn);
        if (idx >= 0) keydownHandlers.splice(idx, 1);
      }
      origRemove(type, fn, opts);
    };
    (globalThis as unknown as Record<string, unknown>).matchMedia = () => ({
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
  });

  afterEach(async () => {
    await bootstrapDom.teardownScopedDom();
    if (savedMatchMedia.had) {
      (globalThis as unknown as Record<string, unknown>).matchMedia = savedMatchMedia.value;
    } else {
      delete (globalThis as unknown as Record<string, unknown>).matchMedia;
    }
  });

  function fireWindowKeydown(key: string, overrides: Partial<BatchGridKeyboardEventLike> = {}) {
    let prevented = false;
    const event = {
      ...makeKeyEvent(key, overrides),
      preventDefault: () => {
        prevented = true;
      },
    };
    const snapshot = keydownHandlers.slice();
    for (const handler of snapshot) {
      handler(event);
    }
    return { prevented };
  }

  it('navigates J/K, previews on Space without page scroll, edits on E, approves on A, toggles ? legend, and respects reduced-motion scrollIntoView', async () => {
    const { createRoot } = await import('react-dom/client');
    const previewed: string[] = [];
    const edited: string[] = [];
    let approved = 0;
    const scrollCalls: Array<{ rowId: string; options: unknown }> = [];
    const focusedRows: string[] = [];

    function Harness() {
      const grid = useKeyboardBatchGrid({
        rowIds: ['row-1', 'row-2', 'row-3'],
        onPreview: (id) => previewed.push(id),
        onEdit: (id) => edited.push(id),
        onApproveBatch: () => {
          approved += 1;
        },
      });
      return createElement(
        'div',
        null,
        createElement('span', { 'data-testid': 'legend-state' }, grid.legendOpen ? 'open' : 'closed'),
        createElement(
          'table',
          null,
          createElement(
            'tbody',
            null,
            ['row-1', 'row-2', 'row-3'].map((id) => {
              const props = grid.getRowProps(id);
              return createElement(
                'tr',
                {
                  key: id,
                  ...props,
                  ref: (el: HTMLTableRowElement | null) => {
                    if (el) {
                      (el as unknown as Record<string, unknown>).scrollIntoView = (opts: unknown) => {
                        scrollCalls.push({ rowId: id, options: opts });
                      };
                      (el as unknown as Record<string, unknown>).focus = () => {
                        focusedRows.push(id);
                        (globalThis.document as unknown as Record<string, unknown>).activeElement = el;
                      };
                    }
                    props.ref(el);
                  },
                },
                createElement('td', null, id),
              );
            }),
          ),
        ),
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    bootstrapDom.setMountedRoot(root);

    await act(async () => {
      root.render(createElement(Harness));
    });

    await act(async () => {
      fireWindowKeydown('j');
    });
    expect(body.querySelector('[data-batch-grid-row="row-1"]')?.getAttribute('data-active-row')).toBe('true');
    expect(focusedRows.at(-1)).toBe('row-1');
    expect(scrollCalls.at(-1)).toEqual({
      rowId: 'row-1',
      options: { block: 'nearest', behavior: 'auto' },
    });

    await act(async () => {
      fireWindowKeydown('ArrowDown');
    });
    expect(body.querySelector('[data-batch-grid-row="row-2"]')?.getAttribute('data-active-row')).toBe('true');

    let spaceResult = { prevented: false };
    await act(async () => {
      spaceResult = fireWindowKeydown(' ', { code: 'Space' });
    });
    expect(spaceResult.prevented).toBe(true);
    expect(previewed).toEqual(['row-2']);

    await act(async () => {
      fireWindowKeydown('e');
      fireWindowKeydown('a');
    });
    expect(edited).toEqual(['row-2']);
    expect(approved).toBe(1);

    await act(async () => {
      fireWindowKeydown('k');
    });
    expect(body.querySelector('[data-batch-grid-row="row-1"]')?.getAttribute('data-active-row')).toBe('true');

    await act(async () => {
      fireWindowKeydown('?', { shiftKey: true });
    });
    expect(body.querySelector('[data-testid="legend-state"]')?.textContent).toBe('open');

    await act(async () => {
      fireWindowKeydown('Escape');
    });
    expect(body.querySelector('[data-testid="legend-state"]')?.textContent).toBe('closed');

    // Second Escape clears active row selection.
    await act(async () => {
      fireWindowKeydown('Escape');
    });
    expect(body.querySelector('[data-active-row="true"]')).toBeNull();
  });
});

describe('SpotCheckConfirmDialog & ShortcutLegendDialog (#10903)', () => {
  let body: FakeDomNode;

  beforeEach(() => {
    testState.dialogFinalFocus = undefined;
    testState.lastDialogOpen = false;
    body = bootstrapDom.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.querySelector = (selector: string) => body.querySelector(selector);
  });

  afterEach(async () => {
    await bootstrapDom.teardownScopedDom();
  });

  it('samples 20% (ceil(n * 0.2), min 1, max 10), blocks confirm until 100% checked, and emits valid itemIds + spotCheck payload', async () => {
    const { createRoot } = await import('react-dom/client');
    const items = makeSpotCheckItems(10); // ceil(10 * 0.2) = 2 sampled items
    const confirmed: SpotCheckConfirmPayload[] = [];
    const finalFocus = () => true;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    bootstrapDom.setMountedRoot(root);

    setActiveLocale('vi');
    await act(async () => {
      root.render(
        <I18nProvider>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <SpotCheckConfirmDialog
              open
              onOpenChange={() => undefined}
              items={items}
              finalFocus={finalFocus}
              randomUint32={() => 0}
              onConfirm={(payload) => confirmed.push(payload)}
            />
          </IntlProvider>
        </I18nProvider>,
      );
    });

    expect(testState.dialogFinalFocus).toBe(finalFocus);

    const checkboxes = body.querySelectorAll('[role="checkbox"]');
    expect(checkboxes).toHaveLength(2);

    const confirmBtn = body.querySelector('[data-testid="spot-check-confirm-btn"]');
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn?.disabled).toBe(true);

    // Check only 1 of 2 sampled items -> confirm MUST stay disabled.
    await act(async () => {
      clickNode(checkboxes[0]);
    });
    expect(body.querySelector('[data-testid="spot-check-confirm-btn"]')?.disabled).toBe(true);
    expect(confirmed).toHaveLength(0);

    // Check 2nd sampled item (100% checked) -> confirm becomes enabled.
    await act(async () => {
      clickNode(checkboxes[1]);
    });
    expect(body.querySelector('[data-testid="spot-check-confirm-btn"]')?.disabled).toBe(false);

    // Unchecking one item re-disables confirm immediately.
    await act(async () => {
      clickNode(checkboxes[0]);
    });
    expect(body.querySelector('[data-testid="spot-check-confirm-btn"]')?.disabled).toBe(true);

    // Re-check and confirm.
    await act(async () => {
      clickNode(checkboxes[0]);
    });
    await act(async () => {
      clickNode(body.querySelector('[data-testid="spot-check-confirm-btn"]'));
    });

    expect(confirmed).toHaveLength(1);
    const payload = confirmed[0]!;
    expect(payload.itemIds).toHaveLength(10);
    expect(payload.spotCheck.sampleRate).toBe('0.20');
    expect(payload.spotCheck.totalBatchCount).toBe(10);
    expect(payload.spotCheck.sampleItemIds).toHaveLength(2);
    expect(payload.spotCheck.verifiedItemIds).toEqual(payload.spotCheck.sampleItemIds);

    // Matches Wave 7B-1A contract (.superRefine) and domain validator 100%.
    const parsed = zIntakeApproveBatchInput.safeParse({
      batchId: makeUuid(999),
      itemIds: payload.itemIds,
      spotCheck: payload.spotCheck,
    });
    expect(parsed.success).toBe(true);
    const validation = validateBatchSpotCheck(payload.spotCheck, payload.itemIds);
    expect(validation.ok).toBe(true);
  });

  it('caps random sample size at 10 for large batches (e.g. 60 items) and enforces min 1 for 2 items', () => {
    const htmlLarge = renderHtml(
      <SpotCheckConfirmDialog
        open
        onOpenChange={() => undefined}
        items={makeSpotCheckItems(60)}
        randomUint32={() => 0}
        onConfirm={() => undefined}
      />,
      'vi',
    );
    expect(htmlLarge.match(/data-testid="spot-check-item-\d+"/g)).toHaveLength(10);

    const htmlSmall = renderHtml(
      <SpotCheckConfirmDialog
        open
        onOpenChange={() => undefined}
        items={makeSpotCheckItems(2)}
        randomUint32={() => 0}
        onConfirm={() => undefined}
      />,
      'en',
    );
    expect(htmlSmall.match(/data-testid="spot-check-item-\d+"/g)).toHaveLength(1);
  });

  it('never renders raw Postgres UUIDs, keeps >= 44px touch targets & 360px wrapping, and never renders Hoi Ly', () => {
    const itemsWithRawUuidRef: SpotCheckItem[] = [
      {
        id: '11111111-2222-4333-8444-555555555555',
        reference: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        counterpartyOrDescription: 'Cong ty Minh Anh',
        amount: '2500000',
        currency: 'VND',
        proposedAccountOrTarget: '6422 - Chi phi van phong',
      },
      {
        id: '22222222-3333-4444-8555-666666666666',
        reference: '1C26TAA / 000099',
        counterpartyOrDescription: 'Cong ty Thanh Dat',
        amount: '4100000',
        currency: 'VND',
        proposedAccountOrTarget: '1561 - Hang hoa',
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      const html = renderHtml(
        <SpotCheckConfirmDialog
          open
          onOpenChange={() => undefined}
          items={itemsWithRawUuidRef}
          randomUint32={() => 0}
          onConfirm={() => undefined}
        />,
        locale,
      );
      expect(html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(html).toContain('min-h-11');
      expect(html).toContain('max-w-full');
      expect(html).toContain('whitespace-normal');
      expect(html).toContain('break-words');
      expect(html).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|assistant|trợ lý/i);
    }
  });

  it('renders ShortcutLegendDialog cleanly in vi (with diacritics) and en with zero Hoi Ly', () => {
    const htmlVi = renderHtml(<ShortcutLegendDialog open onOpenChange={() => undefined} />, 'vi');
    expect(htmlVi).toContain('Phím tắt duyệt nhanh');
    expect(htmlVi).toContain('Space');
    expect(htmlVi).toContain('Esc');
    expect(htmlVi).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|assistant|trợ lý/i);

    const htmlEn = renderHtml(
      <ShortcutLegendDialog open onOpenChange={() => undefined} shortcuts={BANK_SHORTCUT_ENTRIES} />,
      'en',
    );
    expect(htmlEn).toContain('Batch review keyboard shortcuts');
    expect(htmlEn).toContain('Space');
    expect(htmlEn).not.toContain('>E</kbd>');
    expect(htmlEn).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|assistant|trợ lý/i);
  });
});

describe('Route wiring & vi/en i18n parity (#10903)', () => {
  const intakeSource = readFileSync(fileURLToPath(new URL('../src/routes/intake.tsx', import.meta.url)), 'utf8');
  const bankSource = readFileSync(fileURLToPath(new URL('../src/routes/bank.tsx', import.meta.url)), 'utf8');

  it('wires keyboard grid, spot-check dialog, and fail-closed RBAC into intake.tsx and keyboard nav into bank.tsx', () => {
    expect(intakeSource).toContain('useKeyboardBatchGrid');
    expect(intakeSource).toContain('<SpotCheckConfirmDialog');
    expect(intakeSource).toContain('<ShortcutLegendDialog');
    expect(intakeSource).toContain('requiresBatchSpotCheck');
    expect(intakeSource).toContain('canApproveBatch');
    expect(intakeSource).toContain('spotCheck: input.spotCheck');
    expect(intakeSource).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);

    expect(bankSource).toContain('useKeyboardBatchGrid');
    expect(bankSource).toContain('<ShortcutLegendDialog');
    expect(bankSource).toContain('data-testid="bank-shortcuts-btn"');
    expect(bankSource).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);
  });

  it('maintains 100% key and placeholder parity between vi and en for spotCheck and shortcuts', () => {
    const viSpot = viMessages.financeIntake.spotCheck;
    const enSpot = enMessages.financeIntake.spotCheck;
    expect(Object.keys(viSpot).sort()).toEqual(Object.keys(enSpot).sort());
    for (const key of Object.keys(viSpot) as Array<keyof typeof viSpot>) {
      expect(extractPlaceholders(viSpot[key]), `spotCheck.${key}`).toEqual(extractPlaceholders(enSpot[key]));
    }

    const viShort = viMessages.financeIntake.shortcuts;
    const enShort = enMessages.financeIntake.shortcuts;
    expect(Object.keys(viShort).sort()).toEqual(Object.keys(enShort).sort());
    expect(Object.keys(viShort.items).sort()).toEqual(Object.keys(enShort.items).sort());
  });
});
