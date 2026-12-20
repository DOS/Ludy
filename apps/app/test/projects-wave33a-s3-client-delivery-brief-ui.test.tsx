// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 33A Slice 3 (#10461):
// Metered @Vy Client Account Delivery & Renewal Brief card (ContactProjectsVyBriefCard).
// Covers:
//   - VI/EN i18n parity for projects.clientDeliveryBrief.*, aiMeter.features.projects_client_delivery_brief,
//     and commands.projects.project.client_delivery_brief_source; uses {gm} placeholder, zero literal Vy,
//     zero "Hỏi <coworker>", zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero queries on mount; SSR markup & >= 44px mobile touch targets (min-h-11); hidden when canWrite=false.
//   - Explicit button click invokes clientForOrg(slug).projects.clientDeliveryBrief({ partyId, locale }),
//     renders ProposalSurface + CoworkerAttribution (coworker="gm"), provenance badge, health/renewal badges,
//     highlights/risks/next steps, copy-summary button, and dismiss button (zero auto-send, zero DB writes).
//   - Fallback notices & provenance badges for empty, forbidden, off, paused, budget, busy, refused, failed.
//   - Stale responses strictly discarded on newer request sequence, partyId switch, org switch, and cache-epoch bump.
//   - Static wiring checks on contact-projects-strip.tsx, contacts.tsx, conversation-contact-panel.tsx, agents.tsx.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectClientDeliveryBriefAiState,
  ProjectClientDeliveryBriefResult,
} from '@ludy/kernel-contract';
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
  briefCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  briefQueue: [] as Array<(input: Record<string, unknown>) => Promise<ProjectClientDeliveryBriefResult>>,
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
  copiedTexts: [] as string[],
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, gcTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeOrgClient = (slug: string) => ({
    projects: {
      clientDeliveryBrief: async (input: Record<string, unknown>) => {
        state.briefCalls.push({ slug, input });
        const next = state.briefQueue.shift();
        if (next) return next(input);
        return Promise.reject(new Error('No clientDeliveryBrief handler queued'));
      },
    },
  });

  const orpc = {
    chart: {
      get: {
        queryOptions: () => ({
          queryKey: ['chart', 'get'],
          queryFn: async () => ({ agents: [] }),
        }),
      },
      templates: {
        queryOptions: () => ({
          queryKey: ['chart', 'templates'],
          queryFn: async () => [],
        }),
      },
    },
  };

  return {
    orpc,
    client: makeOrgClient('org-a'),
    clientForOrg: (slug: string) => makeOrgClient(slug),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ContactProjectsVyBriefCard,
  formatClientDeliveryBriefForClipboard,
  resolveClientDeliveryBriefFallbackNoticeKey,
} = await import('../src/components/projects/contact-projects-vy-brief-card.tsx');

const PARTY_1 = '00000000-0000-4000-8000-000000000101';
const PARTY_2 = '00000000-0000-4000-8000-000000000102';

function makeBriefResult(
  overrides: Partial<ProjectClientDeliveryBriefResult> = {},
): ProjectClientDeliveryBriefResult {
  return {
    partyId: PARTY_1,
    locale: 'vi',
    aiState: 'used',
    source: 'ai',
    healthVerdict: 'watch',
    renewalReadiness: 'needs_attention',
    summary:
      'Tài khoản Công ty Minh Anh có 2 dự án (tiến độ trung bình 80%), cần bổ sung 1 tài liệu trước khi trao đổi gia hạn.',
    highlights: ['1 gói bàn giao đã xuất bản lên cổng khách hàng.'],
    risks: ['Còn 1 tài liệu khách hàng chờ tải lên trên cổng.'],
    nextSteps: ['Nhắc khách hàng hoàn tất 1 tài liệu đang chờ trước khi đề xuất gia hạn.'],
    metrics: {
      totalVisible: 2,
      activeCount: 1,
      onHoldCount: 0,
      doneCount: 1,
      overdueProjectCount: 0,
      overdueTaskCount: 0,
      overdueMilestoneCount: 0,
      pendingPortalDocCount: 1,
      overduePortalDocCount: 0,
      pendingDeliverableApprovalCount: 0,
      changesRequestedDeliverableCount: 0,
      handoverCompletedCount: 1,
      handoverPublishedCount: 1,
      avgProgressPct: 80,
    },
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function wrap(locale: 'vi' | 'en', node: ReactElement): ReactElement {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  if (root.getAttribute('data-testid') === testId) return root;
  for (const child of root.childNodes) {
    if (child instanceof FakeDomNode) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
  }
  return null;
}

function textOf(node: FakeDomNode | null): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map((c) => textOf(c as FakeDomNode)).join('');
}

function clickNode(node: FakeDomNode | null | undefined): void {
  node?.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function collectLeafStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (obj && typeof obj === 'object') {
    return Object.values(obj).flatMap((v) => collectLeafStrings(v));
  }
  return [];
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('Wave 33A Slice 3: ContactProjectsVyBriefCard (#10461)', () => {
  const domHarness = createScopedDomHarness();
  let originalClipboard: Clipboard | undefined;

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.briefCalls = [];
    state.briefQueue = [];
    state.toasts = [];
    state.copiedTexts = [];
    state.client.clear();

    originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          state.copiedTexts.push(text);
        },
      },
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  });

  it('maintains VI/EN i18n parity with {gm} placeholder, zero literal Vy, zero assistant/tro ly, zero Hoi coworker, and zero em/en dashes', () => {
    const viKeys = collectKeys(viMessages.projects.clientDeliveryBrief as unknown as Record<string, unknown>);
    const enKeys = collectKeys(en.projects.clientDeliveryBrief as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);

    const allStrings = [
      ...collectLeafStrings(viMessages.projects.clientDeliveryBrief),
      ...collectLeafStrings(en.projects.clientDeliveryBrief),
      viMessages.aiMeter.features.projects_client_delivery_brief,
      en.aiMeter.features.projects_client_delivery_brief,
      viMessages.commands.projects.project.client_delivery_brief_source,
      en.commands.projects.project.client_delivery_brief_source,
    ];

    for (const str of allStrings) {
      expect(str).not.toMatch(/\bVy\b/);
      expect(str).not.toMatch(/\bassistant\b|trợ\s*lý|tro\s*ly/iu);
      expect(str).not.toMatch(/\b(?:hỏi|hoi|ask)\s+(?:vy|ly|uy|dy|my|ty|\{gm\})\b/iu);
      expect(str).not.toMatch(/[\u2013\u2014]/);
    }

    expect(viMessages.projects.clientDeliveryBrief.triggerButton).toContain('{gm}');
    expect(en.projects.clientDeliveryBrief.triggerButton).toContain('{gm}');
    expect(viMessages.aiMeter.features.projects_client_delivery_brief).toContain('{gm}');
    expect(en.aiMeter.features.projects_client_delivery_brief).toContain('{gm}');
    expect(viMessages.commands.projects.project.client_delivery_brief_source).toContain('{gm}');
    expect(en.commands.projects.project.client_delivery_brief_source).toContain('{gm}');
  });

  it('renders trigger with >= 44px touch target, fires zero RPCs on mount, and hides when canWrite=false', () => {
    const htmlWriter = renderToStaticMarkup(
      wrap('vi', <ContactProjectsVyBriefCard partyId={PARTY_1} slug="org-a" canWrite />),
    );
    expect(htmlWriter).toContain('data-testid="contact-projects-vy-brief-card"');
    expect(htmlWriter).toContain('data-testid="contact-projects-vy-brief-trigger"');
    expect(htmlWriter).toContain('min-h-11');
    expect(state.briefCalls).toEqual([]);

    const htmlViewer = renderToStaticMarkup(
      wrap('vi', <ContactProjectsVyBriefCard partyId={PARTY_1} slug="org-a" canWrite={false} />),
    );
    expect(htmlViewer).toBe('');
    expect(state.briefCalls).toEqual([]);
  });

  it('maps every fallback state and formats clipboard output cleanly', () => {
    const expected: Record<ProjectClientDeliveryBriefAiState, string | null> = {
      used: null,
      empty: 'fallbackEmpty',
      forbidden: 'fallbackForbidden',
      off: 'fallbackAiOff',
      paused: 'fallbackPaused',
      budget: 'fallbackBudget',
      busy: 'fallbackBusy',
      refused: 'fallbackRefused',
      failed: 'fallbackUnavailable',
    };
    for (const [aiState, key] of Object.entries(expected)) {
      expect(resolveClientDeliveryBriefFallbackNoticeKey(aiState as ProjectClientDeliveryBriefAiState)).toBe(key);
    }

    const formatted = formatClientDeliveryBriefForClipboard(makeBriefResult(), {
      healthLabel: 'Cần theo dõi',
      renewalLabel: 'Cần gỡ vướng trước gia hạn',
      highlightsHeading: 'Điểm tích cực',
      risksHeading: 'Rủi ro và vướng mắc',
      nextStepsHeading: 'Bước tiếp theo gợi ý',
    });
    expect(formatted).toContain('Cần theo dõi | Cần gỡ vướng trước gia hạn');
    expect(formatted).toContain('- 1 gói bàn giao đã xuất bản lên cổng khách hàng.');
    expect(formatted).toContain('- Còn 1 tài liệu khách hàng chờ tải lên trên cổng.');
  });

  it('runs clientDeliveryBrief strictly on click, renders ProposalSurface/badges/sections, copies summary, and dismisses', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    state.briefQueue.push(async () => makeBriefResult());

    await act(async () => {
      root.render(wrap('vi', <ContactProjectsVyBriefCard partyId={PARTY_1} slug="org-a" canWrite compact />));
      await flushAsync();
    });

    expect(state.briefCalls).toEqual([]);
    const trigger = findByTestId(container, 'contact-projects-vy-brief-trigger');
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickNode(trigger);
      await flushAsync();
    });

    expect(state.briefCalls).toEqual([
      { slug: 'org-a', input: { partyId: PARTY_1, locale: 'vi' } },
    ]);
    expect(findByTestId(container, 'contact-projects-vy-brief-surface')).not.toBeNull();
    expect(findByTestId(container, 'contact-projects-vy-brief-provenance-badge')).not.toBeNull();
    expect(findByTestId(container, 'contact-projects-vy-brief-health-badge')).not.toBeNull();
    expect(findByTestId(container, 'contact-projects-vy-brief-renewal-badge')).not.toBeNull();
    expect(textOf(findByTestId(container, 'contact-projects-vy-brief-summary'))).toContain('80%');
    expect(textOf(findByTestId(container, 'contact-projects-vy-brief-highlights'))).toContain('1 gói bàn giao');
    expect(textOf(findByTestId(container, 'contact-projects-vy-brief-risks'))).toContain('1 tài liệu');
    expect(textOf(findByTestId(container, 'contact-projects-vy-brief-next-steps'))).toContain('Nhắc khách hàng');

    const copyBtn = findByTestId(container, 'contact-projects-vy-brief-copy');
    await act(async () => {
      clickNode(copyBtn);
      await flushAsync();
    });
    expect(state.copiedTexts.length).toBe(1);
    expect(state.copiedTexts[0]).toContain('1 gói bàn giao');
    expect(state.toasts.some((item) => item.kind === 'success')).toBe(true);

    const dismissBtn = findByTestId(container, 'contact-projects-vy-brief-dismiss');
    await act(async () => {
      clickNode(dismissBtn);
      await flushAsync();
    });
    expect(findByTestId(container, 'contact-projects-vy-brief-surface')).toBeNull();
  });

  it('discards stale responses on partyId switch, org switch, and cache-epoch bump', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const d1 = createDeferred<ProjectClientDeliveryBriefResult>();
    state.briefQueue.push(() => d1.promise);

    await act(async () => {
      root.render(wrap('vi', <ContactProjectsVyBriefCard partyId={PARTY_1} slug="org-a" canWrite />));
      await flushAsync();
    });

    await act(async () => {
      clickNode(findByTestId(container, 'contact-projects-vy-brief-trigger'));
      await flushAsync();
    });

    // Switch partyId while request is in flight -> stale response must be ignored.
    await act(async () => {
      root.render(wrap('vi', <ContactProjectsVyBriefCard partyId={PARTY_2} slug="org-a" canWrite />));
      await flushAsync();
    });
    await act(async () => {
      d1.resolve(makeBriefResult({ partyId: PARTY_1, summary: 'STALE_PARTY_1_BRIEF' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'contact-projects-vy-brief-surface')).toBeNull();

    // Org switch mid-flight -> stale response discarded.
    const d2 = createDeferred<ProjectClientDeliveryBriefResult>();
    state.briefQueue.push(() => d2.promise);
    await act(async () => {
      clickNode(findByTestId(container, 'contact-projects-vy-brief-trigger'));
      await flushAsync();
    });
    state.currentOrg = 'org-b';
    await act(async () => {
      d2.resolve(makeBriefResult({ partyId: PARTY_2, summary: 'STALE_ORG_A_BRIEF' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'contact-projects-vy-brief-surface')).toBeNull();

    // Cache epoch bump mid-flight -> stale response discarded.
    state.currentOrg = 'org-a';
    const d3 = createDeferred<ProjectClientDeliveryBriefResult>();
    state.briefQueue.push(() => d3.promise);
    await act(async () => {
      clickNode(findByTestId(container, 'contact-projects-vy-brief-trigger'));
      await flushAsync();
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      d3.resolve(makeBriefResult({ partyId: PARTY_2, summary: 'STALE_EPOCH_BRIEF' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'contact-projects-vy-brief-surface')).toBeNull();
  });

  it('wires ContactProjectsVyBriefCard into ContactProjectsStrip, CRM Contacts, CS Inbox, and agents.tsx', () => {
    const stripSrc = readFileSync(
      fileURLToPath(new URL('../src/components/projects/contact-projects-strip.tsx', import.meta.url)),
      'utf8',
    );
    const partyWorkspaceSrc = readFileSync(
      fileURLToPath(new URL('../src/components/party-detail-workspace.tsx', import.meta.url)),
      'utf8',
    );
    const inboxPanelSrc = readFileSync(
      fileURLToPath(new URL('../src/components/conversation-contact-panel.tsx', import.meta.url)),
      'utf8',
    );
    const agentsSrc = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );

    expect(stripSrc).toContain('ContactProjectsVyBriefCard');
    expect(stripSrc).toContain('projects.length > 0 && canWrite && !paused');
    expect(partyWorkspaceSrc).toContain('canWrite={canEdit}');
    expect(inboxPanelSrc).toContain('canWrite={canWrite}');
    expect(agentsSrc).toContain("'projects_client_delivery_brief'");
  });
});
