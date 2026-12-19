// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 31C Slice 3 (#10195):
// Metered @Vy Client Handover & Retrospective Drafter UI (ProjectHandoverVyBar).
// Verifies:
//   - Client mode triggers projects.handoverPack.vyDraftClientSummary, displays preview + highlights + AI badge,
//     and invokes onApplyClientSummary only on explicit "Áp dụng vào bản nháp" click (never auto-applies)
//   - Retro mode triggers projects.handoverPack.vyDraftRetrospective, displays went-well/improve/action-items/SOP tag,
//     maps dueDate -> dueOn on explicit apply, and shows AI-off fallback provenance badge & notice
//   - Cross-org switch and cache-epoch bump discard stale in-flight draft responses
//   - >= 44px mobile touch targets (min-h-11)
//   - VI/EN i18n parity for handoverPackVy.*, aiMeter.features.projects_handover_*, and commands.projects.handover_pack.*
//   - Strictly @Vy (gm) only: zero "Hỏi <name>" buttons, zero em dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectHandoverPackVyDraftClientSummaryResult,
  ProjectHandoverPackVyDraftRetrospectiveResult,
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
  calls: [] as Array<{ route: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toasts: [] as Array<{ message: string; tone: string }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.calls.push({ route, input });
    const handler = state.handlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return (input: unknown) => invoke(path.join('.'), input);
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => Promise.reject(new Error('not fetched')),
            enabled: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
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

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone: string) => {
    state.toasts.push({ message, tone });
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectHandoverVyBar } = await import(
  '../src/components/projects/project-handover-vy-bar.tsx'
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000021';
const PACK_ID = '00000000-0000-4000-8000-000000000201';

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const messages = catalog(locale);
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={messages}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('Wave 31C Slice 3: ProjectHandoverVyBar UI & i18n parity (#10195)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    domHarness.installScopedDom();
    state.currentOrg = 'org-a';
    state.calls = [];
    state.handlers.clear();
    state.toasts = [];
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('has strict VI/EN i18n key parity, AI feature labels, command labels, zero em dashes, and zero "Hỏi <name>" buttons', () => {
    const viVy = viMessages.projects.handoverPackVy;
    const enVy = en.projects.handoverPackVy;
    expect(Object.keys(viVy).sort()).toEqual(Object.keys(enVy).sort());

    for (const [key, val] of Object.entries(viVy)) {
      expect(val.trim().length, `vi handoverPackVy.${key}`).toBeGreaterThan(0);
      expect(val, `vi em dash in ${key}`).not.toContain('\u2014');
      expect(val, `vi forbidden "Hỏi <name>" in ${key}`).not.toMatch(/^Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/i);
    }
    for (const [key, val] of Object.entries(enVy)) {
      expect(val.trim().length, `en handoverPackVy.${key}`).toBeGreaterThan(0);
      expect(val, `en em dash in ${key}`).not.toContain('\u2014');
    }

    expect(viMessages.aiMeter.features.projects_handover_client_summary).toContain('{gm}');
    expect(viMessages.aiMeter.features.projects_handover_retro_draft).toContain('{gm}');
    expect(en.aiMeter.features.projects_handover_client_summary).toContain('{gm}');
    expect(en.aiMeter.features.projects_handover_retro_draft).toContain('{gm}');

    expect(viMessages.commands.projects.handover_pack.vy_client_summary_source).toBeTruthy();
    expect(viMessages.commands.projects.handover_pack.vy_retrospective_source).toBeTruthy();
    expect(en.commands.projects.handover_pack.vy_client_summary_source).toBeTruthy();
    expect(en.commands.projects.handover_pack.vy_retrospective_source).toBeTruthy();
  });

  it('renders SSR markup for both modes with >= 44px mobile touch targets', () => {
    const clientHtml = renderToStaticMarkup(
      wrap(
        <ProjectHandoverVyBar
          mode="client"
          projectId={PROJECT_ID}
          packId={PACK_ID}
          slug="org-a"
          onApplyClientSummary={() => undefined}
        />,
      ),
    );
    expect(clientHtml).toContain('@Vy soạn tóm tắt bàn giao');
    expect(clientHtml).toContain('min-h-11');

    const retroHtml = renderToStaticMarkup(
      wrap(
        <ProjectHandoverVyBar
          mode="retro"
          projectId={PROJECT_ID}
          packId={PACK_ID}
          slug="org-a"
          onApplyRetrospective={() => undefined}
        />,
      ),
    );
    expect(retroHtml).toContain('@Vy gợi ý đúc kết nội bộ');
    expect(retroHtml).toContain('min-h-11');
  });

  it('drafts client handover summary on click and applies only after explicit human confirmation', async () => {
    const applied: Array<{ clientSummaryMd: string; highlights: string[] }> = [];
    const mockRes: ProjectHandoverPackVyDraftClientSummaryResult = {
      projectId: PROJECT_ID,
      packId: PACK_ID,
      locale: 'vi',
      clientSummaryMd: '## Tom tat ban giao\nDa hoan thanh 2/2 moc tien do.',
      highlights: ['Hoan thanh 2/2 moc tien do.'],
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    };
    state.handlers.set('projects.handoverPack.vyDraftClientSummary', async () => mockRes);

    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectHandoverVyBar
            mode="client"
            projectId={PROJECT_ID}
            packId={PACK_ID}
            slug="org-a"
            onApplyClientSummary={(payload) => applied.push(payload)}
          />,
        ),
      );
    });

    const trigger = findByTestId(container, 'project-handover-vy-trigger-client');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.click();
    });

    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual({
      route: 'projects.handoverPack.vyDraftClientSummary',
      input: { projectId: PROJECT_ID, packId: PACK_ID, locale: 'vi' },
    });
    // Never auto-applies before explicit click.
    expect(applied).toHaveLength(0);
    expect(findByTestId(container, 'project-handover-vy-client-preview')).not.toBeNull();

    const applyBtn = findByTestId(container, 'project-handover-vy-apply-client');
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      applyBtn!.click();
    });

    expect(applied).toEqual([
      {
        clientSummaryMd: mockRes.clientSummaryMd,
        highlights: mockRes.highlights,
      },
    ]);
    expect(state.toasts).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('shows AI-off fallback provenance in retro mode and maps dueDate -> dueOn on apply', async () => {
    const applied: unknown[] = [];
    const mockRes: ProjectHandoverPackVyDraftRetrospectiveResult = {
      projectId: PROJECT_ID,
      packId: PACK_ID,
      locale: 'vi',
      retroWentWell: '- Hoan thanh 18/20 cong viec.',
      retroImprove: '- Con 2 cong viec qua han.',
      retroActionItems: [
        { title: 'Dong goi SOP ban giao', owner: 'PM', dueDate: '2026-12-26', createSop: true },
      ],
      includedInternalMargin: false,
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'ai_off',
      tainted: true,
      humanApprovalRequired: true,
    };
    state.handlers.set('projects.handoverPack.vyDraftRetrospective', async () => mockRes);

    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectHandoverVyBar
            mode="retro"
            projectId={PROJECT_ID}
            packId={PACK_ID}
            slug="org-a"
            onApplyRetrospective={(payload) => applied.push(payload)}
          />,
        ),
      );
    });

    await act(async () => {
      findByTestId(container, 'project-handover-vy-trigger-retro')!.click();
    });

    expect(findByTestId(container, 'project-handover-vy-fallback-retro')).not.toBeNull();
    expect(findByTestId(container, 'project-handover-vy-badge-retro')?.textContent).toContain('AI tắt');

    await act(async () => {
      findByTestId(container, 'project-handover-vy-apply-retro')!.click();
    });

    expect(applied).toEqual([
      {
        retroWhatWentWell: mockRes.retroWentWell,
        retroWhatToImprove: mockRes.retroImprove,
        retroActionItems: [
          { title: 'Dong goi SOP ban giao', owner: 'PM', dueOn: '2026-12-26', createSop: true },
        ],
      },
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('discards stale in-flight draft responses after org switch or cache epoch bump', async () => {
    const deferred = createDeferred<ProjectHandoverPackVyDraftClientSummaryResult>();
    state.handlers.set('projects.handoverPack.vyDraftClientSummary', () => deferred.promise);

    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectHandoverVyBar
            mode="client"
            projectId={PROJECT_ID}
            packId={PACK_ID}
            slug="org-a"
            onApplyClientSummary={() => undefined}
          />,
        ),
      );
    });

    await act(async () => {
      findByTestId(container, 'project-handover-vy-trigger-client')!.click();
    });

    // Simulate org switch + cache epoch bump before response arrives.
    state.currentOrg = 'org-b';
    bumpCacheEpoch(state.client);

    await act(async () => {
      deferred.resolve({
        projectId: PROJECT_ID,
        packId: PACK_ID,
        locale: 'vi',
        clientSummaryMd: 'Stale org-a summary',
        highlights: ['Stale'],
        source: 'ai',
        aiState: 'used',
        tainted: true,
        humanApprovalRequired: true,
      });
    });

    expect(findByTestId(container, 'project-handover-vy-proposal-client')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
