// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus, accordion, 1-click Self-Sign, live-region, org-switch, and viewer-exclusion tests for eSign Slice 88 (#8764).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
  pathname: '/o/org-alpha/sign/envelopes',
  searchStr: '',
  navigateMock: vi.fn(),
}));

const apiState = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'viewer',
  userId: 'user-1',
  displayName: 'Nguyen Hai',
  email: 'hai@acme.vn',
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
      getEnvelopePulse: vi.fn(async () => ({ stuckDeals: [], windowDays: 14, totalSent: 0, completedCount: 0 })),
      getEnvelope: vi.fn(async () => null),
      getObligation: vi.fn(async () => null),
      getAiAnalysis: vi.fn(async () => null),
    },
  };
});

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

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | undefined {
  return walkNodes(root, (n) => n.getAttribute('data-testid') === testId)[0];
}

function getText(node: FakeDomNode | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((c) => getText(c)).join('');
}

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, target: node });
}

describe('eSign Slice 88 mounted DOM focus, accordion, Self-Sign & org-switch behavior', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(() => {
    harness?.restore();
    harness = null;
    routerState.slug = 'org-alpha';
    routerState.navigateMock.mockReset();
    apiState.role = 'admin';
  });

  it('toggles collapsible accordions, activates 1-click Self-Sign, and announces via empty-on-mount live region', async () => {
    setActiveLocale('vi');
    harness = createScopedDomHarness({ url: 'http://localhost:8080/o/org-alpha/sign/envelopes' });
    const container = harness.document.createElement('div');
    harness.document.body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog.vi} timeZone="Asia/Ho_Chi_Minh">
            <I18nProvider locale="vi">
              <CreateEnvelopeDialog
                onClose={() => undefined}
                onCreated={() => undefined}
                currentUser={{ userId: apiState.userId, displayName: apiState.displayName, email: apiState.email }}
              />
            </I18nProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // 1. Live region mounts empty
    const liveRegion = findByTestId(harness.document.body, 'sign-setup-live-region');
    expect(liveRegion).toBeDefined();
    expect(liveRegion?.getAttribute('role')).toBe('status');
    expect(getText(liveRegion)).toBe('');

    // 2. Documents section is open by default; Recipients & Message sections start collapsed
    const docsToggle = findByTestId(harness.document.body, 'sign-setup-toggle-documents');
    const recipientsToggle = findByTestId(harness.document.body, 'sign-setup-toggle-recipients');
    const messageToggle = findByTestId(harness.document.body, 'sign-setup-toggle-message');
    expect(docsToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(recipientsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(messageToggle?.getAttribute('aria-expanded')).toBe('false');

    // Expand Recipients section
    await act(async () => {
      clickNode(recipientsToggle!);
    });
    expect(recipientsToggle?.getAttribute('aria-expanded')).toBe('true');

    // 3. Activate 1-click Self-Sign
    const selfSignToggle = findByTestId(harness.document.body, 'sign-setup-self-sign-toggle');
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(selfSignToggle!);
    });
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('true');
    const nameInput = findByTestId(harness.document.body, 'sign-setup-recipient-name-0');
    const emailInput = findByTestId(harness.document.body, 'sign-setup-recipient-email-0');
    expect(nameInput?.getAttribute('value')).toBe('Nguyen Hai');
    expect(emailInput?.getAttribute('value')).toBe('hai@acme.vn');
    expect(getText(liveRegion)).toContain('Tự ký');

    // 4. Turn off Self-Sign and add an external recipient
    await act(async () => {
      clickNode(selfSignToggle!);
    });
    expect(selfSignToggle?.getAttribute('aria-pressed')).toBe('false');

    const addRecipientBtn = findByTestId(harness.document.body, 'sign-setup-add-recipient-btn');
    await act(async () => {
      clickNode(addRecipientBtn!);
    });
    expect(findByTestId(harness.document.body, 'sign-setup-recipient-row-0')).toBeDefined();
    expect(getText(liveRegion)).toContain('người nhận');

    // 5. Expand Message & Reminders section
    await act(async () => {
      clickNode(messageToggle!);
    });
    expect(messageToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(findByTestId(harness.document.body, 'sign-setup-reminders-select')).toBeDefined();

    // 6. Zero native title= tooltips anywhere inside the setup wizard
    const wizardNode = findByTestId(harness.document.body, 'sign-setup-wizard');
    const nodesWithTitle = walkNodes(wizardNode!, (n) => n.getAttribute('title') !== null);
    expect(nodesWithTitle).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
  });

  it('resets open setup dialog on org slug switch and excludes viewer from split create CTA', async () => {
    setActiveLocale('vi');
    harness = createScopedDomHarness({ url: 'http://localhost:8080/o/org-alpha/sign/envelopes' });
    const container = harness.document.createElement('div');
    harness.document.body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'user-1',
      displayName: 'Nguyen Hai',
      email: 'hai@acme.vn',
      orgs: [
        { orgId: 'org-1', slug: 'org-alpha', name: 'Alpha', role: 'admin' },
        { orgId: 'org-2', slug: 'org-beta', name: 'Beta', role: 'viewer' },
      ],
    });
    qc.setQueryData(['sign', 'envelopes', 'org-alpha', 'all'], { items: [] });
    qc.setQueryData(['sign', 'envelopes', 'org-beta', 'all'], { items: [] });

    const root = createRoot(container as unknown as Element);
    const renderPage = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog.vi} timeZone="Asia/Ho_Chi_Minh">
              <I18nProvider locale="vi">
                <SignEnvelopesPage />
              </I18nProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderPage();

    // Admin sees split create CTA and can open wizard
    const newBtn = findByTestId(harness.document.body, 'sign-new-envelope-btn');
    expect(newBtn).toBeDefined();
    await act(async () => {
      clickNode(newBtn!);
    });
    expect(findByTestId(harness.document.body, 'sign-create-dialog')).toBeDefined();

    // Switch org slug to org-beta (where user is viewer)
    routerState.slug = 'org-beta';
    await renderPage();

    // Dialog closes cleanly on org switch and viewer sees neither create button nor split menu
    expect(findByTestId(harness.document.body, 'sign-create-dialog')).toBeUndefined();
    expect(findByTestId(harness.document.body, 'sign-new-envelope-btn')).toBeUndefined();
    expect(findByTestId(harness.document.body, 'sign-create-menu-btn')).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });
});
