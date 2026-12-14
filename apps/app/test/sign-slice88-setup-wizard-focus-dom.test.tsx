// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus, accordion, 1-click Self-Sign, live-region, org-switch, and viewer-exclusion tests for eSign Slice 88 (#8764).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
  pathname: '/org-alpha/sign/envelopes',
  searchStr: '',
  navigateMock: vi.fn(),
}));

const apiState = vi.hoisted(() => ({
  userId: 'user-1',
  displayName: 'Nguyen Hai',
  email: 'hai@example.com',
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'ready', resetAt: null, percent: null }),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { closeLabel: _c, disablePointerDismissal: _d, onOpenChange: _o, open: _op, ...domProps } = rest;
      return createElement(tag, domProps, children);
    };
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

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
    },
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...actual,
    signApi: {
      ...actual.signApi,
      listEnvelopes: vi.fn(async () => ({ items: [] })),
      listFolders: vi.fn(async () => ({ items: [] })),
      listRenewalObligations: vi.fn(async () => ({ items: [], summary: { activeCount: 0, upcomingCount: 0, overdueCount: 0 } })),
      listRadarDeposits: vi.fn(async () => ({ items: [] })),
      getEnvelopePulse: vi.fn(async () => undefined),
      getVaultPortfolioSummary: vi.fn(async () => null),
      getEnvelope: vi.fn(async () => null),
      getObligation: vi.fn(async () => null),
      getAiAnalysis: vi.fn(async () => null),
    },
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

const { CreateEnvelopeDialog, SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function walkNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const matches: FakeDomNode[] = [];
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) matches.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return matches;
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function getText(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((c) => getText(c)).join('');
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function installFakeWindowAndDoc(body: FakeDomNode): void {
  const win = globalThis.window as unknown as Record<string, unknown>;
  const doc = globalThis.document as unknown as Record<string, unknown>;
  const pathname = `/${routerState.slug}/sign/envelopes`;
  win.location = {
    href: `http://localhost:8080${pathname}`,
    pathname,
    search: '',
    hash: '',
  };
  win.history = {
    state: null,
    replaceState: () => undefined,
    pushState: () => undefined,
  };
  win.addEventListener = () => undefined;
  win.removeEventListener = () => undefined;
  win.dispatchEvent = () => true;
  doc.querySelector = (selector: string) => body.querySelector(selector);
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('eSign Slice 88 mounted DOM focus, accordion, Self-Sign & org-switch behavior', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    routerState.slug = 'org-alpha';
    routerState.navigateMock.mockReset();
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('toggles collapsible accordions, activates 1-click Self-Sign, and announces via empty-on-mount live region', async () => {
    setActiveLocale('vi');
    const body = domHarness.installScopedDom();
    installFakeWindowAndDoc(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CreateEnvelopeDialog
              onClose={() => undefined}
              onCreated={() => undefined}
              currentUser={{ userId: apiState.userId, displayName: apiState.displayName, email: apiState.email }}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushEffects();

    // 1. Live region mounts empty
    const liveRegion = byTestId(container, 'sign-setup-live-region');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute('role')).toBe('status');
    expect(getText(liveRegion)).toBe('');

    // 2. Documents section is open by default; Recipients & Message sections start collapsed
    const docsToggle = byTestId(container, 'sign-setup-toggle-documents');
    const recipientsToggle = byTestId(container, 'sign-setup-toggle-recipients');
    const messageToggle = byTestId(container, 'sign-setup-toggle-message');
    expect(docsToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(recipientsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(messageToggle?.getAttribute('aria-expanded')).toBe('false');

    // Expand Recipients section
    await act(async () => {
      clickNode(recipientsToggle);
    });
    expect(recipientsToggle?.getAttribute('aria-expanded')).toBe('true');

    // 3. Activate 1-click Self-Sign
    const selfSignToggle = byTestId(container, 'sign-setup-self-sign-toggle');
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(selfSignToggle);
    });
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('true');
    const nameInput = byTestId(container, 'sign-setup-recipient-name-0');
    const emailInput = byTestId(container, 'sign-setup-recipient-email-0');
    const readInputValue = (node: FakeDomNode | null) =>
      ((node as unknown as { value?: string } | null)?.value ?? node?.getAttribute('value') ?? '');
    expect(readInputValue(nameInput)).toBe('Nguyen Hai');
    expect(readInputValue(emailInput)).toBe('hai@example.com');
    expect(getText(liveRegion)).toContain('Tự ký');

    // 4. Turn off Self-Sign and add an external recipient
    await act(async () => {
      clickNode(selfSignToggle);
    });
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('false');

    const addRecipientBtn = byTestId(container, 'sign-setup-add-recipient-btn');
    await act(async () => {
      clickNode(addRecipientBtn);
    });
    expect(byTestId(container, 'sign-setup-recipient-row-0')).not.toBeNull();
    expect(getText(liveRegion)).toContain('người nhận');

    // 5. Expand Message & Reminders section
    await act(async () => {
      clickNode(messageToggle);
    });
    expect(messageToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(container, 'sign-setup-reminders-select')).not.toBeNull();

    // 6. Zero native title= tooltips anywhere inside the setup wizard
    const wizardNode = byTestId(container, 'sign-setup-wizard');
    expect(wizardNode).not.toBeNull();
    const nodesWithTitle = walkNodes(wizardNode!, (n) => n.getAttribute('title') !== null);
    expect(nodesWithTitle).toHaveLength(0);
  });

  it('resets open setup dialog on org slug switch and excludes viewer from split create CTA', async () => {
    setActiveLocale('vi');
    const body = domHarness.installScopedDom();
    installFakeWindowAndDoc(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'user-1',
      displayName: 'Nguyen Hai',
      email: 'hai@example.com',
      orgs: [
        { orgId: 'org-1', slug: 'org-alpha', name: 'Alpha', role: 'admin' },
        { orgId: 'org-2', slug: 'org-beta', name: 'Beta', role: 'viewer' },
      ],
    });
    qc.setQueryData(['sign', 'envelopes', 'org-alpha', 'all'], { items: [] });
    qc.setQueryData(['sign', 'envelopes', 'org-beta', 'all'], { items: [] });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderPage = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <SignEnvelopesPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushEffects();
    };

    await renderPage();

    // Admin sees split create CTA and can open wizard
    const newBtn = byTestId(container, 'sign-new-envelope-btn');
    expect(newBtn).not.toBeNull();
    await act(async () => {
      clickNode(newBtn);
    });
    expect(byTestId(container, 'sign-create-dialog')).not.toBeNull();

    // Switch org slug to org-beta (where user is viewer)
    routerState.slug = 'org-beta';
    await renderPage();

    // Dialog closes cleanly on org switch and viewer sees neither create button nor split menu
    expect(byTestId(container, 'sign-create-dialog')).toBeNull();
    expect(byTestId(container, 'sign-new-envelope-btn')).toBeNull();
    expect(byTestId(container, 'sign-create-menu-btn')).toBeNull();
  });

  it('closes initialSelfSign dialog cleanly without discard prompt before editing and enforces recipient cap', async () => {
    setActiveLocale('vi');
    const body = domHarness.installScopedDom();
    installFakeWindowAndDoc(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onClose = vi.fn();
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CreateEnvelopeDialog
              initialSelfSign
              onClose={onClose}
              onCreated={() => undefined}
              currentUser={{ userId: apiState.userId, displayName: apiState.displayName, email: apiState.email }}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushEffects();

    // Hidden extra-doc input has tabIndex -1
    const extraInput = byTestId(container, 'sign-setup-extra-doc-input');
    expect(extraInput?.getAttribute('tabindex')).toBe('-1');

    // Clicking Cancel on untouched initialSelfSign closes immediately without showing dialog-discard
    const cancelBtn = walkNodes(container, (n) => n.tagName === 'BUTTON' && getText(n).trim() === 'Hủy')[0];
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      clickNode(cancelBtn ?? null);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(byTestId(container, 'dialog-discard')).toBeNull();

    // Toggle off Self-Sign and verify recipient cap stops at 50 with aria-disabled="true"
    const selfSignToggle = byTestId(container, 'sign-setup-self-sign-toggle');
    await act(async () => {
      clickNode(selfSignToggle);
    });
    const addRecipientBtn = byTestId(container, 'sign-setup-add-recipient-btn');
    expect(addRecipientBtn).not.toBeNull();
    await act(async () => {
      for (let i = 0; i < 52; i += 1) {
        clickNode(addRecipientBtn);
      }
    });
    expect(byTestId(container, 'sign-setup-recipient-row-49')).not.toBeNull();
    expect(byTestId(container, 'sign-setup-recipient-row-50')).toBeNull();
    expect(addRecipientBtn?.getAttribute('aria-disabled')).toBe('true');
  });
});
