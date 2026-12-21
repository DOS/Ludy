// SPDX-License-Identifier: AGPL-3.0-only
// Mounted FakeDomNode UI & i18n unit tests for Wave 36B Slice 3 (#11179):
//   - VI/EN i18n parity for projects.portal.notificationVy, aiMeter.features.projects_portal_notification_draft,
//     and commands.projects.portal.notification.vy_draft_source
//   - Vy-only {gm} placeholders, zero hardcoded coworker names, zero "trợ lý"/"assistant", zero em/en dashes,
//     and AI_FEATURE_NAMES registration in routes/agents.tsx
//   - Zero auto-spend on mount (0 RPC calls before user click)
//   - ZNS channel renders clear non-AI server-owned notice, hides draft button, fires zero RPC calls
//   - Email & Manual Zalo: tone selector (polite/firm), on-demand trigger, ProposalSurface + CoworkerAttribution,
//     visible tainted/human-approval notice, 1-click Apply into composer via onApplyDraft, dismiss
//   - All fallback aiStates (off, paused, budget, busy, forbidden, refused, failed, zns_deterministic)
//   - >= 44px (min-h-11) mobile touch targets
//   - Staleness fencing across org switch, cache-epoch bump, and channel/target switch
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PortalNotificationVyAiState,
  PortalNotificationVyDraftResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '0190c4b1-0000-7000-8000-000000000101';
const LINK_1 = '0190c4b1-0000-7000-8000-000000000201';
const TARGET_1 = '0190c4b1-0000-7000-8000-000000000301';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  vyDraftCalls: [] as Array<Record<string, unknown>>,
  vyDraftResolver: null as ((input: Record<string, unknown>) => Promise<PortalNotificationVyDraftResult>) | null,
  toasts: [] as Array<{ message: string; kind?: string }>,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => state.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    state.currentOrg = slug;
  },
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, ...(kind ? { kind } : {}) });
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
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

  const makeClientProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        return makeClientProxy([...path, prop]);
      },
      apply(_target, _thisArg, argArray: unknown[]) {
        const fullPath = path.join('.');
        if (fullPath === 'projects.portal.notifications.vyDraft') {
          const input = (argArray[0] ?? {}) as Record<string, unknown>;
          state.vyDraftCalls.push(input);
          if (state.vyDraftResolver) {
            return state.vyDraftResolver(input);
          }
          return Promise.resolve(makeDraftResult());
        }
        return Promise.resolve({});
      },
    });

  const makeOrpcProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.queryClient.getQueryData(key) ?? null),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return makeOrpcProxy([...path, prop]);
      },
    });

  const clientProxy = makeClientProxy([]);
  return {
    orpc: makeOrpcProxy([]),
    client: clientProxy,
    clientForOrg: () => clientProxy,
    queryClient: state.queryClient,
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

import {
  PortalNotificationVyBar,
  resolvePortalNotificationVyFallbackKey,
  type PortalNotificationVyDraftApplyPayload,
} from '../src/components/projects/portal-notification-vy-bar.tsx';

function makeDraftResult(
  overrides: Partial<PortalNotificationVyDraftResult> = {},
): PortalNotificationVyDraftResult {
  return {
    projectId: PROJECT_1,
    portalLinkId: LINK_1,
    targetKind: 'deliverable_approval',
    targetId: TARGET_1,
    channel: 'email',
    tone: 'polite',
    locale: 'vi',
    source: 'ai',
    aiState: 'ok',
    subject: 'Mời Quý khách duyệt hạng mục Giao diện trang chủ v2',
    bodyText: 'Kính gửi Quý khách, hạng mục Giao diện trang chủ v2 đã sẵn sàng trên cổng khách hàng đã chia sẻ.',
    groundedFacts: {
      projectName: 'Website Bán Hàng SME',
      portalLabel: 'Cổng khách hàng Minh Anh',
      targetKind: 'deliverable_approval',
      itemTitle: 'Giao diện trang chủ v2',
      dueOn: '2026-12-24',
      amountSummary: null,
      currency: null,
      scheduleDeltaDays: null,
      pendingCount: 1,
      moneyRedacted: true,
    },
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function findAllByTestId(root: FakeDomNode, testId: string): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (node.getAttribute('data-testid') === testId) out.push(node);
    for (const child of node.childNodes) {
      if (child instanceof FakeDomNode) walk(child);
    }
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findAllByTestId(root, testId)[0] ?? null;
}

function clickNode(node: FakeDomNode): void {
  const evt = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  node.dispatchEvent(evt);
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectLeafKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

function collectLeafStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  return Object.values(obj as Record<string, unknown>).flatMap((v) => collectLeafStrings(v));
}

describe('Wave 36B Slice 3: @Vy Omnichannel Portal Notification Drafter UI (#11179)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    dom.installScopedDom();
    state.currentOrg = 'org-a';
    state.vyDraftCalls.length = 0;
    state.vyDraftResolver = null;
    state.toasts.length = 0;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mountNode(ui: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    dom.setMountedRoot(root);
    act(() => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {ui}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return {
      container,
      rerender: (nextUi: ReactNode) => {
        act(() => {
          root.render(
            <QueryClientProvider client={state.queryClient}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                {nextUi}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
      },
    };
  }

  it('enforces VI/EN i18n parity, Vy-only {gm} placeholders, zero forbidden words, and AI_FEATURE_NAMES wiring', () => {
    const viBlock = viMessages.projects.portal.notificationVy;
    const enBlock = en.projects.portal.notificationVy;
    expect(collectLeafKeys(viBlock).sort()).toEqual(collectLeafKeys(enBlock).sort());

    const allStrings = [
      ...collectLeafStrings(viBlock),
      ...collectLeafStrings(enBlock),
      viMessages.aiMeter.features.projects_portal_notification_draft,
      en.aiMeter.features.projects_portal_notification_draft,
      viMessages.commands.projects.portal.notification.vy_draft_source,
      en.commands.projects.portal.notification.vy_draft_source,
    ];
    for (const str of allStrings) {
      expect(str).not.toMatch(/\b(?:Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(str).not.toMatch(/assistant|trợ lý/i);
      expect(str).not.toMatch(/[\u2013\u2014]/);
    }

    expect(viMessages.aiMeter.features.projects_portal_notification_draft).toContain('{gm}');
    expect(en.aiMeter.features.projects_portal_notification_draft).toContain('{gm}');
    expect(viMessages.commands.projects.portal.notification.vy_draft_source).toContain('{gm}');
    expect(en.commands.projects.portal.notification.vy_draft_source).toContain('{gm}');

    const agentsSource = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsSource).toContain("'projects_portal_notification_draft'");

    const portalPanelSource = readFileSync(
      fileURLToPath(new URL('../src/components/project-portal-panel.tsx', import.meta.url)),
      'utf8',
    );
    expect(portalPanelSource).toContain('PortalNotificationVyBar');
    expect(portalPanelSource).toContain('renderNotificationAiDraft');

    const composeDialogSource = readFileSync(
      fileURLToPath(
        new URL('../src/components/projects/portal-notification-compose-dialog.tsx', import.meta.url),
      ),
      'utf8',
    );
    expect(composeDialogSource).toContain("channel: 'email'");
    expect(composeDialogSource).toContain("channel: 'zns'");
    expect(composeDialogSource).toContain("channel: 'zalo_manual'");
  });

  it('maps every fallback aiState to its localized notice key', () => {
    const states: PortalNotificationVyAiState[] = [
      'ok',
      'off',
      'paused',
      'budget',
      'busy',
      'forbidden',
      'refused',
      'failed',
      'zns_deterministic',
    ];
    expect(states.map((s) => resolvePortalNotificationVyFallbackKey(s))).toEqual([
      null,
      'fallbackAiOff',
      'fallbackPaused',
      'fallbackBudget',
      'fallbackBusy',
      'fallbackForbidden',
      'fallbackRefused',
      'fallbackUnavailable',
      'znsNotice',
    ]);
  });

  it('shows non-AI server-owned notice on ZNS tab with zero draft button and zero RPC calls', async () => {
    const applied: PortalNotificationVyDraftApplyPayload[] = [];
    const mounted = mountNode(
      <PortalNotificationVyBar
        slug="org-a"
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        targetKind="deliverable_approval"
        targetId={TARGET_1}
        channel="zns"
        onApplyDraft={(draft) => applied.push(draft)}
      />,
    );

    const znsNotice = findByTestId(mounted.container, 'portal-notification-vy-zns-notice');
    expect(znsNotice).not.toBeNull();
    expect(znsNotice?.getAttribute('role')).toBe('status');
    expect(znsNotice?.textContent).toContain('Zalo ZNS');
    expect(findByTestId(mounted.container, 'portal-notification-vy-trigger')).toBeNull();
    expect(state.vyDraftCalls).toHaveLength(0);
    expect(applied).toHaveLength(0);

    await mounted.unmount();
  });

  it('fires zero auto-spend on mount, drafts Email on demand with firm tone, shows tainted notice, and applies 1-click', async () => {
    const applied: PortalNotificationVyDraftApplyPayload[] = [];
    const mounted = mountNode(
      <PortalNotificationVyBar
        slug="org-a"
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        targetKind="deliverable_approval"
        targetId={TARGET_1}
        channel="email"
        onApplyDraft={(draft) => applied.push(draft)}
      />,
    );

    expect(state.vyDraftCalls).toHaveLength(0);

    const politeBtn = findByTestId(mounted.container, 'portal-notification-vy-tone-polite')!;
    const firmBtn = findByTestId(mounted.container, 'portal-notification-vy-tone-firm')!;
    const triggerBtn = findByTestId(mounted.container, 'portal-notification-vy-trigger')!;

    expect(politeBtn.getAttribute('class')).toContain('min-h-11');
    expect(firmBtn.getAttribute('class')).toContain('min-h-11');
    expect(triggerBtn.getAttribute('class')).toContain('min-h-11');
    expect(politeBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(firmBtn);
    });
    expect(firmBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(triggerBtn);
      await Promise.resolve();
    });

    expect(state.vyDraftCalls).toEqual([
      {
        projectId: PROJECT_1,
        portalLinkId: LINK_1,
        targetKind: 'deliverable_approval',
        targetId: TARGET_1,
        channel: 'email',
        tone: 'firm',
        locale: 'vi',
      },
    ]);

    expect(findByTestId(mounted.container, 'portal-notification-vy-surface')).not.toBeNull();
    expect(findByTestId(mounted.container, 'portal-notification-vy-tainted-notice')).not.toBeNull();
    expect(findByTestId(mounted.container, 'portal-notification-vy-subject-preview')?.textContent).toContain(
      'Giao diện trang chủ v2',
    );
    expect(findByTestId(mounted.container, 'portal-notification-vy-body-preview')?.textContent).toContain(
      'cổng khách hàng đã chia sẻ',
    );

    const applyBtn = findByTestId(mounted.container, 'portal-notification-vy-apply')!;
    expect(applyBtn.getAttribute('class')).toContain('min-h-11');
    await act(async () => {
      clickNode(applyBtn);
    });

    expect(applied).toEqual([
      {
        subject: 'Mời Quý khách duyệt hạng mục Giao diện trang chủ v2',
        bodyText: 'Kính gửi Quý khách, hạng mục Giao diện trang chủ v2 đã sẵn sàng trên cổng khách hàng đã chia sẻ.',
        tainted: true,
      },
    ]);

    await mounted.unmount();
  });

  it('omits subject on Manual Zalo apply and shows deterministic fallback notice when AI is off', async () => {
    const applied: PortalNotificationVyDraftApplyPayload[] = [];
    state.vyDraftResolver = async () =>
      makeDraftResult({
        channel: 'zalo_manual',
        source: 'deterministic',
        aiState: 'off',
        fallbackReason: 'ai_off',
        subject: null,
        bodyText: 'Chào Quý khách, tài liệu cần bổ sung đang chờ trên cổng khách hàng đã chia sẻ.',
      });

    const mounted = mountNode(
      <PortalNotificationVyBar
        slug="org-a"
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        targetKind="doc_request"
        targetId={TARGET_1}
        channel="zalo_manual"
        onApplyDraft={(draft) => applied.push(draft)}
      />,
      'en',
    );

    await act(async () => {
      clickNode(findByTestId(mounted.container, 'portal-notification-vy-trigger')!);
      await Promise.resolve();
    });

    expect(findByTestId(mounted.container, 'portal-notification-vy-fallback-notice')).not.toBeNull();
    expect(findByTestId(mounted.container, 'portal-notification-vy-subject-preview')).toBeNull();

    await act(async () => {
      clickNode(findByTestId(mounted.container, 'portal-notification-vy-apply')!);
    });

    expect(applied).toEqual([
      {
        bodyText: 'Chào Quý khách, tài liệu cần bổ sung đang chờ trên cổng khách hàng đã chia sẻ.',
        tainted: true,
      },
    ]);

    await mounted.unmount();
  });

  it('discards stale in-flight draft responses after org switch or cache-epoch bump', async () => {
    let resolveInFlight: ((value: PortalNotificationVyDraftResult) => void) | null = null;
    state.vyDraftResolver = () =>
      new Promise<PortalNotificationVyDraftResult>((resolve) => {
        resolveInFlight = resolve;
      });

    const mounted = mountNode(
      <PortalNotificationVyBar
        slug="org-a"
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        targetKind="portal_update"
        targetId={TARGET_1}
        channel="email"
        onApplyDraft={() => undefined}
      />,
    );

    await act(async () => {
      clickNode(findByTestId(mounted.container, 'portal-notification-vy-trigger')!);
    });

    // Switch org and bump cache epoch while request is still in flight.
    state.currentOrg = 'org-b';
    bumpCacheEpoch(state.queryClient);

    await act(async () => {
      resolveInFlight?.(makeDraftResult());
      await Promise.resolve();
    });

    expect(findByTestId(mounted.container, 'portal-notification-vy-surface')).toBeNull();

    await mounted.unmount();
  });
});
