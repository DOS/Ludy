// SPDX-License-Identifier: AGPL-3.0-only
// DocumentRequestDrawer UI tests (#9562, #9597, #9726): verify 'zalo_copy' and 'link' channels are offered
// (broken 'email' remains omitted), copy-once upload link banner embeds /-/doc-upload#<token> in Zalo message,
// and mobile touch targets meet 44 px.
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

const sheetState = vi.hoisted(() => ({
  lastContentProps: null as null | { id?: string | undefined; finalFocus?: unknown },
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div data-testid="sheet">{children}</div> : null),
  SheetContent: ({
    id,
    finalFocus,
    children,
  }: {
    id?: string | undefined;
    finalFocus?: unknown;
    children: ReactNode;
  }) => {
    sheetState.lastContentProps = { id, finalFocus };
    return (
      <div id={id} data-testid="sheet-content">
        {children}
      </div>
    );
  },
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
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

function renderDrawer(
  locale: 'vi' | 'en' = 'vi',
  lines: readonly BankLine[] = sampleLines,
  initialCreatedLink?: { url: string; expiresAt: string | null } | null,
): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <DocumentRequestDrawer
          bankLines={lines}
          legalEntityId="00000000-0000-4000-8000-0000000000e1"
          open={true}
          onOpenChange={() => {}}
          initialCreatedLink={initialCreatedLink}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('DocumentRequestDrawer (#9562, #9597, #9726)', () => {
  it('offers zalo_copy and link channels, omits broken email channel, uses SheetBody/SheetFooter, and meets 44 px touch targets', () => {
    const html = renderDrawer('vi');
    expect(html).toContain('value="zalo_copy"');
    expect(html).toContain('Sao chép gửi Zalo/Chat');
    expect(html).toContain('value="link"');
    expect(html).toContain('Tạo liên kết gửi chứng từ');
    expect(html).toContain('Tạo kèm liên kết gửi chứng từ (không cần đăng nhập)');
    expect(html).not.toContain('value="email"');
    expect(html).not.toContain('id="req-email"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-slot="sheet-body"');
    expect(html).toContain('data-slot="sheet-footer"');
    expect(html).toContain('flex-wrap');
    expect(html).toContain('break-words');
  });

  it('renders localized labels and preview message in English without hardcoded Vietnamese', () => {
    const fourLines: BankLine[] = [
      ...sampleLines,
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a2', description: 'Line 2' },
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a3', description: 'Line 3' },
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a4', description: 'Line 4' },
    ];
    const html = renderDrawer('en', fourLines);
    expect(html).toContain('Copy for Zalo/Chat');
    expect(html).toContain('Create upload link');
    expect(html).toContain('Document request:');
    expect(html).toContain('Transactions requiring documents:');
    expect(html).toContain('... and 1 more lines');
    expect(html).not.toContain('Yêu cầu bổ sung chứng từ:');
    expect(html).not.toContain('Các giao dịch cần bổ sung:');
    expect(html).not.toContain('dòng khác');
    expect(html).not.toContain('Send email');
    expect(html).not.toContain('value="email"');
  });

  it('renders localized Vietnamese preview message with overflow count', () => {
    const fourLines: BankLine[] = [
      ...sampleLines,
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a2', description: 'Line 2' },
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a3', description: 'Line 3' },
      { ...sampleLines[0]!, id: '00000000-0000-4000-8000-0000000000a4', description: 'Line 4' },
    ];
    const html = renderDrawer('vi', fourLines);
    expect(html).toContain('Yêu cầu bổ sung chứng từ:');
    expect(html).toContain('Các giao dịch cần bổ sung:');
    expect(html).toContain('... và 1 dòng khác');
  });

  it('renders the copy-once upload link banner inside SheetBody/SheetFooter with scoped role="status" and embeds the /-/doc-upload#<token> link in Zalo preview', () => {
    const token = 'a'.repeat(43);
    const url = `https://app.ludy.vn/-/doc-upload#${token}`;
    const htmlVi = renderDrawer('vi', sampleLines, { url, expiresAt: '2026-12-25T10:00:00.000Z' });
    expect(htmlVi).toContain('data-slot="sheet-body"');
    expect(htmlVi).toContain('data-slot="sheet-footer"');
    expect(htmlVi).toContain('data-testid="doc-request-created-link-banner"');
    expect(htmlVi).not.toMatch(/data-testid="doc-request-created-link-banner"[^>]*role="status"/);
    expect(htmlVi).toMatch(/<p[^>]*role="status"[^>]*>Liên kết gửi chứng từ đã sẵn sàng<\/p>/);
    expect(htmlVi).toContain('flex-wrap');
    expect(htmlVi).toContain('break-words');
    expect(htmlVi).toContain(url);
    expect(htmlVi).toContain('chỉ hiển thị một lần');
    expect(htmlVi).toContain('Sao chép liên kết');
    expect(htmlVi).toContain('Sao chép tin nhắn kèm liên kết');
    expect(htmlVi).toContain(`Gửi chứng từ trực tiếp (không cần đăng nhập): ${url}`);

    const htmlEn = renderDrawer('en', sampleLines, { url, expiresAt: '2026-12-25T10:00:00.000Z' });
    expect(htmlEn).toContain('Upload link is ready');
    expect(htmlEn).toContain('shown once for security');
    expect(htmlEn).toContain(`Upload documents directly (no login required): ${url}`);
  });

  it('prefills recipient name and missing-document note when initialRecipientName and initialNote are supplied (#11095)', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <DocumentRequestDrawer
            bankLines={sampleLines}
            legalEntityId="00000000-0000-4000-8000-0000000000e1"
            open={true}
            onOpenChange={() => {}}
            initialRecipientName="Công ty TNHH Minh Anh"
            initialNote="Bổ sung hợp đồng dịch vụ và biên bản nghiệm thu."
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('value="Công ty TNHH Minh Anh"');
    expect(html).toContain('Bổ sung hợp đồng dịch vụ và biên bản nghiệm thu.');
  });

  it('forwards optional drawerId and finalFocus props to SheetContent (#11233)', () => {
    setActiveLocale('vi');
    sheetState.lastContentProps = null;
    const focusTargetRef = { current: null };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <DocumentRequestDrawer
            bankLines={sampleLines}
            legalEntityId="00000000-0000-4000-8000-0000000000e1"
            open={true}
            drawerId="cit-doc-req-drawer-test"
            finalFocus={focusTargetRef}
            onOpenChange={() => {}}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('id="cit-doc-req-drawer-test"');
    const captured = sheetState.lastContentProps as {
      id?: string | undefined;
      finalFocus?: unknown;
    } | null;
    expect(captured?.id).toBe('cit-doc-req-drawer-test');
    expect(captured?.finalFocus).toBe(focusTargetRef);
  });
});
