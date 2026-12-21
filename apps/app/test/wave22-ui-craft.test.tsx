// SPDX-License-Identifier: AGPL-3.0-only
// Wave 22 Slice 1 (#9214, #9213): App-level craft & mounted exit lifecycle tests for
// SegmentedControl sliding indicator, Collapsible DOM toggle, PeekSheet close lifecycle,
// Toaster 180ms closing state (+ reduced-motion bypass), TodoPriorityCheckbox stroke draw, and Empty.
import { createContext, useContext, useEffect, useLayoutEffect, useState, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { catalog } from '../src/i18n/runtime.ts';
import { currentToasts, dismissToast, toast } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: {},
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  takeOrgLeftNotice: () => null,
}));

const sheetLifecycle = vi.hoisted(() => ({
  openProps: [] as boolean[],
  mounted: 0,
  unmounted: 0,
  finishExit: null as (() => void) | null,
}));

vi.mock('@ludy/ui/components/sheet', () => {
  const SheetCtx = createContext<{ visible: boolean; ending: boolean }>({ visible: false, ending: false });

  function Sheet({ open = false, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) {
    sheetLifecycle.openProps.push(open);
    const [prevOpen, setPrevOpen] = useState(open);
    const [retainingExit, setRetainingExit] = useState(false);

    if (open !== prevOpen) {
      setPrevOpen(open);
      setRetainingExit(!open && prevOpen);
    }

    useEffect(() => {
      sheetLifecycle.mounted += 1;
      return () => {
        sheetLifecycle.unmounted += 1;
      };
    }, []);

    useEffect(() => {
      if (!retainingExit) {
        sheetLifecycle.finishExit = null;
        return;
      }
      sheetLifecycle.finishExit = () => setRetainingExit(false);
      return () => {
        sheetLifecycle.finishExit = null;
      };
    }, [retainingExit]);

    const visible = open || retainingExit;
    return <SheetCtx.Provider value={{ visible, ending: !open && retainingExit }}>{children}</SheetCtx.Provider>;
  }

  function SheetContent({
    children,
    className,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    closeLabel: string;
    [k: string]: unknown;
  }) {
    const { visible, ending } = useContext(SheetCtx);
    if (!visible) return null;
    return (
      <section
        data-slot="sheet-content"
        {...(ending ? { 'data-ending-style': '' } : { 'data-open': '' })}
        className={className}
        {...rest}
      >
        {children}
      </section>
    );
  }

  return {
    Sheet,
    SheetContent,
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <header data-slot="sheet-header" className={className}>
        {children}
      </header>
    ),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <h2 data-slot="sheet-title" className={className}>
        {children}
      </h2>
    ),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <p data-slot="sheet-description" className={className}>
        {children}
      </p>
    ),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <div data-slot="sheet-body" className={className}>
        {children}
      </div>
    ),
    SheetFooter: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <footer data-slot="sheet-footer" className={className}>
        {children}
      </footer>
    ),
  };
});

const { Empty, PeekSheet } = await import('../src/components/ui.tsx');
const { Toaster, TOAST_EXIT_MS } = await import('../src/components/toaster.tsx');
const { TodoPriorityCheckbox } = await import('../src/components/todo-priority-checkbox.tsx');

function stubMatchMedia(reducedMotion: boolean) {
  (globalThis as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reducedMotion : true,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  });
}

function enableComputedStyleMotionProps() {
  (globalThis as unknown as { getComputedStyle: () => Record<string, unknown> }).getComputedStyle = () => ({
    overflowY: 'visible',
    direction: 'ltr',
    animationName: 'none',
    animationDuration: '0s',
    transitionDuration: '0s',
    getPropertyValue: () => '',
  });
}

describe('Wave 22 UI Craft & Motion Lifecycles', () => {
  const domHarness = createScopedDomHarness(() => {
    sheetLifecycle.openProps = [];
    sheetLifecycle.mounted = 0;
    sheetLifecycle.unmounted = 0;
    sheetLifecycle.finishExit = null;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
    for (const item of currentToasts()) dismissToast(item.id);
  });

  it('slides SegmentedControl active thumb on value changes without animating initial mount or cancelling mid-slide ResizeObserver', async () => {
    const body = domHarness.installScopedDom();
    const resizeCallbacks: Array<() => void> = [];
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    function Harness() {
      const [view, setView] = useState<'day' | 'week' | 'month'>('day');
      return (
        <SegmentedControl value={view} onValueChange={setView} aria-label="Granularity">
          <SegmentedControlItem value="day">Day</SegmentedControlItem>
          <SegmentedControlItem value="week">Week</SegmentedControlItem>
          <SegmentedControlItem value="month">Month</SegmentedControlItem>
        </SegmentedControl>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const indicator = container.querySelector('[data-slot="segmented-control-indicator"]');
    expect(indicator).not.toBeNull();
    expect(indicator?.style.translate).toBe('0px 0px');
    expect(indicator?.style.width).toBe('100px');
    expect(indicator?.className).not.toContain('motion-safe:transition-[translate,width,height]');

    const weekBtn = container.querySelector('[data-value="week"]');
    expect(weekBtn).not.toBeNull();
    if (weekBtn) {
      weekBtn.offsetLeft = 108;
      weekBtn.offsetWidth = 124;
    }

    await act(async () => {
      weekBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const moved = container.querySelector('[data-slot="segmented-control-indicator"]');
    expect(moved?.style.translate).toBe('108px 0px');
    expect(moved?.style.width).toBe('124px');
    expect(moved?.className).toContain('motion-safe:transition-[translate,width,height]');

    // Initial ResizeObserver notification on newly created observer must not strip the active transition when bounds are unchanged.
    await act(async () => {
      resizeCallbacks.at(-1)?.();
    });
    const afterObserver = container.querySelector('[data-slot="segmented-control-indicator"]');
    expect(afterObserver?.className).toContain('motion-safe:transition-[translate,width,height]');

    // Real geometry resize snaps cleanly without re-running a slide transition.
    if (weekBtn) weekBtn.offsetWidth = 140;
    await act(async () => {
      resizeCallbacks.at(-1)?.();
    });
    const afterResize = container.querySelector('[data-slot="segmented-control-indicator"]');
    expect(afterResize?.style.width).toBe('140px');
    expect(afterResize?.className).not.toContain('motion-safe:transition-[translate,width,height]');
  });

  it('toggles Collapsible aria-expanded and inert attribute smoothly in DOM', async () => {
    const body = domHarness.installScopedDom();
    enableComputedStyleMotionProps();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <Collapsible defaultOpen={false}>
          <CollapsibleTrigger>Toggle details</CollapsibleTrigger>
          <CollapsibleContent keepMounted>
            <button type="button">Nested control</button>
          </CollapsibleContent>
        </Collapsible>,
      );
    });

    const trigger = container.querySelector('[data-slot="collapsible-trigger"]');
    const content = container.querySelector('[data-slot="collapsible-content"]');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(content?.hasAttribute('inert')).toBe(true);
    expect(content?.hasAttribute('hidden')).toBe(true);

    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(content?.hasAttribute('inert')).toBe(false);
    expect(content?.hasAttribute('hidden')).toBe(false);

    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(content?.hasAttribute('inert')).toBe(true);
  });

  it('keeps PeekSheet mounted on close so Sheet plays exit transition and stays lazy while closed at rest', async () => {
    const body = domHarness.installScopedDom();
    stubMatchMedia(false);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let bodyMounts = 0;
    function LazyBody() {
      useLayoutEffect(() => {
        bodyMounts += 1;
      }, []);
      return <p data-testid="peek-body-probe">Loaded detail</p>;
    }

    const renderPeek = async (open: boolean) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <PeekSheet open={open} onClose={() => undefined} peekId="doc-9" title="Chi tiết">
              <LazyBody />
            </PeekSheet>
          </IntlProvider>,
        );
      });
    };

    // Closed at rest: Sheet mounts with open={false}, but body children do NOT mount.
    await renderPeek(false);
    expect(sheetLifecycle.mounted).toBe(1);
    expect(sheetLifecycle.openProps).toEqual([false]);
    expect(bodyMounts).toBe(0);
    expect(container.querySelector('[data-testid="peek-body-probe"]')).toBeNull();

    // Opening mounts the body inside the same Sheet instance.
    await renderPeek(true);
    expect(bodyMounts).toBe(1);
    expect(sheetLifecycle.unmounted).toBe(0);
    expect(container.querySelector('[data-slot="sheet-content"]')?.hasAttribute('data-open')).toBe(true);
    expect(container.querySelector('[data-testid="peek-body-probe"]')).not.toBeNull();

    // Closing keeps Sheet mounted with open={false} and retains SheetContent in ending state until transition completes.
    await renderPeek(false);
    expect(sheetLifecycle.mounted).toBe(1);
    expect(sheetLifecycle.unmounted).toBe(0);
    expect(sheetLifecycle.openProps.at(-1)).toBe(false);
    expect(container.querySelector('[data-slot="sheet-content"]')?.hasAttribute('data-ending-style')).toBe(true);

    await act(async () => {
      sheetLifecycle.finishExit?.();
    });
    expect(container.querySelector('[data-slot="sheet-content"]')).toBeNull();
  });

  it('plays 180ms closing state in Toaster on dismiss and removes immediately under prefers-reduced-motion', async () => {
    const body = domHarness.installScopedDom();
    stubMatchMedia(false);
    vi.useFakeTimers();

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const id1 = toast('Đã lưu');
    const id2 = toast('Đã gửi hóa đơn', 'success', { action: { label: 'Hoàn tác', run: () => undefined } });

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <Toaster />
        </IntlProvider>,
      );
    });

    expect(container.querySelectorAll('[data-toast]')).toHaveLength(2);

    // Dismissing toast 2 moves it into 180ms closing state instead of dropping instantaneously.
    await act(async () => {
      dismissToast(id2);
    });

    const liveAfterDismiss = container.querySelectorAll('[data-toast]');
    expect(liveAfterDismiss).toHaveLength(1);
    expect(liveAfterDismiss[0]?.getAttribute('data-toast')).toBe(String(id1));

    const closingNode = container.querySelector(`[data-toast-closing="${id2}"]`);
    expect(closingNode).not.toBeNull();
    expect(closingNode?.hasAttribute('data-closing')).toBe(true);
    expect(closingNode?.hasAttribute('data-toast')).toBe(false);
    expect(closingNode?.getAttribute('aria-hidden')).toBe('true');
    expect(closingNode?.className).toContain('pointer-events-none');
    expect(closingNode?.className).toContain('motion-safe:animate-out');
    for (const btn of closingNode?.querySelectorAll('button') ?? []) {
      expect(btn.disabled).toBe(true);
      expect(btn.tabIndex).toBe(-1);
    }

    // Halfway through exit (< 180ms), still mounted; at 180ms, removed cleanly.
    await act(async () => {
      vi.advanceTimersByTime(TOAST_EXIT_MS - 40);
    });
    expect(container.querySelector(`[data-toast-closing="${id2}"]`)).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    expect(container.querySelector(`[data-toast-closing="${id2}"]`)).toBeNull();

    // Under prefers-reduced-motion: reduce, dismissal removes immediately with zero exit delay.
    stubMatchMedia(true);
    let id3 = 0;
    await act(async () => {
      id3 = toast('Đã cập nhật');
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <Toaster />
        </IntlProvider>,
      );
    });
    expect(container.querySelectorAll('[data-toast]')).toHaveLength(2);

    await act(async () => {
      dismissToast(id3);
    });
    expect(container.querySelector(`[data-toast-closing="${id3}"]`)).toBeNull();
    expect(container.querySelectorAll('[data-closing]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-toast]')).toHaveLength(1);
  });

  it('renders TodoPriorityCheckbox with stroke-draw and spring pop classes across states', () => {
    const unchecked = renderToStaticMarkup(
      <TodoPriorityCheckbox priority={1} checked={false} ariaLabel="P1 task" onCheckedChange={() => undefined} />,
    );
    expect(unchecked).toContain('size-11');
    expect(unchecked).toContain('stroke-dasharray:24');
    expect(unchecked).toContain('stroke-dashoffset:24');
    expect(unchecked).toContain('motion-reduce:transition-none');
    expect(unchecked).not.toContain('ludy-check-pop');

    const checked = renderToStaticMarkup(
      <TodoPriorityCheckbox priority={1} checked ariaLabel="P1 task" onCheckedChange={() => undefined} />,
    );
    expect(checked).toContain('ludy-check-pop');
    expect(checked).toContain('stroke-dashoffset:0');
    expect(checked).toContain('group-active/chk:scale-90');
  });

  it('refines Empty surface without dashed box and supports optional icon while keeping backwards compatibility', () => {
    const plain = renderToStaticMarkup(
      <Empty title="Chưa có giao dịch" hint="Tạo phiếu thu hoặc chi đầu tiên" />,
    );
    expect(plain).not.toContain('border-dashed');
    expect(plain).toContain('border-border/60');
    expect(plain).toContain('bg-muted/25');
    expect(plain).not.toContain('data-slot="empty-icon"');

    const withIcon = renderToStaticMarkup(
      <Empty
        title="Chưa có dữ liệu"
        icon={<svg data-testid="custom-empty-svg" viewBox="0 0 16 16" />}
        action={<button type="button">Tạo mới</button>}
        compact
      />,
    );
    expect(withIcon).toContain('data-slot="empty-icon"');
    expect(withIcon).toContain('data-variant="icon"');
    expect(withIcon).toContain('data-testid="custom-empty-svg"');
    expect(withIcon).toContain('px-4 py-6');
  });
});
