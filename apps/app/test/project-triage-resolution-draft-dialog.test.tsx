// SPDX-License-Identifier: AGPL-3.0-only
// Frontend unit & mounted FakeDomNode tests for Wave 35B Slice 3 (#10908):
//   - <ProjectTriageResolutionDraftDialog>: AI-on/AI-off fallback, VI/EN & polite/concise toggles,
//     in-thread REPLY_INSERT_EVENT handoff (when canInsertQuoteLink is true), triage-panel putReplyHandoff + link,
//     Copy fallback, manual "Mark client notified", zero auto-send.
//   - <SendToTriageDialog>: @Vy thread extract trigger gated on useAiAvailability('projects'), pre-fills editable fields
//     with <AiWrittenBadge>, never auto-submits.
//   - <ConversationProjectTaskPill>: "Soạn tin báo khách" trigger on readyToNotifyClient.
//   - i18n registration & Vy-only persona invariants (zero "trợ lý"/"assistant"/"Hỏi ", zero em dashes).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectTriageDraftResolutionReplyResult,
  ProjectTriageExtractFromThreadResult,
  ProjectTriageItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { REPLY_INSERT_EVENT, type ReplyInsert } from '../src/components/quote-send.tsx';
import { takeReplyHandoff } from '../src/lib/reply-handoff.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const PROJECT_2 = '00000000-0000-4000-8000-000000000012';
const CONV_1 = '00000000-0000-4000-8000-000000000601';
const ITEM_1 = '00000000-0000-4000-8000-000000000101';
const TASK_1 = '00000000-0000-4000-8000-000000000301';

function makeReadyItem(overrides: Partial<ProjectTriageItem> = {}): ProjectTriageItem {
  return {
    id: ITEM_1,
    projectId: PROJECT_1,
    projectName: 'Kho vận Q4',
    projectVisibility: 'org',
    sourceType: 'kernel.conversation',
    sourceId: CONV_1,
    sourceChannel: 'zalo',
    sourceMessageId: null,
    sourceContactLabel: 'Chị Lan',
    sourceLabel: null,
    slaDueAt: null,
    clientNotifiedAt: null,
    clientNotifiedBy: null,
    linkedTask: {
      id: TASK_1,
      title: 'Cập nhật lịch giao hàng đơn Q4',
      status: 'done',
      due: null,
      doneAt: '2026-12-20T11:30:00.000Z',
      assigneeName: 'An',
    },
    readyToNotifyClient: true,
    status: 'accepted',
    priority: 'high',
    title: 'Khách hỏi tiến độ giao hàng',
    description: null,
    tainted: true,
    snoozedUntil: null,
    snoozeElapsed: false,
    acceptedTaskId: TASK_1,
    mergedIntoTaskId: null,
    declineReason: null,
    triagedBy: null,
    triagedByName: null,
    triagedAt: null,
    createdBy: '00000000-0000-4000-8000-000000000501',
    createdByName: 'Minh',
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T11:30:00.000Z',
    ...overrides,
  };
}

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['kernel', 'social', 'projects'] as string[],
  aiMeter: { aiOn: true, state: 'ok', resetAt: null as string | null, percent: 15 as number | null },
  projectsList: [
    { id: '00000000-0000-4000-8000-000000000011', name: 'Kho vận Q4', status: 'active' },
    { id: '00000000-0000-4000-8000-000000000012', name: 'CSKH Zalo', status: 'active' },
  ],
  draftCalls: [] as Array<Record<string, unknown>>,
  extractCalls: [] as Array<Record<string, unknown>>,
  createCalls: [] as Array<Record<string, unknown>>,
  markNotifiedCalls: [] as Array<Record<string, unknown>>,
  outboundReplyCalls: 0,
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
  draftResponder: null as ((input: Record<string, unknown>) => ProjectTriageDraftResolutionReplyResult) | null,
  extractResponder: null as ((input: Record<string, unknown>) => ProjectTriageExtractFromThreadResult) | null,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  subscribeOrgModules: () => () => undefined,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    onClick?: (e: unknown) => void;
  } & Record<string, unknown>) => {
    let href = String(to ?? '#');
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    return createElement('a', { href, onClick, ...rest }, children);
  },
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
  DialogContent: ({ children, closeLabel: _c, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) =>
    createElement('div', rest, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement('button', { type: 'button' }, children),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const orpcNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'key') return () => ['orpc', ...path];
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'ai.meter') return state.aiMeter;
              if (joined === 'projects.list') return { canWrite: true, projects: state.projectsList };
              if (joined === 'projects.triage.byConversation') return { items: [makeReadyItem()] };
              return null;
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async (input: Record<string, unknown>) => {
              const joined = path.join('.');
              if (joined === 'projects.triage.draftResolutionReply') {
                state.draftCalls.push(input);
                if (state.draftResponder) return state.draftResponder(input);
                const locale = input.locale === 'en' ? 'en' : 'vi';
                const tone = input.tone === 'concise' ? 'concise' : 'polite';
                return {
                  triageItemId: String(input.triageItemId),
                  projectId: PROJECT_1,
                  projectName: 'Kho vận Q4',
                  conversationId: CONV_1,
                  conversationKind: 'direct',
                  channel: 'zalo',
                  channelProvider: 'zalo_oa',
                  replyAllowed: true,
                  replyMaxLength: 2000,
                  locale,
                  tone,
                  aiState: 'used',
                  usedAi: true,
                  tainted: true,
                  subject: null,
                  body:
                    locale === 'en'
                      ? `Hi Lan, update (${tone}): your delivery schedule is ready.`
                      : `Chào chị Lan (${tone}), lịch giao hàng đã được cập nhật xong ạ.`,
                  truncated: false,
                  humanApprovalRequired: true,
                } satisfies ProjectTriageDraftResolutionReplyResult;
              }
              if (joined === 'projects.triage.extractFromThread') {
                state.extractCalls.push(input);
                if (state.extractResponder) return state.extractResponder(input);
                return {
                  conversationId: String(input.conversationId),
                  sourceChannel: 'zalo',
                  aiState: 'used',
                  usedAi: true,
                  tainted: true,
                  title: 'Xử lý gấp lỗi giao hàng Q4',
                  description: 'Khách báo đơn Q4 cần giao trước 17h hôm nay.',
                  priority: 'urgent',
                  suggestedProjectId: PROJECT_2,
                  suggestedProjectName: 'CSKH Zalo',
                  suggestedAssigneePositionId: null,
                  suggestedAssigneeLabel: 'CSKH (Lan)',
                  suggestedSlaHours: 4,
                  confidenceNote: 'Tin nhắn khách nêu rõ yêu cầu khẩn.',
                  humanApprovalRequired: true,
                } satisfies ProjectTriageExtractFromThreadResult;
              }
              if (joined === 'projects.triage.create') {
                state.createCalls.push(input);
                return { item: makeReadyItem() };
              }
              if (joined === 'projects.triage.markClientNotified') {
                state.markNotifiedCalls.push(input);
                return {
                  triageItemId: String(input.triageItemId),
                  projectId: PROJECT_1,
                  clientNotifiedAt: '2026-12-20T12:10:00.000Z',
                  clientNotifiedBy: '00000000-0000-4000-8000-000000000501',
                  alreadyNotified: false,
                };
              }
              if (joined.startsWith('conversations.reply')) {
                state.outboundReplyCalls += 1;
              }
              return {};
            },
          });
        }
        return orpcNode([...path, prop]);
      },
    });

  return {
    orpc: orpcNode([]),
    queryClient: state.qc,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const { ProjectTriageResolutionDraftDialog } = await import(
  '../src/components/projects/project-triage-resolution-draft-dialog.tsx'
);
const { SendToTriageDialog } = await import('../src/components/send-to-triage-dialog.tsx');
const { ConversationProjectTaskPill } = await import(
  '../src/components/projects/conversation-project-task-pill.tsx'
);

const harness = createScopedDomHarness();

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi'): ReactElement {
  return (
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function textOf(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.map(textOf).join('');
}

function clickNode(
  node: FakeDomNode,
  event?: { preventDefault?: () => void; stopPropagation?: () => void },
): void {
  const propKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propKey ? (node as unknown as Record<string, Record<string, unknown>>)[propKey] : null;
  if (props && typeof props.onClick === 'function') {
    (props.onClick as (e: unknown) => void)({
      preventDefault: event?.preventDefault ?? (() => undefined),
      stopPropagation: event?.stopPropagation ?? (() => undefined),
    });
  }
}

function changeValue(node: FakeDomNode, value: string): void {
  node.value = value;
  const propKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propKey ? (node as unknown as Record<string, Record<string, unknown>>)[propKey] : null;
  if (props && typeof props.onChange === 'function') {
    (props.onChange as (e: unknown) => void)({ target: { value } });
  }
}

describe('Wave 35B Slice 3: Resolution Draft Dialog & Vy Thread Extractor UI (#10908)', () => {
  const sessionStore = new Map<string, string>();
  const dispatchedEvents: Array<CustomEvent<ReplyInsert>> = [];
  const copiedTexts: string[] = [];
  let body!: FakeDomNode;

  function mountContainer() {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    return { container, root };
  }

  beforeEach(() => {
    body = harness.installScopedDom();
    sessionStore.clear();
    dispatchedEvents.length = 0;
    copiedTexts.length = 0;
    state.qc.clear();
    state.aiMeter = { aiOn: true, state: 'ok', resetAt: null, percent: 15 };
    state.draftCalls.length = 0;
    state.extractCalls.length = 0;
    state.createCalls.length = 0;
    state.markNotifiedCalls.length = 0;
    state.outboundReplyCalls = 0;
    state.toasts.length = 0;
    state.draftResponder = null;
    state.extractResponder = null;

    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        sessionStore.set(k, v);
      },
      removeItem: (k: string) => {
        sessionStore.delete(k);
      },
    });
    vi.stubGlobal('dispatchEvent', (ev: Event) => {
      if (ev.type === REPLY_INSERT_EVENT) {
        dispatchedEvents.push(ev as CustomEvent<ReplyInsert>);
      }
      return true;
    });
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await harness.teardownScopedDom();
  });

  it('in-thread mode: dispatches REPLY_INSERT_EVENT with edited text, supports locale/tone toggles, Copy, and manual mark-notified without auto-sending', async () => {
    const { container, root } = mountContainer();
    let openState = true;

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: openState,
            onOpenChange: (next) => {
              openState = next;
            },
            orgSlug: 'demo-org',
            triageItem: makeReadyItem(),
            mode: 'in-thread',
            conversationKind: 'direct',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.draftCalls).toHaveLength(1);
    expect(findByTestId(container, 'ai-written-badge')).not.toBeNull();

    // Switch to English + concise.
    const enBtn = findByTestId(container, 'resolution-draft-locale-en')!;
    await act(async () => {
      clickNode(enBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    const conciseBtn = findByTestId(container, 'resolution-draft-tone-concise')!;
    await act(async () => {
      clickNode(conciseBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.draftCalls[state.draftCalls.length - 1]).toMatchObject({
      locale: 'en',
      tone: 'concise',
    });

    // Human edits text, copies it, then inserts into reply composer.
    const textarea = findByTestId(container, 'resolution-draft-body-textarea')!;
    await act(async () => {
      changeValue(textarea, 'Edited update for Lan: order delivered.');
    });

    const copyBtn = findByTestId(container, 'resolution-draft-copy-btn')!;
    await act(async () => {
      clickNode(copyBtn);
      await Promise.resolve();
    });
    expect(copiedTexts).toEqual(['Edited update for Lan: order delivered.']);

    const insertBtn = findByTestId(container, 'resolution-draft-insert-reply-btn')!;
    await act(async () => {
      clickNode(insertBtn);
    });
    expect(dispatchedEvents).toHaveLength(1);
    expect(dispatchedEvents[0]!.detail).toEqual({
      conversationId: CONV_1,
      text: 'Edited update for Lan: order delivered.',
    });
    expect(openState).toBe(false);
    expect(state.outboundReplyCalls).toBe(0);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('in-thread comment_thread mode: hides direct reply insertion and keeps Copy + manual mark-notified', async () => {
    state.draftResponder = (input) => ({
      triageItemId: String(input.triageItemId),
      projectId: PROJECT_1,
      projectName: 'Kho vận Q4',
      conversationId: CONV_1,
      conversationKind: 'comment_thread',
      channel: 'messenger',
      channelProvider: 'facebook_page',
      replyAllowed: true,
      replyMaxLength: 8000,
      locale: 'vi',
      tone: 'polite',
      aiState: 'off',
      usedAi: false,
      tainted: true,
      subject: null,
      body: 'Mẫu phản hồi mặc định khi AI tắt.',
      truncated: false,
      humanApprovalRequired: true,
    });

    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: true,
            onOpenChange: () => undefined,
            orgSlug: 'demo-org',
            triageItem: makeReadyItem(),
            mode: 'in-thread',
            conversationKind: 'comment_thread',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findByTestId(container, 'resolution-draft-deterministic-notice')).not.toBeNull();
    expect(findByTestId(container, 'resolution-draft-insert-reply-btn')).toBeNull();
    expect(findByTestId(container, 'resolution-draft-reply-unavailable')).not.toBeNull();
    expect(findByTestId(container, 'resolution-draft-copy-btn')).not.toBeNull();

    const markBtn = findByTestId(container, 'resolution-draft-mark-notified-btn')!;
    await act(async () => {
      clickNode(markBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.markNotifiedCalls).toHaveLength(1);
    expect(state.outboundReplyCalls).toBe(0);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('triage-panel mode: stages edited text in putReplyHandoff and links to /$slug/social/inbox?c=<id>', async () => {
    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: true,
            onOpenChange: () => undefined,
            orgSlug: 'demo-org',
            triageItem: makeReadyItem(),
            mode: 'triage-panel',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = findByTestId(container, 'resolution-draft-body-textarea')!;
    await act(async () => {
      changeValue(textarea, 'Chào chị Lan, đơn hàng đã xong rồi ạ.');
    });

    const handoffLink = findByTestId(container, 'resolution-draft-open-inbox-btn')!;
    expect(handoffLink.getAttribute('href')).toBe(`/demo-org/social/inbox?c=${CONV_1}`);
    await act(async () => {
      clickNode(handoffLink);
    });
    expect(takeReplyHandoff(CONV_1)).toBe('Chào chị Lan, đơn hàng đã xong rồi ạ.');
    expect(state.outboundReplyCalls).toBe(0);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('triage-panel mode: prevents navigation and keeps dialog open when sessionStorage handoff fails', async () => {
    const { container, root } = mountContainer();
    let openState = true;

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: openState,
            onOpenChange: (next) => {
              openState = next;
            },
            orgSlug: 'demo-org',
            triageItem: makeReadyItem(),
            mode: 'triage-panel',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    });

    let prevented = false;
    const handoffLink = findByTestId(container, 'resolution-draft-open-inbox-btn')!;
    await act(async () => {
      clickNode(handoffLink, {
        preventDefault: () => {
          prevented = true;
        },
      });
    });

    expect(prevented).toBe(true);
    expect(openState).toBe(true);
    expect(state.toasts.some((item) => item.kind === 'error')).toBe(true);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('shows server error without fabricating a local completed draft when task is not done', async () => {
    state.draftResponder = () => {
      throw new Error('Linked task is not done yet');
    };

    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: true,
            onOpenChange: () => undefined,
            orgSlug: 'demo-org',
            triageItem: makeReadyItem({ readyToNotifyClient: false }),
            mode: 'triage-panel',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const errNotice = findByTestId(container, 'resolution-draft-error-notice');
    expect(errNotice).not.toBeNull();
    expect(textOf(errNotice!)).toContain('Linked task is not done yet');
    const textarea = findByTestId(container, 'resolution-draft-body-textarea')!;
    expect(textarea.value).toBe('');

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('triage-panel mode: hides open-in-inbox handoff when channel/kind cannot accept direct composer insert, keeping Copy and manual mark-notified', async () => {
    state.draftResponder = (input) => ({
      triageItemId: String(input.triageItemId),
      projectId: PROJECT_1,
      projectName: 'Kho vận Q4',
      conversationId: CONV_1,
      conversationKind: 'comment_thread',
      channel: 'messenger',
      channelProvider: 'facebook_page',
      replyAllowed: false,
      replyMaxLength: 8000,
      locale: 'vi',
      tone: 'polite',
      aiState: 'used',
      usedAi: true,
      tainted: true,
      subject: null,
      body: 'Chào chị Lan, yêu cầu của chị đã hoàn tất ạ.',
      truncated: false,
      humanApprovalRequired: true,
    });

    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(ProjectTriageResolutionDraftDialog, {
            open: true,
            onOpenChange: () => undefined,
            orgSlug: 'demo-org',
            triageItem: makeReadyItem(),
            mode: 'triage-panel',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findByTestId(container, 'resolution-draft-open-inbox-btn')).toBeNull();
    expect(findByTestId(container, 'resolution-draft-reply-unavailable')).not.toBeNull();
    expect(findByTestId(container, 'resolution-draft-copy-btn')).not.toBeNull();
    expect(findByTestId(container, 'resolution-draft-mark-notified-btn')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('SendToTriageDialog @Vy extract trigger pre-fills editable fields with AiWrittenBadge and never auto-submits, and blocks cleanly when AI is off', async () => {
    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(SendToTriageDialog, {
            slug: 'demo-org',
            sourceType: 'kernel.conversation',
            sourceId: CONV_1,
            channelProvider: 'zalo_oa',
            defaultTitle: 'Initial title',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
    });

    const openBtn = findByTestId(container, `send-to-triage-kernel.conversation-${CONV_1}`)!;
    await act(async () => {
      clickNode(openBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    const vyBtn = findByTestId(container, 'send-to-triage-vy-extract-btn')!;
    await act(async () => {
      clickNode(vyBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.extractCalls).toHaveLength(1);
    expect(state.createCalls).toHaveLength(0);
    expect(findByTestId(container, 'send-to-triage-vy-extract-banner')).not.toBeNull();
    expect(findByTestId(container, 'ai-written-badge')).not.toBeNull();
    const sla4hBtn = findByTestId(container, 'send-to-triage-sla-4h')!;
    expect(sla4hBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);

    // When AI is off, button is gated via useAiAvailability('projects') with aria-disabled="true" and never invokes extractFromThread.
    state.qc.clear();
    state.aiMeter = { aiOn: false, state: 'ok', resetAt: null, percent: null };
    state.extractCalls.length = 0;

    const { container: offContainer, root: offRoot } = mountContainer();
    await act(async () => {
      offRoot.render(
        wrap(
          createElement(SendToTriageDialog, {
            slug: 'demo-org',
            sourceType: 'kernel.conversation',
            sourceId: CONV_1,
            channelProvider: 'zalo_oa',
            defaultTitle: 'Manual only',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      clickNode(findByTestId(offContainer, `send-to-triage-kernel.conversation-${CONV_1}`)!);
      await Promise.resolve();
      await Promise.resolve();
    });
    const blockedVyBtn = findByTestId(offContainer, 'send-to-triage-vy-extract-btn')!;
    expect(blockedVyBtn.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      clickNode(blockedVyBtn);
      await Promise.resolve();
    });
    expect(state.extractCalls).toHaveLength(0);

    await act(async () => {
      offRoot.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('ConversationProjectTaskPill renders Soạn tin báo khách button on readyToNotifyClient', async () => {
    const { container, root } = mountContainer();

    await act(async () => {
      root.render(
        wrap(
          createElement(ConversationProjectTaskPill, {
            slug: 'demo-org',
            conversationId: CONV_1,
            conversationKind: 'direct',
            channelProvider: 'zalo_oa',
            defaultTitle: 'Khách hỏi tiến độ',
            canWrite: true,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const draftBtn = findByTestId(container, 'conversation-draft-client-reply-btn');
    expect(draftBtn).not.toBeNull();
    expect(textOf(draftBtn!)).toContain('Soạn tin báo khách');

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('registers command labels and enforces Vy-only branding with zero em dashes in new i18n keys', () => {
    expect(en.commands.projects.triage.thread_extract_source.length).toBeGreaterThan(0);
    expect(en.commands.projects.triage.resolution_draft_source.length).toBeGreaterThan(0);
    expect(viMessages.commands.projects.triage.thread_extract_source.length).toBeGreaterThan(0);
    expect(viMessages.commands.projects.triage.resolution_draft_source.length).toBeGreaterThan(0);

    const allNewStrings = [
      ...Object.values(viMessages.projects.triage.ticketLoop.vyExtract),
      ...Object.values(viMessages.projects.triage.ticketLoop.resolutionDraft),
      ...Object.values(en.projects.triage.ticketLoop.vyExtract),
      ...Object.values(en.projects.triage.ticketLoop.resolutionDraft),
      viMessages.commands.projects.triage.thread_extract_source,
      viMessages.commands.projects.triage.resolution_draft_source,
      en.commands.projects.triage.thread_extract_source,
      en.commands.projects.triage.resolution_draft_source,
    ];
    for (const s of allNewStrings) {
      expect(s).not.toMatch(/assistant|trợ lý|hỏi\s+(?:ly|uy|dy|my|ty|vy)/iu);
      expect(s).not.toContain('\u2014');
    }
  });
});
