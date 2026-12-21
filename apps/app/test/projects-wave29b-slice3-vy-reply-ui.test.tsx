// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 29B Slice 3 (#9788, Refs #9785):
// Metered @Vy Client-Safe Status Reply Drafter UI (PortalFeedbackVyReplyBar).
// Verifies:
//   - Tone toggle (Lịch sự / Ngắn gọn -> polite / concise) passed to projects.portal.feedback.draftReplyWithVy
//   - Provenance badges (AI đề xuất vs Mẫu mặc định (AI tắt)) + fallback notices (ai_off, leak_refused, budget_exceeded)
//   - 1-click "Điền vào ô trả lời" prefill into reply box WITHOUT auto-sending
//   - Cross-org switch (#9331) and cache-epoch bump (#9364) guards discard stale in-flight draft responses
//   - >= 44px mobile touch targets (min-h-11)
//   - VI/EN i18n parity for feedbackVyReply*, aiMeter.features.projects_portal_reply_draft, and commands.projects.portal.feedback.reply_draft_source
//   - Strictly @Vy (gm) only: zero "Hỏi Ly", zero "assistant"/"trợ lý", zero em dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectPortalFeedbackDraftReplyResult } from '@ludy/kernel-contract';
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

const { PortalFeedbackVyReplyBar } = await import(
  '../src/components/projects/portal-feedback-vy-reply-bar.tsx'
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const LINK_ID = '00000000-0000-4000-8000-000000000101';
const FEEDBACK_ID = '00000000-0000-4000-8000-000000000501';

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function makeDraftResult(
  overrides: Partial<ProjectPortalFeedbackDraftReplyResult> = {},
): ProjectPortalFeedbackDraftReplyResult {
  return {
    projectId: PROJECT_ID,
    portalLinkId: LINK_ID,
    feedbackId: FEEDBACK_ID,
    tone: 'polite',
    locale: 'vi',
    draftReply: 'Chào Chị Lan, cảm ơn anh/chị đã gửi góp ý chỉnh sửa. Nhóm đang cập nhật và sẽ gửi lại sớm nhất.',
    source: 'ai',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

describe('Wave 29B Slice 3: PortalFeedbackVyReplyBar UI (#9788)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.calls = [];
    state.handlers.clear();
    state.toasts = [];
    state.currentOrg = 'org-a';
    state.client.clear();
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  function mount(node: ReactElement, locale: 'vi' | 'en' = 'vi') {
    return act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  }

  it('toggles polite / concise tone, shows AI vs deterministic provenance badges, and prefills reply box without auto-sending', async () => {
    const prefilled: string[] = [];
    let nextResult = makeDraftResult({
      tone: 'concise',
      source: 'ai',
      draftReply: 'Chào Chị Lan, nhóm đã ghi nhận góp ý và đang xử lý chỉnh sửa.',
    });
    state.handlers.set('projects.portal.feedback.draftReplyWithVy', async () => nextResult);

    await mount(
      <PortalFeedbackVyReplyBar
        projectId={PROJECT_ID}
        feedbackId={FEEDBACK_ID}
        slug="org-a"
        onPrefillReply={(text) => prefilled.push(text)}
      />,
    );

    const politeBtn = findByTestId(container, `portal-feedback-vy-tone-polite-${FEEDBACK_ID}`);
    const conciseBtn = findByTestId(container, `portal-feedback-vy-tone-concise-${FEEDBACK_ID}`);
    const triggerBtn = findByTestId(container, `portal-feedback-vy-draft-btn-${FEEDBACK_ID}`);
    expect(politeBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(conciseBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(politeBtn?.className ?? '').toContain('min-h-11');
    expect(conciseBtn?.className ?? '').toContain('min-h-11');
    expect(triggerBtn?.className ?? '').toContain('min-h-11');

    // Switch to concise tone and request draft
    await act(async () => {
      clickNode(conciseBtn!);
    });
    expect(conciseBtn?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      clickNode(triggerBtn!);
    });

    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual({
      route: 'projects.portal.feedback.draftReplyWithVy',
      input: {
        projectId: PROJECT_ID,
        feedbackId: FEEDBACK_ID,
        tone: 'concise',
        locale: 'vi',
      },
    });

    // Provenance badge shows AI đề xuất, and NO auto-send or prefill happened yet
    const badge = findByTestId(container, `portal-feedback-vy-source-badge-${FEEDBACK_ID}`);
    const draftText = findByTestId(container, `portal-feedback-vy-draft-text-${FEEDBACK_ID}`);
    expect(badge?.textContent).toContain('AI đề xuất');
    expect(draftText?.textContent).toContain('nhóm đã ghi nhận góp ý');
    expect(prefilled).toEqual([]);

    // 1-click "Điền vào ô trả lời" prefills without calling feedbackReply
    const applyBtn = findByTestId(container, `portal-feedback-vy-apply-btn-${FEEDBACK_ID}`);
    expect(applyBtn?.className ?? '').toContain('min-h-11');
    await act(async () => {
      clickNode(applyBtn!);
    });
    expect(prefilled).toEqual(['Chào Chị Lan, nhóm đã ghi nhận góp ý và đang xử lý chỉnh sửa.']);
    expect(state.calls).toHaveLength(1); // Strictly zero feedbackReply auto-send calls!
    expect(state.toasts.at(-1)?.tone).toBe('success');

    // Re-draft with AI-off deterministic fallback -> shows "Mẫu mặc định (AI tắt)" badge and fallback notice
    nextResult = makeDraftResult({
      tone: 'concise',
      source: 'deterministic',
      fallbackReason: 'ai_off',
      draftReply: 'Chào Chị Lan, cảm ơn anh/chị đã góp ý chỉnh sửa. Nhóm đã tiếp nhận yêu cầu chỉnh sửa.',
    });
    await act(async () => {
      clickNode(triggerBtn!);
    });
    const detBadge = findByTestId(container, `portal-feedback-vy-source-badge-${FEEDBACK_ID}`);
    const detNotice = findByTestId(container, `portal-feedback-vy-fallback-notice-${FEEDBACK_ID}`);
    expect(detBadge?.textContent).toContain('Mẫu mặc định (AI tắt)');
    expect(detNotice?.textContent).toContain('AI đang tắt');
  });

  it('drops stale in-flight draft replies after org switch (#9331) or cache-epoch bump (#9364)', async () => {
    const deferredOrg = createDeferred<ProjectPortalFeedbackDraftReplyResult>();
    state.handlers.set('projects.portal.feedback.draftReplyWithVy', () => deferredOrg.promise);

    await mount(
      <PortalFeedbackVyReplyBar
        projectId={PROJECT_ID}
        feedbackId={FEEDBACK_ID}
        slug="org-a"
        onPrefillReply={() => undefined}
      />,
    );

    const triggerBtn = findByTestId(container, `portal-feedback-vy-draft-btn-${FEEDBACK_ID}`);
    await act(async () => {
      clickNode(triggerBtn!);
    });

    // Switch org while request is still in-flight
    state.currentOrg = 'org-b';
    await act(async () => {
      deferredOrg.resolve(makeDraftResult({ draftReply: 'STALE_ORG_A_DRAFT' }));
      await deferredOrg.promise;
    });
    expect(findByTestId(container, `portal-feedback-vy-draft-card-${FEEDBACK_ID}`)).toBeNull();

    // Now test cache-epoch bump guard (#9364)
    state.currentOrg = 'org-a';
    const deferredEpoch = createDeferred<ProjectPortalFeedbackDraftReplyResult>();
    state.handlers.set('projects.portal.feedback.draftReplyWithVy', () => deferredEpoch.promise);

    await act(async () => {
      clickNode(triggerBtn!);
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredEpoch.resolve(makeDraftResult({ draftReply: 'STALE_EPOCH_DRAFT' }));
      await deferredEpoch.promise;
    });
    expect(findByTestId(container, `portal-feedback-vy-draft-card-${FEEDBACK_ID}`)).toBeNull();
  });

  it('enforces VI/EN i18n parity, Vy-only naming, zero em dashes, and SSR cleanliness', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <PortalFeedbackVyReplyBar
            projectId={PROJECT_ID}
            feedbackId={FEEDBACK_ID}
            slug="org-a"
            onPrefillReply={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('Lịch sự');
    expect(html).toContain('Ngắn gọn');
    expect(html).toContain('Vy');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('\u2014');

    const keys = [
      'feedbackVyReplyToneGroupLabel',
      'feedbackVyReplyTonePolite',
      'feedbackVyReplyToneConcise',
      'feedbackVyReplyTriggerBtn',
      'feedbackVyReplyLoading',
      'feedbackVyReplyDraftTitle',
      'feedbackVyReplyBadgeAi',
      'feedbackVyReplyBadgeDeterministic',
      'feedbackVyReplyFallbackAiOff',
      'feedbackVyReplyFallbackBudget',
      'feedbackVyReplyFallbackUnavailable',
      'feedbackVyReplyFallbackLeakRefused',
      'feedbackVyReplyReviewHint',
      'feedbackVyReplyApplyBtn',
      'feedbackVyReplyPrefilledToast',
      'feedbackVyReplyDismissBtn',
    ] as const;

    for (const key of keys) {
      const viVal = viMessages.projects.portal.admin[key];
      const enVal = en.projects.portal.admin[key];
      expect(viVal.length, `vi.${key}`).toBeGreaterThan(0);
      expect(enVal.length, `en.${key}`).toBeGreaterThan(0);
      expect(viVal, `vi.${key} em dash`).not.toContain('\u2014');
      expect(enVal, `en.${key} em dash`).not.toContain('\u2014');
      expect(viVal, `vi.${key} assistant`).not.toMatch(/assistant|trợ lý|Hỏi Ly/iu);
      expect(enVal, `en.${key} assistant`).not.toMatch(/assistant|trợ lý|Hỏi Ly/iu);
    }

    expect(viMessages.aiMeter.features.projects_portal_reply_draft).toContain('{gm}');
    expect(en.aiMeter.features.projects_portal_reply_draft).toContain('{gm}');
    expect(viMessages.commands.projects.portal.feedback.reply_draft_source).toContain('{gm}');
    expect(en.commands.projects.portal.feedback.reply_draft_source).toContain('{gm}');
  });
});
