// SPDX-License-Identifier: AGPL-3.0-only
// The contact-name placeholder of a saved reply in the reply box (#3102): which name `{tên}` is filled with, what a picked saved reply or a draft puts in the
// box, and the InfoPopover hint in SavedRepliesManager (#9224) that tells a person the placeholder exists, in both languages.
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: { conversations: { savedReplies: { queryOptions: () => ({ queryKey: ['saved'], queryFn: () => Promise.resolve({ replies: [] }) }), key: () => ['saved'] }, key: () => ['conversations'] } },
  queryClient: { invalidateQueries: () => undefined },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { replies: [] }, isError: false }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, reset: () => undefined }),
}));
vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

const bootstrapHarness = createScopedDomHarness();
const bootstrapBody = bootstrapHarness.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { contactNameOf, replyTextFor, SavedRepliesManager } = await import('../src/components/conversation-drafts.tsx');
void bootstrapBody;
await bootstrapHarness.teardownScopedDom();

const detailOf = (contact: { partyName: string | null; displayName: string | null }): ConversationDetail =>
  ({ conversation: { contact: { identityId: null, idTail: 'ab12', partyId: null, ...contact } } }) as unknown as ConversationDetail;

describe('contactNameOf', () => {
  it('takes the linked contact first, then the name the platform gave, and no name when there is neither', () => {
    expect(contactNameOf({ partyName: 'Chị Mai Hương', displayName: 'mai.huong.99' })).toBe('Chị Mai Hương');
    expect(contactNameOf({ partyName: null, displayName: 'Lan Anh' })).toBe('Lan Anh');
    expect(contactNameOf({ partyName: '  ', displayName: ' Lan Anh ' })).toBe('Lan Anh');
    expect(contactNameOf({ partyName: null, displayName: null })).toBeNull();
    expect(contactNameOf({ partyName: '', displayName: '   ' })).toBeNull();
  });
});

describe('replyTextFor', () => {
  it('shows the contact name in the box when a saved reply with the placeholder is picked', () => {
    expect(replyTextFor('Chào {tên}, shop còn hàng ạ.', detailOf({ partyName: 'Chị Mai Hương', displayName: null }))).toBe('Chào Chị Mai Hương, shop còn hàng ạ.');
    expect(replyTextFor('Chào {tên}, shop còn hàng ạ.', detailOf({ partyName: null, displayName: 'Lan' }))).toBe('Chào Lan, shop còn hàng ạ.');
  });

  it('leaves no brace when the thread has no name', () => {
    const out = replyTextFor('Chào {tên}, shop còn hàng ạ.', detailOf({ partyName: null, displayName: null }));
    expect(out).toBe('Chào, shop còn hàng ạ.');
    expect(out).not.toMatch(/[{}]/u);
  });

  it('fills the placeholder a draft kept, and changes nothing in a text that has none', () => {
    expect(replyTextFor('Dạ {tên} ơi, shop có ạ.', detailOf({ partyName: 'Linh', displayName: null }))).toBe('Dạ Linh ơi, shop có ạ.');
    expect(replyTextFor('Dạ shop có ạ.', detailOf({ partyName: 'Linh', displayName: null }))).toBe('Dạ shop có ạ.');
  });
});

describe('the saved replies screen', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const renderStatic = (locale: 'en' | 'vi') =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <SavedRepliesManager canWrite />
      </IntlProvider>,
    );

  const openInfoPopover = async (locale: 'en' | 'vi') => {
    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <SavedRepliesManager canWrite />
        </IntlProvider>,
      );
    });
    expect(container.querySelector('[data-testid="saved-reply-name-hint"]')).toBeNull();
    const trigger = container.querySelector('[data-slot="info-popover-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    return container.textContent;
  };

  it('folds placeholder hints into InfoPopover and reveals {tên} guidance in both languages on click', async () => {
    const ssrVi = renderStatic('vi');
    expect(ssrVi).toContain('data-slot="info-popover-trigger"');
    expect(ssrVi).not.toContain('saved-reply-name-hint');

    const openedVi = await openInfoPopover('vi');
    expect(openedVi).toContain('Gõ {tên} trong nội dung để điền tên liên hệ của khách');

    await domHarness.teardownScopedDom();
    const openedEn = await openInfoPopover('en');
    expect(openedEn).toContain("Type {tên} in the text to fill in the customer's contact name");
  });
});
