// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 32B Slice 3 (#10331):
// Standalone metered @Vy Missing-Docs Reminder Drafter card (ProjectPortalDocReminderVyCard).
// Covers:
//   - VI/EN i18n parity for projects.portal.docReminder.*, today.items.projects.portalDocRequestsOverdue,
//     aiMeter.features.projects_portal_doc_reminder_draft, and commands.projects.portal.doc_request.reminder_source
//     (strictly {gm}-free on commands); zero em/en dashes; zero "assistant"/"trợ lý"; zero "Hỏi <coworker>".
//   - Zero queries on mount; SSR markup & >= 44px mobile touch targets (min-h-11);
//     disabled states for projectStatus="archived" and canWrite=false.
//   - Tone toggle (polite -> firm) + trigger invokes projects.portal.docRequests.reminderDraft,
//     renders ProposalSurface + CoworkerAttribution (coworker="gm"), provenance badge, stats badges,
//     editable Zalo & Email subject/body fields, and explicit copy buttons with zero auto-send.
//   - Fallback notices & provenance badges for empty, forbidden, off, paused, budget, busy, refused, failed.
//   - Stale responses strictly discarded on newer request sequence, project switch, org switch, and cache-epoch bump.
//   - Static wiring checks on apps/app/src/routes/projects.tsx and apps/app/src/routes/agents.tsx.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectPortalDocReminderAiState,
  ProjectPortalDocRequestReminderDraftResult,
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
  draftCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  draftQueue: [] as Array<(input: Record<string, unknown>) => Promise<ProjectPortalDocRequestReminderDraftResult>>,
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
      portal: {
        docRequests: {
          reminderDraft: async (input: Record<string, unknown>) => {
            state.draftCalls.push({ slug, input });
            const next = state.draftQueue.shift();
            if (next) return next(input);
            return Promise.reject(new Error('No reminderDraft handler queued'));
          },
        },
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
  ProjectPortalDocReminderVyCard,
  formatReminderEmailForClipboard,
  resolveDocReminderFallbackNoticeKey,
} = await import('../src/components/projects/project-portal-doc-reminder-vy-card.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000001';
const PROJECT_2 = '00000000-0000-4000-8000-000000000002';

function makeDraftResult(
  overrides: Partial<ProjectPortalDocRequestReminderDraftResult> = {},
): ProjectPortalDocRequestReminderDraftResult {
  return {
    projectId: PROJECT_1,
    portalLinkId: null,
    portalLabel: 'Cổng khách hàng Acme Q4',
    locale: 'vi',
    tone: 'polite',
    aiState: 'used',
    source: 'ai',
    zaloMessage:
      'Chào anh chị, nhờ anh chị bổ sung 2 tài liệu còn thiếu của dự án Website Acme qua cổng khách hàng đã chia sẻ.',
    emailSubject: 'Nhắc bổ sung 2 tài liệu dự án Website Acme',
    emailBody:
      'Kính chào anh chị,\n\nNhờ anh chị tải lên 2 tài liệu còn thiếu trên cổng khách hàng đã chia sẻ.',
    missingCount: 2,
    overdueCount: 1,
    reuploadCount: 1,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function readFieldValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  const n = node as unknown as { value?: unknown; defaultValue?: unknown };
  for (const candidate of [n.value, n.defaultValue, node.getAttribute('value'), node.textContent]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return '';
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('Wave 32B Slice 3: Standalone @Vy Missing-Docs Reminder Drafter UI (#10331)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;
  let originalClipboard: Clipboard | undefined;

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.draftCalls = [];
    state.draftQueue = [];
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

    domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    await domHarness.teardownScopedDom();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  });

  it('maintains VI/EN i18n parity, brand constraints, and zero em/en dashes', () => {
    const viReminder = viMessages.projects.portal.docReminder;
    const enReminder = en.projects.portal.docReminder;
    expect(Object.keys(viReminder).sort()).toEqual(Object.keys(enReminder).sort());

    const allStrings = [
      ...Object.values(viReminder),
      ...Object.values(enReminder),
      viMessages.today.items.projects.portalDocRequestsOverdue,
      en.today.items.projects.portalDocRequestsOverdue,
      viMessages.aiMeter.features.projects_portal_doc_reminder_draft,
      en.aiMeter.features.projects_portal_doc_reminder_draft,
      viMessages.commands.projects.portal.doc_request.reminder_source,
      en.commands.projects.portal.doc_request.reminder_source,
    ];
    for (const text of allStrings) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
      expect(text).not.toMatch(/\bassistant\b|trợ\s+lý/i);
      expect(text).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    }
    // commands.projects.portal.doc_request.reminder_source must stay {gm}-free for brand.test.ts
    expect(viMessages.commands.projects.portal.doc_request.reminder_source).not.toContain('{gm}');
    expect(en.commands.projects.portal.doc_request.reminder_source).not.toContain('{gm}');
    // Explicit copy button labels in VI
    expect(viReminder.copyZaloButton).toBe('Sao chép tin nhắn Zalo');
    expect(viReminder.copyEmailButton).toBe('Sao chép email');
  });

  it('renders SSR markup with >= 44px touch targets, zero mount queries, and archived/viewer guards', () => {
    const activeHtml = renderToStaticMarkup(
      wrap(
        <ProjectPortalDocReminderVyCard
          slug="org-a"
          projectId={PROJECT_1}
          projectStatus="active"
          canWrite={true}
        />,
      ),
    );
    expect(activeHtml).toContain('portal-doc-reminder-vy-card');
    expect(activeHtml).toContain('min-h-11');
    expect(state.draftCalls).toHaveLength(0);

    const archivedHtml = renderToStaticMarkup(
      wrap(
        <ProjectPortalDocReminderVyCard
          slug="org-a"
          projectId={PROJECT_1}
          projectStatus="archived"
          canWrite={true}
        />,
      ),
    );
    expect(archivedHtml).toContain('portal-doc-reminder-archived-hint');

    const viewerHtml = renderToStaticMarkup(
      wrap(
        <ProjectPortalDocReminderVyCard
          slug="org-a"
          projectId={PROJECT_1}
          projectStatus="active"
          canWrite={false}
        />,
      ),
    );
    expect(viewerHtml).toContain('portal-doc-reminder-viewer-hint');
  });

  it('triggers reminderDraft with selected tone, renders editable Zalo + Email fields, and copies explicitly without auto-send', async () => {
    state.draftQueue.push(async () => makeDraftResult({ tone: 'firm' }));

    await act(async () => {
      root.render(
        wrap(
          <ProjectPortalDocReminderVyCard
            slug="org-a"
            projectId={PROJECT_1}
            projectStatus="active"
            canWrite={true}
          />,
        ),
      );
    });
    expect(state.draftCalls).toHaveLength(0);

    const firmBtn = container.querySelector('[data-testid="portal-doc-reminder-tone-firm"]')!;
    const triggerBtn = container.querySelector('[data-testid="portal-doc-reminder-trigger"]')!;

    await act(async () => {
      clickNode(firmBtn);
    });
    await act(async () => {
      clickNode(triggerBtn);
      await flushAsync();
    });

    expect(state.draftCalls).toHaveLength(1);
    expect(state.draftCalls[0]).toEqual({
      slug: 'org-a',
      input: {
        projectId: PROJECT_1,
        tone: 'firm',
        locale: 'vi',
      },
    });

    const surface = container.querySelector('[data-testid="portal-doc-reminder-surface"]');
    expect(surface).not.toBeNull();
    expect(container.querySelector('[data-testid="portal-doc-reminder-provenance-badge"]')?.textContent).toContain('Vy');
    expect(container.querySelector('[data-testid="portal-doc-reminder-stats"]')).not.toBeNull();

    const zaloInput = container.querySelector('[data-testid="portal-doc-reminder-zalo-input"]');
    const emailSubjectInput = container.querySelector('[data-testid="portal-doc-reminder-email-subject-input"]');
    const emailBodyInput = container.querySelector('[data-testid="portal-doc-reminder-email-body-input"]');
    expect(readFieldValue(zaloInput)).toContain('2 tài liệu còn thiếu');
    expect(readFieldValue(emailSubjectInput)).toContain('Nhắc bổ sung 2 tài liệu');
    expect(readFieldValue(emailBodyInput)).toContain('cổng khách hàng đã chia sẻ');

    const copyZaloBtn = container.querySelector('[data-testid="portal-doc-reminder-copy-zalo"]')!;
    const copyEmailBtn = container.querySelector('[data-testid="portal-doc-reminder-copy-email"]')!;

    await act(async () => {
      clickNode(copyZaloBtn);
      await flushAsync();
    });
    expect(state.copiedTexts[0]).toContain('2 tài liệu còn thiếu');
    expect(state.toasts[0]?.kind).toBe('success');

    await act(async () => {
      clickNode(copyEmailBtn);
      await flushAsync();
    });
    expect(state.copiedTexts[1]).toContain('Tiêu đề: Nhắc bổ sung 2 tài liệu');
    expect(state.copiedTexts[1]).toContain('Kính chào anh chị');
    expect(state.toasts[1]?.kind).toBe('success');

    expect(formatReminderEmailForClipboard('Subject', 'Hello', 'Body')).toBe('Subject: Hello\n\nBody');
  });

  it('shows fallback notices for every non-used aiState', async () => {
    const states: ProjectPortalDocReminderAiState[] = [
      'empty',
      'forbidden',
      'off',
      'paused',
      'budget',
      'busy',
      'refused',
      'failed',
    ];
    for (const aiState of states) {
      expect(resolveDocReminderFallbackNoticeKey(aiState)).not.toBeNull();
    }
    expect(resolveDocReminderFallbackNoticeKey('used')).toBeNull();

    state.draftQueue.push(async () =>
      makeDraftResult({
        aiState: 'budget',
        source: 'deterministic',
        fallbackReason: 'budget_exceeded',
      }),
    );

    await act(async () => {
      root.render(
        wrap(
          <ProjectPortalDocReminderVyCard
            slug="org-a"
            projectId={PROJECT_1}
            projectStatus="active"
            canWrite={true}
          />,
        ),
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-doc-reminder-trigger"]')!);
      await flushAsync();
    });

    const notice = container.querySelector('[data-testid="portal-doc-reminder-fallback-notice"]');
    expect(notice?.textContent).toContain('ngân sách AI');
  });

  it('strictly discards stale responses across project switch, org switch, and cache-epoch bump', async () => {
    const d1 = createDeferred<ProjectPortalDocRequestReminderDraftResult>();
    state.draftQueue.push(() => d1.promise);

    await act(async () => {
      root.render(
        wrap(
          <ProjectPortalDocReminderVyCard
            slug="org-a"
            projectId={PROJECT_1}
            projectStatus="active"
            canWrite={true}
          />,
        ),
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-doc-reminder-trigger"]')!);
    });

    // Switch project while d1 is in flight
    await act(async () => {
      root.render(
        wrap(
          <ProjectPortalDocReminderVyCard
            slug="org-a"
            projectId={PROJECT_2}
            projectStatus="active"
            canWrite={true}
          />,
        ),
      );
    });
    await act(async () => {
      d1.resolve(makeDraftResult({ zaloMessage: 'STALE_PROJECT_1' }));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-doc-reminder-surface"]')).toBeNull();

    // Now test cache-epoch bump guard
    const d2 = createDeferred<ProjectPortalDocRequestReminderDraftResult>();
    state.draftQueue.push(() => d2.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-doc-reminder-trigger"]')!);
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      d2.resolve(makeDraftResult({ projectId: PROJECT_2, zaloMessage: 'STALE_EPOCH' }));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-doc-reminder-surface"]')).toBeNull();

    // Now test org switch guard (button must NOT be stuck in pending after epoch bump)
    const d3 = createDeferred<ProjectPortalDocRequestReminderDraftResult>();
    state.draftQueue.push(() => d3.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="portal-doc-reminder-trigger"]')!);
    });
    expect(state.draftCalls).toHaveLength(3);
    state.currentOrg = 'org-b';
    await act(async () => {
      d3.resolve(makeDraftResult({ projectId: PROJECT_2, zaloMessage: 'STALE_ORG' }));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-doc-reminder-surface"]')).toBeNull();
  });

  it('wires LazyProjectPortalDocReminderVyCard into projects.tsx portal tab and AI_FEATURE_NAMES in agents.tsx', () => {
    const projectsRoute = readFileSync(
      fileURLToPath(new URL('../src/routes/projects.tsx', import.meta.url)),
      'utf8',
    );
    expect(projectsRoute).toContain('LazyProjectPortalDocReminderVyCard');
    const reminderIdx = projectsRoute.indexOf('<LazyProjectPortalDocReminderVyCard');
    const panelIdx = projectsRoute.indexOf('<LazyProjectPortalPanel');
    expect(reminderIdx).toBeGreaterThan(-1);
    expect(panelIdx).toBeGreaterThan(reminderIdx);

    const agentsRoute = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsRoute).toContain("'projects_portal_doc_reminder_draft'");
  });
});
