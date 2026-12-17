// SPDX-License-Identifier: AGPL-3.0-only
// DocumentRequestDrawer UI tests (#9562, #9597): verify only the working 'zalo_copy' channel is offered
// (broken 'email' and dead 'link' stub channels removed until backed by real flows) and mobile touch targets meet 44 px.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BankLine } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = new Proxy({}, { get: () => new Proxy({}, { get: () => () => Promise.resolve({ id: '00000000-0000-4000-8000-000000000001' }) }) });
  return { orpc: node([]), client, queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div data-testid="sheet">{children}</div> : null),
  SheetContent: ({ children }: { children: ReactNode }) => <div data-testid="sheet-content">{children}</div>,
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => <p id={id}>{children}</p>,
}));

const { DocumentRequestDrawer } = await import('../src/components/document-request-drawer.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const sampleLines: BankLine[] = [
  {
    id: '00000000-0000-4000-8000-0000000000a1',
    date: '2026-11-05',
    description: 'Thanh toan nha cung cap A',
    amount: '-15000000',
    balance: null,
    reference: 'FT26309',
    ambiguous: false,
    importId: '00000000-0000-4000-8000-0000000000b1',
    state: { status: 'open' },
  },
];

function renderDrawer(locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <DocumentRequestDrawer
          bankLines={sampleLines}
          legalEntityId="00000000-0000-4000-8000-0000000000e1"
          open={true}
          onOpenChange={() => {}}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('DocumentRequestDrawer (#9562, #9597)', () => {
  it('offers only the working zalo_copy channel and omits broken email and dead link stub channels', () => {
    const html = renderDrawer('vi');
    expect(html).toContain('value="zalo_copy"');
    expect(html).toContain('Copy gửi Zalo/Chat');
    expect(html).not.toContain('value="email"');
    expect(html).not.toContain('id="req-email"');
    expect(html).not.toContain('value="link"');
    expect(html).not.toContain('Tạo Link');
    expect(html).toContain('min-h-11');
  });

  it('renders localized labels in English without offering email or link', () => {
    const html = renderDrawer('en');
    expect(html).toContain('Copy for Zalo/Chat');
    expect(html).not.toContain('Send email');
    expect(html).not.toContain('value="email"');
    expect(html).not.toContain('Create link');
    expect(html).not.toContain('value="link"');
  });
});
