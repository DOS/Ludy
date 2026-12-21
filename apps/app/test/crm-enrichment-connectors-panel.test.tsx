// SPDX-License-Identifier: AGPL-3.0-only
// SSR & mounted DOM tests for CrmEnrichmentConnectorsPanel (#9548) in Vietnamese and English.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CrmEnrichmentConnectorListOutput,
  CrmEnrichmentExternalProposalListOutput,
  EnrichmentConnectorSummary,
  EnrichmentExternalProposalView,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CONNECTOR_ID = '00000000-0000-4000-8000-000000000101';
const PROPOSAL_ID = '00000000-0000-4000-8000-000000000201';
const VERIFIED_PROPOSAL_ID = '00000000-0000-4000-8000-000000000202';

function sampleConnector(overrides: Partial<EnrichmentConnectorSummary> = {}): EnrichmentConnectorSummary {
  return {
    id: CONNECTOR_ID,
    preset: 'hunter',
    name: 'Hunter Production',
    endpointUrl: 'https://api.hunter.io/v2/people/find',
    authMode: 'header',
    authHeaderName: 'X-API-KEY',
    maskedKeySuffix: '••••9xyz',
    hasSecret: true,
    enabled: true,
    lastTestedAt: '2026-12-17T01:00:00.000Z',
    lastTestStatus: 'ok',
    lastErrorCode: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-17T01:00:00.000Z',
    ...overrides,
  };
}

function sampleProposal(overrides: Partial<EnrichmentExternalProposalView> = {}): EnrichmentExternalProposalView {
  return {
    id: PROPOSAL_ID,
    partyId: '00000000-0000-4000-8000-000000000011',
    partyKind: 'person',
    partyName: 'Nguyen Van An',
    partyVersion: 2,
    connectorId: null,
    source: 'mcp_external',
    sourceLabel: 'External AI Directory',
    field: 'email',
    currentValue: null,
    proposedValue: 'an.nguyen@example.com',
    isHumanVerified: false,
    tainted: true,
    actorOrigin: 'mcp',
    status: 'pending',
    createdBy: '00000000-0000-4000-8000-000000000009',
    decidedBy: null,
    decidedAt: null,
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T02:00:00.000Z',
    ...overrides,
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  connectors: { sealingAvailable: true, items: [] } as CrmEnrichmentConnectorListOutput,
  proposals: { items: [] } as CrmEnrichmentExternalProposalListOutput,
  decideCalls: [] as Array<Record<string, unknown>>,
  testCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'crm.enrichment.connectors.list') return testState.connectors;
                if (route === 'crm.enrichment.externalProposals.list') return testState.proposals;
                if (route === 'crm.parties.search') return [];
                return {};
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'crm.enrichment.connectors.test') {
              if (input) testState.testCalls.push(input);
              return {
                connectorId: CONNECTOR_ID,
                status: 'ok',
                httpStatus: 200,
                errorCode: null,
                testedAt: '2026-12-17T03:00:00.000Z',
                candidateCount: 2,
              };
            }
            if (route === 'crm.enrichment.externalProposals.decide') {
              if (input) testState.decideCalls.push(input);
              return {
                proposalId: input?.proposalId ?? PROPOSAL_ID,
                status: input?.decision === 'dismiss' ? 'dismissed' : 'applied',
                partyId: '00000000-0000-4000-8000-000000000011',
                partyVersion: 3,
                appliedToParty: input?.decision === 'apply',
              };
            }
            return {};
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

vi.mock('@ludy/ui/components/dialog', async (importOriginal) => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    ...(await importOriginal<object>()),
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) =>
      renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) =>
      renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/info-popover', async () => {
  const { createElement: h } = await import('react');
  return {
    InfoPopover: ({ label, title, children }: { label: string; title?: string; children?: ReactNode }) =>
      h('div', { 'data-slot': 'info-popover', 'aria-label': label }, title ? h('span', null, title) : null, children),
  };
});

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({ checked, onCheckedChange, ...rest }: { checked?: boolean; onCheckedChange?: (v: boolean) => void; [k: string]: unknown }) =>
      h('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), onClick: () => onCheckedChange?.(!checked), ...rest }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CrmEnrichmentConnectorsPanel } = await import('../src/components/crm-enrichment-connectors-panel.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('CrmEnrichmentConnectorsPanel (#9548)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    testState.connectors = { sealingAvailable: true, items: [sampleConnector()] };
    testState.proposals = {
      items: [
        sampleProposal(),
        sampleProposal({
          id: VERIFIED_PROPOSAL_ID,
          field: 'phone',
          currentValue: '0900000001',
          proposedValue: '0900000003',
          isHumanVerified: true,
          source: 'byo_connector',
          sourceLabel: 'Hunter Production',
          actorOrigin: 'user',
        }),
      ],
    };
    testState.decideCalls = [];
    testState.testCalls = [];
    testState.queryClient.clear();
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  function renderSsr(locale: 'vi' | 'en', canEdit = true, canManageConnectors = true) {
    setActiveLocale(locale);
    const qc = new QueryClient();
    qc.setQueryData(['crm', 'enrichment', 'connectors', 'list', {}], testState.connectors);
    qc.setQueryData(['crm', 'enrichment', 'externalProposals', 'list', { status: 'pending', limit: 50 }], testState.proposals);
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <CrmEnrichmentConnectorsPanel
            canEdit={canEdit}
            canManageConnectors={canManageConnectors}
            onApplied={() => {}}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  }

  it('renders BYO connectors with masked keys only and staged MCP/BYO proposals in Vietnamese & English', () => {
    const htmlVi = renderSsr('vi', true, true);
    expect(htmlVi).toContain('Kết nối nguồn làm giàu dữ liệu &amp; gợi ý chờ duyệt');
    expect(htmlVi).toContain('Khóa ••••9xyz');
    expect(htmlVi).toContain('enrichment-connector-add');
    expect(htmlVi).toContain('Gợi ý dữ liệu từ nguồn ngoài');
    expect(htmlVi).toContain('an.nguyen@example.com');

    // Non-admin member cannot see admin config buttons or endpoint URL, still sees lookup & proposal review queue.
    testState.connectors = {
      sealingAvailable: true,
      items: [sampleConnector({ endpointUrl: '' })],
    };
    const htmlMember = renderSsr('en', true, false);
    expect(htmlMember).toContain('External enrichment connectors &amp; pending suggestions');
    expect(htmlMember).not.toContain('enrichment-connector-add');
    expect(htmlMember).not.toContain('https://api.hunter.io');
    expect(htmlMember).toContain('Endpoint URL hidden from members');
    expect(htmlMember).toContain('enrichment-connector-lookup-');
    expect(htmlMember).toContain('External enrichment suggestions');

    // Viewer sees nothing.
    expect(renderSsr('vi', false, false)).toBe('');
  });

  it('requires explicit overwrite confirmation on human-verified proposals and applies non-verified suggestions cleanly', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    const notices: string[] = [];
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentConnectorsPanel
              canEdit
              canManageConnectors
              onApplied={(msg) => notices.push(msg)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(
      () => Boolean(rootNode.querySelector(`[data-testid="enrichment-external-proposal-apply-${PROPOSAL_ID}"]`)),
      'external proposals loaded',
    );

    // Non-verified empty field applies directly without confirmation popup.
    const applySafeBtn = rootNode.querySelector(`[data-testid="enrichment-external-proposal-apply-${PROPOSAL_ID}"]`) as FakeDomNode;
    await act(async () => {
      clickNode(applySafeBtn);
    });
    await waitUntil(() => testState.decideCalls.length === 1, 'safe proposal decided');
    expect(testState.decideCalls[0]).toMatchObject({
      proposalId: PROPOSAL_ID,
      decision: 'apply',
      expectedPartyVersion: 2,
    });
    expect(notices.length).toBe(1);

    // Human-verified field with differing value opens ConfirmDialog before sending decide mutation.
    const applyVerifiedBtn = rootNode.querySelector(
      `[data-testid="enrichment-external-proposal-apply-${VERIFIED_PROPOSAL_ID}"]`,
    ) as FakeDomNode;
    await act(async () => {
      clickNode(applyVerifiedBtn);
    });
    await waitUntil(() => Boolean(rootNode.querySelector('[role="dialog"]')), 'confirm dialog shown');
    expect(testState.decideCalls.length).toBe(1);

    // Test connector triggers RPC test action cleanly.
    const testBtn = rootNode.querySelector(`[data-testid="enrichment-connector-test-${CONNECTOR_ID}"]`) as FakeDomNode;
    await act(async () => {
      clickNode(testBtn);
    });
    await waitUntil(() => testState.testCalls.length === 1, 'connector test called');
    expect(testState.testCalls[0]).toEqual({ connectorId: CONNECTOR_ID });
  });
});
