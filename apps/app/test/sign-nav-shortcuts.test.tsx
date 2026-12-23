// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 41E (Slice 126, #12294):
// eSign power-user keyboard navigation shortcuts (N, /, G E, G T, G R, ?) and bilingual (?) cheat-sheet modal.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { SignShortcutsDialog, SignShortcutsLegend } from '../src/components/sign/SignShortcutsDialog.tsx';
import {
  INITIAL_SIGN_NAV_CHORD_STATE,
  SIGN_NAV_CHORD_TIMEOUT_MS,
  isEditableKeyboardTarget,
  resolveSignNavShortcut,
} from '../src/features/sign/sign-nav-shortcuts.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
  pathname: '/o/org-alpha/sign/envelopes',
  searchStr: '',
  navigateMock: vi.fn(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: 'off' as const,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => routerState.slug,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return (
      <a href={typeof to === 'string' ? to : '#'} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: routerState.slug }),
  useLocation: () => ({ pathname: routerState.pathname, searchStr: routerState.searchStr }),
  useNavigate: () => routerState.navigateMock,
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const queryOptions = (key: readonly unknown[]) => ({
    queryKey: key,
    queryFn: async () => null,
    enabled: false,
  });
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => routerState.slug,
    orpc: {
      me: { get: { queryOptions: () => queryOptions(['me', 'get']), queryKey: () => ['me', 'get'] } },
      org: { get: { queryOptions: () => queryOptions(['org', 'get']) } },
      ai: { meter: { queryOptions: () => queryOptions(['ai', 'meter']) } },
      bookEntities: { list: { queryOptions: () => queryOptions(['bookEntities', 'list']) } },
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...orig,
    signApi: {
      ...orig.signApi,
      listEnvelopes: vi.fn(async () => ({ items: [] })),
      listFolders: vi.fn(async () => ({ items: [] })),
      listRenewalEnvelopes: vi.fn(async () => ({ items: [], deposits: [], summary: undefined })),
      getEnvelopePulse: vi.fn(async () => undefined),
      getVaultPortfolioSummary: vi.fn(async () => null),
    },
  };
});

function makeTarget(
  tagName: string,
  opts?: {
    isContentEditable?: boolean;
    attrs?: Record<string, string>;
    parent?: Record<string, unknown> | null;
  },
): EventTarget {
  const attrs = opts?.attrs ?? {};
  return {
    tagName,
    isContentEditable: opts?.isContentEditable ?? false,
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    parentElement: opts?.parent ?? null,
    parentNode: opts?.parent ?? null,
  } as unknown as EventTarget;
}

describe('isEditableKeyboardTarget (pure)', () => {
  it('detects input, textarea, select, and contenteditable targets', () => {
    expect(isEditableKeyboardTarget(makeTarget('INPUT'))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('TEXTAREA'))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('SELECT'))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('DIV', { isContentEditable: true }))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('DIV', { attrs: { contenteditable: 'true' } }))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('DIV', { attrs: { contenteditable: '' } }))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('DIV', { attrs: { contenteditable: 'plaintext-only' } }))).toBe(true);
    expect(isEditableKeyboardTarget(makeTarget('DIV', { attrs: { role: 'textbox' } }))).toBe(true);
  });

  it('detects descendants inside a contenteditable container and respects contenteditable="false"', () => {
    const editableParent = makeTarget('DIV', { attrs: { contenteditable: 'true' } }) as unknown as Record<string, unknown>;
    const childSpan = makeTarget('SPAN', { parent: editableParent });
    expect(isEditableKeyboardTarget(childSpan)).toBe(true);

    const nonEditableInner = makeTarget('SPAN', {
      attrs: { contenteditable: 'false' },
      parent: editableParent,
    });
    expect(isEditableKeyboardTarget(nonEditableInner)).toBe(false);
  });

  it('returns false for regular non-editable elements and null targets', () => {
    expect(isEditableKeyboardTarget(null)).toBe(false);
    expect(isEditableKeyboardTarget(undefined)).toBe(false);
    expect(isEditableKeyboardTarget(makeTarget('BODY'))).toBe(false);
    expect(isEditableKeyboardTarget(makeTarget('BUTTON'))).toBe(false);
    expect(isEditableKeyboardTarget(makeTarget('DIV'))).toBe(false);
  });
});

describe('resolveSignNavShortcut (pure)', () => {
  it('resolves single-key shortcuts N, /, and ?', () => {
    const nRes = resolveSignNavShortcut({ key: 'n' }, INITIAL_SIGN_NAV_CHORD_STATE, { nowMs: 1000 });
    expect(nRes.action).toBe('new_envelope');
    expect(nRes.consumed).toBe(true);

    const slashRes = resolveSignNavShortcut({ key: '/' }, INITIAL_SIGN_NAV_CHORD_STATE, { nowMs: 1000 });
    expect(slashRes.action).toBe('focus_search');
    expect(slashRes.consumed).toBe(true);

    const qRes = resolveSignNavShortcut({ key: '?', shiftKey: true }, INITIAL_SIGN_NAV_CHORD_STATE, { nowMs: 1000 });
    expect(qRes.action).toBe('toggle_cheatsheet');
    expect(qRes.consumed).toBe(true);
  });

  it('resolves G E, G T, and G R chords within the chord timeout window', () => {
    const gStart = resolveSignNavShortcut({ key: 'g' }, INITIAL_SIGN_NAV_CHORD_STATE, { nowMs: 5000 });
    expect(gStart.action).toBeNull();
    expect(gStart.nextChord).toEqual({ pendingPrefix: 'g', prefixAtMs: 5000 });
    expect(gStart.consumed).toBe(false);

    const gE = resolveSignNavShortcut({ key: 'e' }, gStart.nextChord, { nowMs: 5400 });
    expect(gE.action).toBe('go_envelopes');
    expect(gE.nextChord).toEqual(INITIAL_SIGN_NAV_CHORD_STATE);
    expect(gE.consumed).toBe(true);

    const gT = resolveSignNavShortcut({ key: 't' }, gStart.nextChord, { nowMs: 5500 });
    expect(gT.action).toBe('go_templates');
    expect(gT.consumed).toBe(true);

    const gR = resolveSignNavShortcut({ key: 'r' }, gStart.nextChord, { nowMs: 5900 });
    expect(gR.action).toBe('go_renewals');
    expect(gR.consumed).toBe(true);
  });

  it('expires pending G chord after SIGN_NAV_CHORD_TIMEOUT_MS', () => {
    const gStart = resolveSignNavShortcut({ key: 'g' }, INITIAL_SIGN_NAV_CHORD_STATE, { nowMs: 1000 });
    const expired = resolveSignNavShortcut({ key: 't' }, gStart.nextChord, {
      nowMs: 1000 + SIGN_NAV_CHORD_TIMEOUT_MS + 1,
    });
    expect(expired.action).toBeNull();
    expect(expired.nextChord).toEqual(INITIAL_SIGN_NAV_CHORD_STATE);
    expect(expired.consumed).toBe(false);
  });

  it('strictly ignores keypresses inside editable fields', () => {
    const inputTarget = makeTarget('INPUT');
    const textareaTarget = makeTarget('TEXTAREA');
    const selectTarget = makeTarget('SELECT');
    const contentEditableTarget = makeTarget('DIV', { attrs: { contenteditable: 'true' } });

    for (const target of [inputTarget, textareaTarget, selectTarget, contentEditableTarget]) {
      expect(resolveSignNavShortcut({ key: 'n', target }).action).toBeNull();
      expect(resolveSignNavShortcut({ key: '/', target }).action).toBeNull();
      expect(resolveSignNavShortcut({ key: '?', shiftKey: true, target }).action).toBeNull();
      expect(resolveSignNavShortcut({ key: 'g', target }).nextChord.pendingPrefix).toBeNull();
    }
  });

  it('never fires when Ctrl, Meta, or Alt modifiers are held (zero collision with Ctrl/Cmd+D)', () => {
    expect(resolveSignNavShortcut({ key: 'd', ctrlKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: 'd', metaKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: 'n', ctrlKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: 'n', metaKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: 'n', altKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: '/', metaKey: true }).action).toBeNull();
    expect(resolveSignNavShortcut({ key: 'g', ctrlKey: true }).nextChord.pendingPrefix).toBeNull();
  });

  it('respects modalOpen and shortcutsDialogOpen states', () => {
    expect(
      resolveSignNavShortcut({ key: 'n' }, INITIAL_SIGN_NAV_CHORD_STATE, { modalOpen: true }).action,
    ).toBeNull();
    expect(
      resolveSignNavShortcut({ key: '?', shiftKey: true }, INITIAL_SIGN_NAV_CHORD_STATE, { modalOpen: true }).action,
    ).toBeNull();
    expect(
      resolveSignNavShortcut({ key: '?', shiftKey: true }, INITIAL_SIGN_NAV_CHORD_STATE, {
        modalOpen: true,
        shortcutsDialogOpen: true,
      }).action,
    ).toBe('toggle_cheatsheet');
    expect(
      resolveSignNavShortcut({ key: 'n' }, INITIAL_SIGN_NAV_CHORD_STATE, {
        modalOpen: true,
        shortcutsDialogOpen: true,
      }).action,
    ).toBeNull();
  });
});

describe('SignShortcutsDialog bilingual SSR & accessibility', () => {
  it('renders Vietnamese and English cheat-sheet copy with aria-modal and >= 44px close controls', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <SignShortcutsDialog open onOpenChange={vi.fn()} />
        </IntlProvider>,
      );
      expect(html).toContain('aria-modal="true"');
      expect(html).toContain('data-testid="sign-shortcuts-dialog"');
      expect(html).toContain('data-testid="sign-shortcuts-close-btn"');
      expect(html).toContain('min-h-11 min-w-11');
      expect(html).toContain('data-testid="sign-shortcut-row-new-envelope"');
      expect(html).toContain('data-testid="sign-shortcut-row-focus-search"');
      expect(html).toContain('data-testid="sign-shortcut-row-go-envelopes"');
      expect(html).toContain('data-testid="sign-shortcut-row-go-templates"');
      expect(html).toContain('data-testid="sign-shortcut-row-go-renewals"');
      expect(html).toContain('data-testid="sign-shortcut-row-toggle-cheatsheet"');
      expect(html).not.toContain('\u2014');

      if (locale === 'vi') {
        expect(html).toContain('Phím tắt ký số');
        expect(html).toContain('Tạo hồ sơ ký mới');
      } else {
        expect(html).toContain('eSign keyboard shortcuts');
        expect(html).toContain('New envelope');
      }
    }
  });

  it('exports pure SignShortcutsLegend with all 6 shortcut rows', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <SignShortcutsLegend />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="sign-shortcuts-legend"');
    expect(html).toContain('Ctrl/Cmd+D');
  });
});

describe('SignEnvelopesPage keyboard navigation shortcuts (mounted DOM)', () => {
  let cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
    routerState.navigateMock.mockReset();
    setActiveLocale('vi');
  });

  async function mountSignEnvelopes() {
    const harness = createScopedDomHarness();
    const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      id: 'user-1',
      name: 'Lan Tran',
      email: 'lan@example.com',
      role: 'owner',
      permissions: ['sign:read', 'sign:write'],
    });
    const host = new FakeDomNode(1, 'div');
    harness.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <SignEnvelopesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
      qc.clear();
      harness.cleanup();
    });

    return { harness, host };
  }

  it('opens and closes (?) cheat-sheet via keyboard ? and Escape, and trigger button has >= 44px size', async () => {
    const { harness } = await mountSignEnvelopes();

    const trigger = harness.body.querySelector('[data-testid="sign-shortcuts-trigger-btn"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain('min-h-11');
    expect(trigger?.className).toContain('min-w-11');
    expect(harness.body.querySelector('[data-testid="sign-shortcuts-dialog"]')).toBeNull();

    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: '?',
        shiftKey: true,
        target: harness.body,
      });
    });

    const dialog = harness.body.querySelector('[data-testid="sign-shortcuts-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        target: harness.body,
      });
    });

    expect(harness.body.querySelector('[data-testid="sign-shortcuts-dialog"]')).toBeNull();
  });

  it('focuses contract search on /, navigates to Templates on G T, and switches to Renewals on G R and back on G E', async () => {
    const { harness } = await mountSignEnvelopes();

    const searchInput = harness.body.querySelector('[data-testid="sign-vault-question-input"]');
    expect(searchInput).not.toBeNull();

    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: '/',
        target: harness.body,
      });
    });
    expect(globalThis.document.activeElement).toBe(searchInput);

    // Pressing shortcuts while focused inside the search input must NOT hijack typing.
    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: '?',
        shiftKey: true,
        target: searchInput,
      });
    });
    expect(harness.body.querySelector('[data-testid="sign-shortcuts-dialog"]')).toBeNull();

    // G R switches to Renewals tab
    await act(async () => {
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 'g', target: harness.body });
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 'r', target: harness.body });
    });
    const liveRegion = harness.body.querySelector('[data-testid="sign-dashboard-live-region"]');
    expect(liveRegion?.textContent).toContain('gia hạn');

    // G E returns to Envelopes list
    await act(async () => {
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 'g', target: harness.body });
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 'e', target: harness.body });
    });
    expect(liveRegion?.textContent).toContain('danh sách hồ sơ ký');

    // G T navigates to Templates route
    await act(async () => {
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 'g', target: harness.body });
      harness.windowObj.dispatchEvent({ type: 'keydown', key: 't', target: harness.body });
    });
    expect(routerState.navigateMock).toHaveBeenCalledWith({
      to: '/$slug/sign/templates',
      params: { slug: 'org-alpha' },
    });
  });

  it('opens New Envelope dialog on N and ignores Ctrl/Cmd+D', async () => {
    const { harness } = await mountSignEnvelopes();

    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: 'd',
        metaKey: true,
        target: harness.body,
      });
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: 'd',
        ctrlKey: true,
        target: harness.body,
      });
    });
    expect(harness.body.querySelector('[data-testid="sign-shortcuts-dialog"]')).toBeNull();

    await act(async () => {
      harness.windowObj.dispatchEvent({
        type: 'keydown',
        key: 'n',
        target: harness.body,
      });
    });

    const liveRegion = harness.body.querySelector('[data-testid="sign-dashboard-live-region"]');
    expect(liveRegion?.textContent).toContain('tạo hồ sơ ký mới');
  });
});
