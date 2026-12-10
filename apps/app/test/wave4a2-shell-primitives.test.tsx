// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 4A-2 shell primitives: optimistic sidebar click guard, MoneyText, CodeText, and wide PeekSheet (#7905).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: {},
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  takeOrgLeftNotice: () => null,
}));

vi.mock('../src/lib/media.ts', () => ({
  SM_UP: '(min-width: 640px)',
  useMediaQuery: () => true,
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div data-mock="sheet">{children}</div>,
  SheetContent: ({
    children,
    className,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children: ReactNode;
    className?: string;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div data-mock="sheet-content" className={className} {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetClose: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));

const { PENDING_NAV_RESET_MS, isPlainLeftClick, resolveOptimisticPath } = await import('../src/components/app-nav.tsx');
const { activeProjectIdFromPath } = await import('../src/lib/project-nav-prefs.ts');
const { CodeText, MoneyText, PeekSheet } = await import('../src/components/ui.tsx');

describe('optimistic sidebar highlight helpers (#7905)', () => {
  const baseEvent = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };

  it('accepts only plain primary-button left clicks', () => {
    expect(isPlainLeftClick(baseEvent)).toBe(true);
    expect(isPlainLeftClick({ ...baseEvent, metaKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, ctrlKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, shiftKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, altKey: true })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, button: 1 })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, button: 2 })).toBe(false);
    expect(isPlainLeftClick({ ...baseEvent, defaultPrevented: true })).toBe(false);
  });

  it('prefers pendingPath when set and falls back to pathname when cleared', () => {
    expect(resolveOptimisticPath('/o/acme/overview', '/o/acme/inbox')).toBe('/o/acme/inbox');
    expect(resolveOptimisticPath('/o/acme/inbox', null)).toBe('/o/acme/inbox');
    expect(PENDING_NAV_RESET_MS).toBeGreaterThan(0);
  });

  it('derives optimistic active project id when switching between sibling projects', () => {
    const optimisticPath = resolveOptimisticPath('/o/acme/projects/proj-a', '/o/acme/projects/proj-b');
    expect(activeProjectIdFromPath(optimisticPath)).toBe('proj-b');
    expect(activeProjectIdFromPath(resolveOptimisticPath('/o/acme/projects/proj-a', null))).toBe('proj-a');
  });
});

describe('MoneyText, CodeText, and PeekSheet size (#7905)', () => {
  it('renders MoneyText with font-sans, tabular-nums, and whitespace-nowrap', () => {
    const html = renderToStaticMarkup(<MoneyText className="text-right">1.980.000 ₫</MoneyText>);
    expect(html).toContain('data-slot="money-text"');
    expect(html).toContain('font-sans');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('text-right');
    expect(html).toContain('1.980.000 ₫');
  });

  it('renders CodeText with font-mono and tabular-nums', () => {
    const html = renderToStaticMarkup(<CodeText>0312345678</CodeText>);
    expect(html).toContain('data-slot="code-text"');
    expect(html).toContain('font-mono');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('0312345678');
  });

  it('renders PeekSheet with default sm:max-w-lg and wide sm:max-w-2xl lg:max-w-3xl', () => {
    const defaultHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PeekSheet open onClose={() => undefined} peekId="doc-1" title="Hóa đơn">
          <div>Nội dung</div>
        </PeekSheet>
      </IntlProvider>,
    );
    expect(defaultHtml).toContain('data-size="default"');
    expect(defaultHtml).toContain('sm:max-w-lg');
    expect(defaultHtml).not.toContain('lg:max-w-3xl');

    const wideHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PeekSheet open onClose={() => undefined} peekId="doc-2" title="Hóa đơn chi tiết" size="wide">
          <div>Nội dung chi tiết</div>
        </PeekSheet>
      </IntlProvider>,
    );
    expect(wideHtml).toContain('data-size="wide"');
    expect(wideHtml).toContain('sm:max-w-2xl');
    expect(wideHtml).toContain('lg:max-w-3xl');
  });
});
