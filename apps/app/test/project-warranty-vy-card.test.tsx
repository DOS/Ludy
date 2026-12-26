// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 37C Slice 3 (#11969):
// Metered @Vy (gm) Warranty Coverage, Dispatch & Out-of-Warranty Quote Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.warrantyVyAdvisor,
//     aiMeter.features.projects_warranty_advisor, and commands.projects.warranty.advisor_source;
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ...", zero "trợ lý"/"assistant",
//     zero em/en dashes.
//   - Zero auto-spend on mount (no RPC calls fired on initial render).
//   - Manager-gated visibility (canManage=false renders nothing).
//   - Explicit click invokes projects.warranties.advise, renders coverage verdict, flags,
//     dispatch recommendations, client reply draft, out-of-warranty quote table with accessible
//     region (tabIndex=0, role="region"), and >= 44px (min-h-11) interactive buttons.
//   - Human-approved actions: Apply coverage verdict (callback & standalone confirmed update),
//     Prefill Work Order, Copy client reply draft, Prefill Change Order (callback & confirmed draft).
//   - Org switch, cache-epoch bump, and projectId/snagId switch staleness guards discard stale responses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectWarrantyAdvisorResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, argList: unknown[]) => invoke(path.join('.'), argList[0]),
      get: (_t, prop: string) => {
        if (prop === 'call') return (input: unknown) => invoke(path.join('.'), input);
        if (prop === 'queryOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            queryKey: [path],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => [path];
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectWarrantyVyCard } = await import(
  '../src/components/projects/project-warranty-vy-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const SNAG_A = '33333333-3333-4333-8333-333333333331';
const SNAG_B = '33333333-3333-4333-8333-333333333332';
const WAR_1 = '44444444-4444-4444-8444-444444444441';
const WO_1 = '55555555-5555-4555-8555-555555555551';
const USER_1 = '66666666-6666-4666-8666-666666666661';

function makeOutOfWarrantyResult(
  overrides: Partial<ProjectWarrantyAdvisorResult> = {},
): ProjectWarrantyAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Hoan thien van phong Q1',
    snagId: SNAG_A,
    snagCode: 'SNAG-001',
    asOfDate: '2026-12-23',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.warranty_advisor',
    coverageVerdict: 'out_of_warranty',
    coverageRationale:
      'Lỗi SNAG-001 phát sinh sau khi phiếu WAR-001 hết hạn ngày 2026-01-01, cần lập báo giá phát sinh.',
    matchedWarrantyId: WAR_1,
    matchedWarrantyCode: 'WAR-001',
    dispatchRecommendations: [
      {
        kind: 'subcontractor',
        targetId: WO_1,
        label: 'Công ty Điện Nước Minh Tâm (Thi cong dien nuoc)',
        rationale: 'Lệnh thầu phụ khớp hạng mục sửa chữa đường nước.',
        priority: 'high',
      },
      {
        kind: 'member',
        targetId: USER_1,
        label: 'Trần Minh Quân (Người phụ trách hiện tại)',
        rationale: 'Điều phối kiểm tra hiện trường và nghiệm thu.',
        priority: 'medium',
      },
    ],
    clientReplyDraft:
      'Cảm ơn Quý khách đã phản hồi sự cố SNAG-001. Hạng mục này nằm ngoài thời hạn bảo hành, chúng tôi sẽ gửi dự toán để Quý khách xác nhận trước khi thi công.',
    outOfWarrantyQuoteLines: [
      {
        description: 'Nhân công khảo sát kỹ thuật và khắc phục lỗi (SNAG-001)',
        unit: 'giờ',
        quantity: '2.0000',
        estimatedUnitPrice: '500000.0000',
        estimatedTotal: '1000000.0000',
        rationale: 'Tạm tính theo đơn giá giờ chuẩn của dự án.',
      },
    ],
    currency: 'VND',
    verifiedFlagCodes: ['WARRANTY_EXPIRED', 'NO_ACTIVE_WARRANTY'],
    highlights: [
      'Phiếu WAR-001 đã hết hạn ngày 2026-01-01.',
      'Cần khách hàng xác nhận phụ lục phát sinh 1.000.000 VND trước khi sửa chữa.',
    ],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof obj === 'string') {
    out.push([prefix, obj]);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out.push(...flattenStrings(val, next));
    }
  }
  return out;
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function collectText(node: FakeDomNode): string {
  return node.textContent;
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('ProjectWarrantyVyCard (#11969, Wave 37C Slice 3)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('maintains deep VI/EN i18n parity with {gm} placeholder, zero forbidden wording, and zero em/en dashes', () => {
    const viEntries = flattenStrings(viMessages.projects.warrantyVyAdvisor);
    const enEntries = flattenStrings(en.projects.warrantyVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const allStrings: Array<[string, string]> = [
      ...viEntries.map(([k, v]): [string, string] => [`vi.${k}`, v]),
      ...enEntries.map(([k, v]): [string, string] => [`en.${k}`, v]),
      ['aiMeter.vi', viMessages.aiMeter.features.projects_warranty_advisor],
      ['aiMeter.en', en.aiMeter.features.projects_warranty_advisor],
      ['cmd.vi', viMessages.commands.projects.warranty.advisor_source],
      ['cmd.en', en.commands.projects.warranty.advisor_source],
    ];

    for (const [key, val] of allStrings) {
      expect(val.trim().length, key).toBeGreaterThan(0);
      expect(val, `${key} em/en dash`).not.toMatch(/[\u2013\u2014]/);
      expect(val, `${key} hardcoded Vy`).not.toMatch(/\bVy\b/);
      expect(val, `${key} Hỏi prefix`).not.toMatch(/Hỏi\s+\{?gm\}?|Ask\s+\{?gm\}?/i);
      expect(val, `${key} forbidden role`).not.toMatch(/assistant|trợ lý/i);
    }

    expect(viMessages.aiMeter.features.projects_warranty_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_warranty_advisor).toContain('{gm}');
  });

  it('renders nothing when canManage is false, and renders idle state with zero auto-spend and >=44px targets via SSR', () => {
    const renderHtml = (el: ReactElement) =>
      renderToStaticMarkup(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {el}
          </IntlProvider>
        </QueryClientProvider>,
      );

    expect(
      renderHtml(<ProjectWarrantyVyCard projectId={PROJECT_A} snagId={SNAG_A} canManage={false} />),
    ).toBe('');

    const idleHtml = renderHtml(
      <ProjectWarrantyVyCard projectId={PROJECT_A} snagId={SNAG_A} snagCode="SNAG-001" />,
    );
    expect(idleHtml).toContain('data-testid="project-warranty-vy-card"');
    expect(idleHtml).toContain('data-testid="warranty-vy-idle-hint"');
    expect(idleHtml).toContain('min-h-11');
    expect(state.mutationCalls).toEqual([]);

    const resultHtml = renderHtml(
      <ProjectWarrantyVyCard
        projectId={PROJECT_A}
        snagId={SNAG_A}
        initialResult={makeOutOfWarrantyResult()}
      />,
    );
    expect(resultHtml).toContain('role="region"');
    expect(resultHtml).toContain('tabindex="0"');
    expect(resultHtml).toContain('WAR-001');
    expect(resultHtml).toContain('1.000.000 VND');
  });

  it('executes advise only on click, supports human-approved apply/prefill/copy flows, and fences org/project/snag/epoch staleness', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const appliedVerdicts: unknown[] = [];
    const prefilledWos: unknown[] = [];
    const prefilledCos: unknown[] = [];
    const copiedTexts: string[] = [];

    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });
    try {

    const deferred1 = createDeferred<ProjectWarrantyAdvisorResult>();
    state.mutationHandlers.set('projects.warranties.advise', () => deferred1.promise);

    const renderCard = async (props: { projectId: string; snagId: string }) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <ProjectWarrantyVyCard
                projectId={props.projectId}
                snagId={props.snagId}
                snagCode="SNAG-001"
                onApplyCoverageVerdict={(p) => appliedVerdicts.push(p)}
                onPrefillWorkOrder={(p) => prefilledWos.push(p)}
                onPrefillChangeOrder={(p) => prefilledCos.push(p)}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderCard({ projectId: PROJECT_A, snagId: SNAG_A });
    // Zero auto-spend on mount
    expect(state.mutationCalls).toHaveLength(0);

    // Click trigger
    const trigger = findByTestId(container, 'warranty-vy-advise-trigger');
    expect(trigger).not.toBeNull();
    await act(async () => {
      clickNode(trigger!);
    });
    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.warranties.advise');

    // Resolve result
    await act(async () => {
      deferred1.resolve(makeOutOfWarrantyResult());
      await Promise.resolve();
    });
    expect(findByTestId(container, 'warranty-vy-verdict-badge')).not.toBeNull();
    expect(collectText(container)).toContain('WAR-001');

    // 1-click Apply coverage verdict -> invokes parent callback
    const applyBtn = findByTestId(container, 'warranty-vy-apply-verdict-btn');
    await act(async () => {
      clickNode(applyBtn!);
    });
    expect(appliedVerdicts).toEqual([
      { snagId: SNAG_A, coverageVerdict: 'billable_change', warrantyId: WAR_1 },
    ]);

    // 1-click Prefill subcontractor Work Order -> invokes parent callback
    const subBtn = findByTestId(container, 'warranty-vy-dispatch-btn-subcontractor');
    await act(async () => {
      clickNode(subBtn!);
    });
    expect(prefilledWos).toHaveLength(1);

    // 1-click Copy client reply draft -> clipboard write (zero auto-send)
    const copyBtn = findByTestId(container, 'warranty-vy-copy-reply-btn');
    await act(async () => {
      clickNode(copyBtn!);
      await Promise.resolve();
    });
    expect(copiedTexts).toHaveLength(1);
    expect(copiedTexts[0]).toContain('SNAG-001');

    // 1-click Prefill Change Order -> invokes parent callback with empty billable amountDelta and client-safe description
    const coBtn = findByTestId(container, 'warranty-vy-prefill-co-btn');
    await act(async () => {
      clickNode(coBtn!);
    });
    expect(prefilledCos).toHaveLength(1);
    const prefilledCo = prefilledCos[0] as { amountDelta: string; description: string };
    expect(prefilledCo.amountDelta).toBe('');
    expect(prefilledCo.description).not.toContain('500000');
    expect(prefilledCo.description).not.toContain('1000000');

    // Staleness fence: switch snagId while a request is in flight -> old response discarded
    const deferredStale = createDeferred<ProjectWarrantyAdvisorResult>();
    state.mutationHandlers.set('projects.warranties.advise', () => deferredStale.promise);
    const refreshBtn = findByTestId(container, 'warranty-vy-advise-trigger');
    await act(async () => {
      clickNode(refreshBtn!);
    });
    await renderCard({ projectId: PROJECT_A, snagId: SNAG_B });
    await act(async () => {
      deferredStale.resolve(makeOutOfWarrantyResult({ snagCode: 'SNAG-STALE' }));
      await Promise.resolve();
    });
    expect(collectText(container)).not.toContain('SNAG-STALE');

    // Staleness fence: cache-epoch bump or org switch discards in-flight response
    const deferredOrg = createDeferred<ProjectWarrantyAdvisorResult>();
    state.mutationHandlers.set('projects.warranties.advise', () => deferredOrg.promise);
    const triggerB = findByTestId(container, 'warranty-vy-advise-trigger');
    await act(async () => {
      clickNode(triggerB!);
    });
    state.currentOrg = 'org-b';
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredOrg.resolve(makeOutOfWarrantyResult({ snagCode: 'SNAG-OTHER-ORG' }));
      await Promise.resolve();
    });
    expect(collectText(container)).not.toContain('SNAG-OTHER-ORG');

    // Switch projectId clears surface
    await renderCard({ projectId: PROJECT_B, snagId: SNAG_B });
    expect(findByTestId(container, 'warranty-vy-surface')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as unknown as Record<string, unknown>).navigator;
      }
    }
  });

  it('guards standalone mutations: disables apply on needs_inspection, makes warranty relink opt-in, and requires explicit billable amount for Change Order', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const renderStandalone = async (initialResult: ProjectWarrantyAdvisorResult) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <ProjectWarrantyVyCard
                projectId={PROJECT_A}
                snagId={SNAG_A}
                snagCode="SNAG-001"
                snagTitle="Ro ri van nuoc"
                initialResult={initialResult}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    // 1. needs_inspection disables Apply verdict so existing snag verdict is never overwritten
    await renderStandalone(
      makeOutOfWarrantyResult({
        coverageVerdict: 'needs_inspection',
      }),
    );
    const disabledApplyBtn = findByTestId(container, 'warranty-vy-apply-verdict-btn');
    expect(disabledApplyBtn).not.toBeNull();
    expect(disabledApplyBtn?.disabled).toBe(true);
    expect(findByTestId(container, 'warranty-vy-needs-inspection-note')).not.toBeNull();

    // 2. Standalone Apply verdict omits warrantyId by default, hides relink checkbox on expired/voided warranties,
    // and invalidates real oRPC-shaped [['projects', ...], { input }] cache entries via orpc.projects.key()
    const seededOrpcKey = [['projects', 'snags', 'list'], { input: { projectId: PROJECT_A } }] as const;
    state.client.setQueryData(seededOrpcKey, { items: [] });
    expect(state.client.getQueryState(seededOrpcKey)?.isInvalidated).toBe(false);

    await renderStandalone(makeOutOfWarrantyResult());
    const applyBtn = findByTestId(container, 'warranty-vy-apply-verdict-btn');
    expect(applyBtn?.disabled).toBe(false);
    await act(async () => {
      clickNode(applyBtn!);
    });
    expect(findByTestId(container, 'warranty-vy-confirm-verdict-bar')).not.toBeNull();
    expect(findByTestId(container, 'warranty-vy-also-link-warranty-checkbox')).toBeNull();
    const confirmVerdictBtn = findByTestId(container, 'warranty-vy-confirm-verdict-submit');
    await act(async () => {
      clickNode(confirmVerdictBtn!);
      await Promise.resolve();
    });
    expect(state.client.getQueryState(seededOrpcKey)?.isInvalidated).toBe(true);
    const firstUpdateCall = state.mutationCalls.find((c) => c.route === 'projects.snags.update');
    expect(firstUpdateCall).toBeDefined();
    expect(firstUpdateCall?.input).toMatchObject({
      projectId: PROJECT_A,
      snagId: SNAG_A,
      coverageVerdict: 'billable_change',
    });
    expect('warrantyId' in (firstUpdateCall!.input as Record<string, unknown>)).toBe(false);

    // For an active in-window warranty (WITHIN_WARRANTY_WINDOW), opt-in relink checkbox is shown and passes warrantyId
    state.mutationCalls = [];
    await renderStandalone(
      makeOutOfWarrantyResult({
        coverageVerdict: 'in_warranty',
        verifiedFlagCodes: ['WITHIN_WARRANTY_WINDOW'],
        outOfWarrantyQuoteLines: [],
      }),
    );
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-apply-verdict-btn')!);
    });
    const linkCheckbox = findByTestId(container, 'warranty-vy-also-link-warranty-checkbox');
    expect(linkCheckbox).not.toBeNull();
    await act(async () => {
      clickNode(linkCheckbox!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-confirm-verdict-submit')!);
      await Promise.resolve();
    });
    const secondUpdateCall = state.mutationCalls.find((c) => c.route === 'projects.snags.update');
    expect(secondUpdateCall?.input).toMatchObject({
      projectId: PROJECT_A,
      snagId: SNAG_A,
      coverageVerdict: 'covered',
      warrantyId: WAR_1,
    });

    // Re-render out-of-warranty result for Change Order standalone test
    await renderStandalone(makeOutOfWarrantyResult());

    // 3. Standalone Change Order requires explicit manager-entered billable amount and omits internal cost from description
    state.mutationCalls = [];
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-prefill-co-btn')!);
    });
    expect(findByTestId(container, 'warranty-vy-confirm-co-bar')).not.toBeNull();
    // Submitting with empty amount fails validation without calling backend
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-confirm-co-submit')!);
      await Promise.resolve();
    });
    expect(state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create')).toHaveLength(0);

    // Enter valid client-facing billable amount and confirm; transient failure retry reuses same idempotencyKey
    const amountInput = findByTestId(container, 'warranty-vy-billable-amount-input');
    expect(amountInput).not.toBeNull();
    await act(async () => {
      setInputValue(amountInput!, '1500000');
    });
    let failOnce = true;
    state.mutationHandlers.set('projects.changeOrders.create', async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('network lost');
      }
      return {};
    });
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-confirm-co-submit')!);
      await Promise.resolve();
    });
    await act(async () => {
      clickNode(findByTestId(container, 'warranty-vy-confirm-co-submit')!);
      await Promise.resolve();
    });
    const coCreateCalls = state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create');
    expect(coCreateCalls).toHaveLength(2);
    const firstCoInput = coCreateCalls[0]!.input as {
      amountDelta: string;
      description: string;
      idempotencyKey: string;
    };
    const secondCoInput = coCreateCalls[1]!.input as {
      amountDelta: string;
      description: string;
      idempotencyKey: string;
    };
    expect(firstCoInput.amountDelta).toBe('1500000.00');
    expect(firstCoInput.description).not.toContain('500000');
    expect(firstCoInput.description).not.toContain('1000000');
    expect(secondCoInput.idempotencyKey).toBe(firstCoInput.idempotencyKey);

    await act(async () => {
      root.unmount();
    });
  });

  it('disables member assignment when target label is an unresolved anonymized placeholder and enables it once display name is provided', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const unresolvedResult = makeOutOfWarrantyResult({
      dispatchRecommendations: [
        {
          kind: 'member',
          targetId: USER_1,
          label: 'Thành viên #2 (Thành viên dự án)',
          rationale: 'Điều phối kiểm tra hiện trường.',
          priority: 'medium',
        },
      ],
    });

    const renderWithNames = async (memberDisplayNames?: Record<string, string>) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <ProjectWarrantyVyCard
                projectId={PROJECT_A}
                snagId={SNAG_A}
                snagCode="SNAG-001"
                canManage={true}
                initialResult={unresolvedResult}
                memberDisplayNames={memberDisplayNames}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderWithNames(undefined);
    const assignBtn = findByTestId(container, 'warranty-vy-dispatch-btn-member');
    expect(assignBtn).not.toBeNull();
    expect(assignBtn!.disabled).toBe(true);

    // Providing memberDisplayNames resolves the real name and unlocks human-approved assignment
    await renderWithNames({ [USER_1]: 'Lê Quang Huy (Thành viên dự án)' });
    const resolvedBtn = findByTestId(container, 'warranty-vy-dispatch-btn-member');
    expect(resolvedBtn).not.toBeNull();
    expect(resolvedBtn!.disabled).toBe(false);
    expect(collectText(container)).toContain('Lê Quang Huy (Thành viên dự án)');
    await act(async () => {
      clickNode(resolvedBtn!);
    });
    const confirmBar = findByTestId(container, 'warranty-vy-confirm-assign-bar');
    expect(confirmBar?.textContent).toContain('Lê Quang Huy (Thành viên dự án)');

    await act(async () => {
      root.unmount();
    });
  });

  it('disables subcontractor Work Order prefill with guidance when snag already has an active Work Order', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    const onPrefillWorkOrder = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectWarrantyVyCard
              projectId={PROJECT_A}
              snagId={SNAG_A}
              snagCode="SNAG-001"
              canManage={true}
              workOrderDispatchBlocked={true}
              initialResult={makeOutOfWarrantyResult()}
              onPrefillWorkOrder={onPrefillWorkOrder}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const subBtn = findByTestId(container, 'warranty-vy-dispatch-btn-subcontractor');
    expect(subBtn).not.toBeNull();
    expect(subBtn!.disabled).toBe(true);
    expect(findByTestId(container, 'warranty-vy-wo-already-linked-hint')).not.toBeNull();

    await act(async () => {
      clickNode(subBtn!);
    });
    expect(onPrefillWorkOrder).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
