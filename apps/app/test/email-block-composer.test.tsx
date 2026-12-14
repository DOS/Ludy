// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  type EmailBlock,
  type EmailStarterTemplate,
  type EmailStarterTemplateList,
  type EmailTemplateList,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => (client.onQuery ? client.onQuery(path, options?.input) : Promise.reject(new Error('not fetched'))),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: { onSuccess?: (data: unknown) => void }) => ({
            ...options,
            mutationFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: (url: string) => url.startsWith('https://usercontent.example.com/api/email/preview'),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      (open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children)),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      side: _side,
      showCloseButton: _showCloseButton,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      [k: string]: unknown;
    }) => createElement('div', rest, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  EmailBlockComposer,
  EmailSafeBlockPreview,
  MAX_COMPOSER_BLOCKS,
  duplicateEmailBlock,
  insertMergeToken,
  makeDefaultEmailBlock,
  moveEmailBlock,
  removeEmailBlock,
} = await import('../src/components/email-block-composer.tsx');
const { EmailTemplatesPanel } = await import('../src/components/email-templates-panel.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const SAMPLE_STARTERS: EmailStarterTemplate[] = [
  {
    id: 'product_launch',
    category: 'launch',
    locale: 'vi',
    name: 'Ra mắt sản phẩm mới',
    description: 'Giới thiệu sản phẩm mới kèm 2 điểm nổi bật.',
    subject: '[QC] Ra mắt sản phẩm mới từ {{org_name}}',
    preheader: 'Khám phá sản phẩm mới cùng {{org_name}}.',
    blocks: [
      { type: 'heading', level: 1, text: 'Chào đón sản phẩm mới' },
      { type: 'text', text: 'Xin chào {{recipient_name}}' },
    ],
    allowedFields: [...EMAIL_CAMPAIGN_MERGE_FIELDS],
  },
  {
    id: 'seasonal_promo',
    category: 'promo',
    locale: 'vi',
    name: 'Khuyến mãi theo mùa',
    description: 'Chương trình ưu đãi theo mùa.',
    subject: '[QC] Ưu đãi đặc biệt cho {{recipient_name}}',
    preheader: 'Nhận ưu đãi trước cuối tháng.',
    blocks: [
      { type: 'heading', level: 1, text: 'Ưu đãi mùa lễ hội' },
      {
        type: 'promo',
        badge: 'Ưu đãi giới hạn',
        title: 'Giảm [20%] hôm nay',
        body: 'Áp dụng cho khách hàng {{org_name}}.',
        buttonLabel: 'Nhận ưu đãi',
        buttonUrl: 'https://ludy.vn',
      },
    ],
    allowedFields: [...EMAIL_CAMPAIGN_MERGE_FIELDS],
  },
];

describe('EmailBlockComposer helpers (#8768)', () => {
  it('reorders, duplicates, and removes blocks safely with immutability', () => {
    const blocks: EmailBlock[] = [
      { type: 'heading', level: 1, text: 'First' },
      { type: 'text', text: 'Second' },
      { type: 'divider' },
    ];

    const moved = moveEmailBlock(blocks, 0, 2);
    expect(moved.map((b) => b.type)).toEqual(['text', 'divider', 'heading']);
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'text', 'divider']);

    const duplicated = duplicateEmailBlock(blocks, 1);
    expect(duplicated).toHaveLength(4);
    expect(duplicated[1]).toEqual(duplicated[2]);
    if (duplicated[2]?.type === 'text') duplicated[2].text = 'Changed';
    expect(duplicated[1]?.type === 'text' ? duplicated[1].text : '').toBe('Second');

    const removed = removeEmailBlock(blocks, 1);
    expect(removed.map((b) => b.type)).toEqual(['heading', 'divider']);

    const single: EmailBlock[] = [{ type: 'text', text: 'Only one' }];
    expect(removeEmailBlock(single, 0)).toEqual(single);

    const maxBlocks: EmailBlock[] = Array.from({ length: MAX_COMPOSER_BLOCKS }, () => ({ type: 'divider' }));
    expect(duplicateEmailBlock(maxBlocks, 0)).toHaveLength(MAX_COMPOSER_BLOCKS);
  });

  it('inserts merge tokens cleanly at selection or end of text', () => {
    expect(insertMergeToken('', 'recipient_name')).toBe('{{recipient_name}}');
    expect(insertMergeToken('Xin chào', 'recipient_name')).toBe('Xin chào {{recipient_name}}');
    expect(insertMergeToken('Xin chào ', 'recipient_name')).toBe('Xin chào {{recipient_name}}');
    expect(insertMergeToken('Chào  từ Ludy', 'recipient_name', 5, 5)).toBe('Chào {{recipient_name}} từ Ludy');
  });

  it('creates valid localized defaults for every block type', () => {
    for (const type of ['heading', 'text', 'button', 'image', 'divider', 'columns', 'promo', 'footer'] as const) {
      const viBlock = makeDefaultEmailBlock(type, 'vi');
      const enBlock = makeDefaultEmailBlock(type, 'en');
      expect(viBlock.type).toBe(type);
      expect(enBlock.type).toBe(type);
    }
  });
});

describe('EmailBlockComposer & Starter Gallery UI (#8768)', () => {
  it('renders split-pane composer with toolbar, merge-field chips, drag handles, and sandboxed iframe without srcdoc', () => {
    const blocks: EmailBlock[] = [
      { type: 'heading', level: 1, text: 'Xin chào {{recipient_name}}' },
      { type: 'text', text: 'Bản tin từ {{org_name}}.' },
    ];

    const campaignHtml = renderWithIntl(
      'vi',
      <EmailBlockComposer
        kind="campaign"
        locale="vi"
        subject="[QC] Bản tin {{org_name}}"
        preheader="Cập nhật mới"
        blocks={blocks}
        allowedFields={EMAIL_CAMPAIGN_MERGE_FIELDS}
        onSubjectChange={() => undefined}
        onPreheaderChange={() => undefined}
        onBlocksChange={() => undefined}
        sandboxedPreviewUrl="https://usercontent.example.com/api/email/preview?ticket=t1"
        hasUnsavedChanges={false}
        onRefreshSandboxedPreview={() => undefined}
      />,
    );

    expect(campaignHtml).toContain('email-block-composer');
    expect(campaignHtml).toContain('email-merge-field-chips');
    expect(campaignHtml).toContain('{{recipient_name}}');
    expect(campaignHtml).toContain('add-block-promo');
    expect(campaignHtml).toContain('drag-handle-0');
    expect(campaignHtml).toContain('preview-viewport-desktop');
    expect(campaignHtml).toContain('preview-viewport-mobile');
    expect(campaignHtml).toContain('sandbox=""');
    expect(campaignHtml).toContain('https://usercontent.example.com/api/email/preview?ticket=t1');
    expect(campaignHtml).not.toContain('srcdoc');

    // Transactional mode hides promo block button and rejects untrusted preview URLs.
    const txHtml = renderWithIntl(
      'en',
      <EmailBlockComposer
        kind="transactional"
        locale="en"
        subject="Invite to {{org_name}}"
        preheader=""
        blocks={blocks}
        allowedFields={['org_name', 'brand_name']}
        onSubjectChange={() => undefined}
        onPreheaderChange={() => undefined}
        onBlocksChange={() => undefined}
        sandboxedPreviewUrl="https://evil.example/api/email/preview?ticket=bad"
        hasUnsavedChanges={false}
      />,
    );
    expect(txHtml).not.toContain('add-block-promo');
    expect(txHtml).not.toContain('evil.example');
    expect(txHtml).toContain('email-live-preview-pane');
  });

  it('hides remote images in live preview when aiDrafted is true', () => {
    const html = renderWithIntl(
      'en',
      <EmailSafeBlockPreview
        kind="campaign"
        locale="en"
        subject="[QC] News"
        preheader=""
        blocks={[{ type: 'image', url: 'https://tracker.example/pixel.png', alt: 'Promo Banner' }]}
        viewport="mobile"
        aiDrafted={true}
      />,
    );
    expect(html).toContain('data-viewport="mobile"');
    expect(html).toContain('Remote image hidden in preview (Promo Banner)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('tracker.example');
  });

  it('supports interactive block add, reorder, duplicate, merge-field insert, and mobile toggle', async () => {
    const domHarness = createScopedDomHarness();
    try {
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let currentSubject = '[QC] Bản tin';
      let currentBlocks: EmailBlock[] = [
        { type: 'heading', level: 1, text: 'Tiêu đề 1' },
        { type: 'text', text: 'Đoạn văn 2' },
      ];

      const renderComposer = async () => {
        setActiveLocale('vi');
        await act(async () => {
          root.render(
            <I18nProvider>
              <QueryClientProvider client={client.current}>
                <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                  <EmailBlockComposer
                    kind="campaign"
                    locale="vi"
                    subject={currentSubject}
                    preheader=""
                    blocks={currentBlocks}
                    allowedFields={EMAIL_CAMPAIGN_MERGE_FIELDS}
                    onSubjectChange={(next) => {
                      currentSubject = next;
                    }}
                    onPreheaderChange={() => undefined}
                    onBlocksChange={(next) => {
                      currentBlocks = next;
                    }}
                  />
                </IntlProvider>
              </QueryClientProvider>
            </I18nProvider>,
          );
          await Promise.resolve();
        });
      };

      await renderComposer();

      // Click merge-field chip inserts {{recipient_name}} into default active target (subject).
      const recipientChip = container.querySelector('[data-testid="merge-chip-recipient_name"]')!;
      expect(recipientChip).not.toBeNull();
      await act(async () => {
        recipientChip.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(currentSubject).toBe('[QC] Bản tin {{recipient_name}}');

      // Click add-block-button appends a button block.
      const addButton = container.querySelector('[data-testid="add-block-button"]')!;
      expect(addButton).not.toBeNull();
      await act(async () => {
        addButton.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(currentBlocks.map((b) => b.type)).toEqual(['heading', 'text', 'button']);

      await renderComposer();

      // Toggle mobile preview viewport.
      const mobileBtn = container.querySelector('[data-testid="preview-viewport-mobile"]')!;
      expect(mobileBtn).not.toBeNull();
      await act(async () => {
        mobileBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      const previewPane = container.querySelector('[data-testid="email-live-preview-pane"]')!;
      expect(previewPane.getAttribute('data-viewport')).toBe('mobile');
      expect(mobileBtn.getAttribute('aria-checked')).toBe('true');
    } finally {
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('renders starter template gallery with category filters and 1-click Use starter opening composer', async () => {
    const emptyTemplates: EmailTemplateList = { templates: [], builtins: [] };
    const starterList: EmailStarterTemplateList = { starters: SAMPLE_STARTERS };
    client.current.setQueryData(['email', 'templates'], emptyTemplates);
    client.current.setQueryData(['email', 'templateStarters', { locale: 'vi' }], starterList);

    const html = renderWithIntl('vi', <EmailTemplatesPanel />);
    expect(html).toContain('email-starter-gallery');
    expect(html).toContain('Ra mắt sản phẩm mới');
    expect(html).toContain('Khuyến mãi theo mùa');
    expect(html).toContain('Dùng mẫu này');
    expect(html).not.toContain('srcdoc');

    const domHarness = createScopedDomHarness();
    try {
      client.onQuery = async (path) => {
        if (path[1] === 'templates') return emptyTemplates;
        if (path[1] === 'templateStarters') return starterList;
        return {};
      };
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <EmailTemplatesPanel />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      expect(container.querySelectorAll('[data-testid="email-starter-card"]')).toHaveLength(2);

      // Filter by promo category.
      const promoFilter = container.querySelector('[data-testid="starter-category-promo"]')!;
      expect(promoFilter).not.toBeNull();
      await act(async () => {
        promoFilter.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      const filteredCards = container.querySelectorAll('[data-testid="email-starter-card"]');
      expect(filteredCards).toHaveLength(1);
      expect(filteredCards[0]?.getAttribute('data-starter-id')).toBe('seasonal_promo');

      // 1-click "Dùng mẫu này" opens the visual block composer pre-filled with the starter.
      const useBtn = container.querySelector('[data-testid="use-starter-seasonal_promo"]')!;
      expect(useBtn).not.toBeNull();
      await act(async () => {
        useBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      const openedComposer = container.querySelector('[data-testid="email-block-composer"]');
      expect(openedComposer).not.toBeNull();
      expect(container.textContent).toContain('Ưu đãi mùa lễ hội');
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });
});
